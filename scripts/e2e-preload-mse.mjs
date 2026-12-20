/**
 * Two-tab headless Chromium E2E test for Encrypted Eager Media Preload (Pillar 1)
 * and Time-Gated fMP4 MSE Video Anti-Scrub (Pillar 2 Option B).
 *
 * Run: node scripts/e2e-preload-mse.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const legionRoot = resolve(import.meta.dirname, '..');
const legendaryRoot = resolve(legionRoot, '..', 'legendary');
const frontendDir = existsSync(join(legionRoot, 'dist', 'Legion', 'browser', 'index.html'))
  ? join(legionRoot, 'dist', 'Legion', 'browser')
  : join(legionRoot, 'dist', 'Legion');
const serverEntry = join(legendaryRoot, 'dist', 'index.js');

if (!existsSync(join(frontendDir, 'index.html'))) {
  console.error(`Missing Legion build at ${frontendDir}. Run "npm run build" in Legion first.`);
  process.exit(1);
}
if (!existsSync(serverEntry)) {
  console.error(`Missing legendary build at ${serverEntry}. Run "npm run build" in legendary first.`);
  process.exit(1);
}

const browserCandidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const browserBin = browserCandidates.find((p) => existsSync(p));
if (!browserBin) {
  console.error('No Chromium/Chrome/Edge binary found. Set CHROME_PATH.');
  process.exit(1);
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

function hasFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function makeTestMp4(dir) {
  const out = join(dir, 'tt-e2e.mp4');
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=6:size=320x180:rate=25',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=6',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      out,
    ],
    { stdio: 'ignore' },
  );
  return readFileSync(out);
}

const freePort = () =>
  new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((e) => (e ? rej(e) : res(port)));
    });
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(label, fn, timeoutMs = 10000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for: ${label}${lastErr ? ` (${lastErr.message})` : ''}`);
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`));
          else entry.resolve(msg.result);
        }
      } else if (msg.method) {
        const key = `${msg.sessionId ?? ''}:${msg.method}`;
        for (const cb of this.listeners.get(key) ?? []) cb(msg.params);
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(sessionId, method, cb) {
    const key = `${sessionId ?? ''}:${method}`;
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(cb);
  }

  async openTab(url) {
    const { browserContextId } = await this.send('Target.createBrowserContext');
    const { targetId } = await this.send('Target.createTarget', { url, browserContextId });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    await this.send('Runtime.enable', {}, sessionId);
    await this.send('Page.enable', {}, sessionId);
    const errors = [];
    this.on(sessionId, 'Runtime.exceptionThrown', (p) =>
      errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Runtime exception'),
    );
    this.on(sessionId, 'Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        errors.push((p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' '));
      }
    });
    return {
      sessionId,
      errors,
      eval: async (expression) => {
        const res = await this.send(
          'Runtime.evaluate',
          { expression, awaitPromise: true, returnByValue: true },
          sessionId,
        );
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
        }
        return res.result?.value;
      },
      navigate: (nextUrl) => this.send('Page.navigate', { url: nextUrl }, sessionId),
    };
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function api(base, path, { method = 'GET', token, body, form } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
  return json;
}

async function run() {
  const startedAt = Date.now();
  const workDir = await mkdtemp(join(tmpdir(), 'legion-e2e-preload-'));
  const serverPort = await freePort();
  const cdpPort = await freePort();
  const base = `http://127.0.0.1:${serverPort}`;
  let serverProc;
  let browserProc;
  let cdp;

  try {
    const serverEnv = {
      ...process.env,
      LEGENDARY_PORT: String(serverPort),
      LEGENDARY_HOST: '127.0.0.1',
      LEGENDARY_MULTIROOM: 'true',
      LEGENDARY_FRONTENDDIR: frontendDir,
      LEGENDARY_ASSETSDIR: join(legendaryRoot, 'assets'),
      LEGENDARY_ASSETSOVERRIDEDIR: join(workDir, 'assets-override'),
      LEGENDARY_SESSIONSPATH: join(workDir, 'sessions.json'),
      LEGENDARY_ACCOUNTSPATH: join(workDir, 'accounts.json'),
      LEGENDARY_ROOMSDIR: join(workDir, 'rooms'),
      LEGENDARY_BANKDIR: join(workDir, 'bank'),
      LEGENDARY_SIGNUPRATELIMIT: '100',
      LEGENDARY_ROOMCREATERATELIMIT: '100',
    };
    serverProc = spawn(process.execPath, [serverEntry], {
      cwd: workDir,
      env: serverEnv,
      stdio: 'pipe',
    });
    await waitFor('server HTTP ready', async () => {
      const r = await fetch(`${base}/api/server`);
      return r.ok;
    }, 10000);

    // 1. Seed hosted room with TT image + 6s MP4 video
    const host = await api(base, '/api/accounts', {
      method: 'POST',
      body: { username: 'e2ehost', password: 'e2e-password-123' },
    });
    const room = await api(base, '/api/rooms', { method: 'POST', token: host.token });
    const player1 = await api(base, '/api/rooms/join', {
      method: 'POST',
      body: { code: room.code, secret: room.secrets.players[0] },
    });

    const imgForm = new FormData();
    imgForm.append('file', new Blob([PNG], { type: 'image/png' }), 'e2e-tt.png');
    const upImg = await api(base, '/api/media/tt', {
      method: 'POST',
      token: room.token,
      form: imgForm,
    });

    const ffmpegPresent = hasFfmpeg();
    let upVid = null;
    if (ffmpegPresent) {
      const mp4Bytes = makeTestMp4(workDir);
      const vidForm = new FormData();
      vidForm.append('file', new Blob([mp4Bytes], { type: 'video/mp4' }), 'e2e-tt.mp4');
      upVid = await api(base, '/api/media/tt', {
        method: 'POST',
        token: room.token,
        form: vidForm,
      });
    }

    const ttRound = await api(base, '/api/rounds/tt', { token: room.token });
    ttRound.activeQuestionIndex = -1;
    ttRound.questions = [
      {
        id: 1,
        type: 'image',
        question: 'TT Image E2E',
        answer: 'ANS1',
        questionImage: upImg.fileName,
      },
      ...(upVid
        ? [
            {
              id: 2,
              type: 'video',
              question: 'TT Video E2E',
              answer: 'ANS2',
              videoFile: upVid.fileName,
            },
          ]
        : []),
    ];
    await api(base, '/api/rounds/tt', { method: 'PUT', token: room.token, body: ttRound });

    // Wait for server vault packaging to complete
    await waitFor('vault packaging complete', async () => {
      const m = await api(base, '/api/match/preload-manifest', { token: player1.token });
      return !m.packaging && m.assets.length >= (upVid ? 2 : 1);
    }, 15000);

    // 2. Launch headless Chromium
    browserProc = spawn(
      browserBin,
      [
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${join(workDir, 'chrome-profile')}`,
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--autoplay-policy=no-user-gesture-required',
        '--window-size=1280,800',
        'about:blank',
      ],
      { stdio: 'pipe' },
    );

    const browserWsUrl = await waitFor('Chrome CDP endpoint', async () => {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
      if (!r.ok) return null;
      const json = await r.json();
      return json.webSocketDebuggerUrl;
    }, 10000);

    const ws = new WebSocket(browserWsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    cdp = new CdpClient(ws);

    const adminTab = await cdp.openTab(`${base}/`);
    const playerTab = await cdp.openTab(`${base}/`);

    const seedAndGo = async (tab, token, routePath) => {
      await tab.eval(`(() => {
        localStorage.setItem('legion.serverUrl', ${JSON.stringify(base)});
        localStorage.setItem('legion.room.' + ${JSON.stringify(room.code)}, ${JSON.stringify(token)});
      })()`);
      await tab.navigate(`${base}/room/${encodeURIComponent(room.code)}${routePath}`);
    };

    await seedAndGo(adminTab, room.token, '/admin/tt');
    await seedAndGo(playerTab, player1.token, '/player/waiting');

    // 3. Player eagerly preloads encrypted vault; Admin strip shows TS1 100%
    await waitFor('Admin preload strip shows TS1 100%', () =>
      adminTab.eval(`(() => {
        const strip = document.querySelector('app-preload-strip');
        if (!strip) return false;
        const text = strip.textContent || '';
        return text.includes('Tải sẵn media') && text.includes('TS1') && text.includes('100%');
      })()`),
    );
    console.log('PASS  Player 1 eagerly preloaded encrypted vault and Admin strip displays TS1 100%');

    // 4. Verify raw video URL is 403 from Player 1 browser context
    if (upVid) {
      const rawStatus = await playerTab.eval(`(async () => {
        const res = await fetch(${JSON.stringify(base + upVid.url)}, {
          headers: { Authorization: 'Bearer ' + ${JSON.stringify(player1.token)} }
        });
        return res.status;
      })()`);
      assert.equal(rawStatus, 403, 'Player browser fetch of raw video URL must be 403');
      console.log('PASS  Raw video URL blocked (403) from contestant browser');
    }

    // 5. Move match to TT_Q and reveal TT image question -> Player renders decrypted blob: image
    await api(base, '/api/match/position', {
      method: 'PATCH',
      token: room.token,
      body: { position: 'TT_Q' },
    });
    await waitFor('Player routed to TT_Q', () =>
      playerTab.eval(`location.pathname.includes('/player/tangtoc-q')`),
    );

    // Double-click first TT row in Admin (stages it) then click "Hiện câu hỏi"
    await waitFor('Admin TT rows loaded', () =>
      adminTab.eval(`document.querySelectorAll('editable-table .table-item').length >= 1`),
    );
    await adminTab.eval(`(() => {
      const row = document.querySelector('editable-table .table-item');
      row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    })()`);
    await waitFor('Admin show question button visible', () =>
      adminTab.eval(`[...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes('Hiện câu hỏi'))`),
    );
    await adminTab.eval(`(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('Hiện câu hỏi'));
      btn?.click();
    })()`);

    await waitFor('Player decrypted blob image rendered', () =>
      playerTab.eval(`(() => {
        const img = document.querySelector('img.questionBox');
        return !!img && img.src.startsWith('blob:') && img.complete && img.naturalWidth === 1;
      })()`),
    );
    console.log('PASS  TT image question rendered immediately from decrypted local blob');

    // 6. Reveal TT video question -> MSE MediaSource mounts, zero buffered frames before Play,
    //    then plays decrypted chunks and blocks DevTools seek ahead!
    if (ffmpegPresent && upVid) {
      await adminTab.eval(`(() => {
        const rows = document.querySelectorAll('editable-table .table-item');
        rows[1]?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      })()`);
      await sleep(100);
      await adminTab.eval(`(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('Hiện câu hỏi'));
        btn?.click();
      })()`);

      await waitFor('Player MSE video element mounted with MediaSource blob URL', () =>
        playerTab.eval(`(() => {
          const v = document.querySelector('stage-video-player video');
          return !!v && v.src.startsWith('blob:');
        })()`),
      );
      const bufferedBeforePlay = await playerTab.eval(`(() => {
        const v = document.querySelector('stage-video-player video');
        return v ? v.buffered.length : -1;
      })()`);
      assert.equal(bufferedBeforePlay, 0, 'Video must have zero buffered frames before Admin presses Play');
      console.log('PASS  Before Play: MediaSource attached with 0 buffered frames (zero spoiler)');

      // Admin clicks Play inside video-control-bar
      await waitFor('Admin video-control-bar mounted', () =>
        adminTab.eval(`!!document.querySelector('video-control-bar button')`),
      );
      await adminTab.eval(`(() => {
        const btns = [...document.querySelectorAll('video-control-bar button')];
        const playBtn = btns.find((b) => (b.textContent || '').trim() === 'Phát video');
        (playBtn ?? btns[0])?.click();
      })()`);

      const playStats = await waitFor('Player MSE video plays decrypted fMP4 frames', () =>
        playerTab.eval(`(() => {
          const v = document.querySelector('stage-video-player video');
          if (!v || v.readyState < 2 || v.videoWidth <= 0 || v.currentTime <= 0.15) return null;
          const ranges = [];
          for (let i = 0; i < v.buffered.length; i++) {
            ranges.push([v.buffered.start(i), v.buffered.end(i)]);
          }
          return {
            currentTime: v.currentTime,
            videoWidth: v.videoWidth,
            videoHeight: v.videoHeight,
            duration: v.duration,
            ranges,
          };
        })()`),
        10000,
      );
      assert.equal(playStats.videoWidth, 320, `expected 320px width, got ${playStats.videoWidth}`);
      assert.ok(playStats.ranges.length >= 1, 'MSE SourceBuffer should hold decrypted chunk range');

      // Simulate DevTools lookahead scrub attempt to t = 5.5s (final chunk not yet unlocked)
      const afterCheatAttempt = await playerTab.eval(`(async () => {
        const v = document.querySelector('stage-video-player video');
        v.currentTime = 5.5;
        await new Promise((r) => setTimeout(r, 150));
        return { currentTime: v.currentTime, maxBufferedEnd: v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0 };
      })()`);
      assert.ok(
        afterCheatAttempt.currentTime < 4.0,
        `DevTools seek to 5.5s must be blocked, got currentTime=${afterCheatAttempt.currentTime}`,
      );
      console.log(
        `PASS  MSE fMP4 playing (${playStats.videoWidth}x${playStats.videoHeight}, dur=${playStats.duration.toFixed(1)}s) and DevTools lookahead seek blocked (snapped to ${afterCheatAttempt.currentTime.toFixed(2)}s)`,
      );
    }

    assert.equal(adminTab.errors.length, 0, `Admin console errors: ${adminTab.errors.join(' | ')}`);
    assert.equal(playerTab.errors.length, 0, `Player console errors: ${playerTab.errors.join(' | ')}`);
    console.log(`E2E PASS in ${((Date.now() - startedAt) / 1000).toFixed(1)}s (0 console errors)`);
  } finally {
    if (cdp) cdp.close();
    if (browserProc && !browserProc.killed) browserProc.kill();
    if (serverProc && !serverProc.killed) serverProc.kill();
    await sleep(250);
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

run().catch((err) => {
  console.error('E2E FAIL:', err);
  process.exit(1);
});
