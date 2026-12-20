/**
 * Fast two-tab headless Chromium E2E test for Google Docs-like Yjs CRDT collaboration.
 * Uses Node's built-in WebSocket + Chrome DevTools Protocol (zero extra dependencies).
 *
 * Run: node scripts/e2e-collab.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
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

async function waitFor(label, fn, timeoutMs = 8000, intervalMs = 100) {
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

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', (e) => rej(new Error(`CDP WS error: ${e.message ?? 'failed'}`)), { once: true });
    });
    return new CdpClient(ws);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.seq;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(sessionId, method, cb) {
    const key = `${sessionId ?? ''}:${method}`;
    const list = this.listeners.get(key) ?? [];
    list.push(cb);
    this.listeners.set(key, list);
  }

  close() {
    this.ws.close();
  }
}

class PageHandle {
  constructor(cdp, sessionId, name) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.name = name;
    this.errors = [];
    this.warnings = [];
    cdp.on(sessionId, 'Runtime.exceptionThrown', (p) => {
      this.errors.push(`[${name} exception] ${p.exceptionDetails?.text ?? 'unknown'} ${p.exceptionDetails?.exception?.description ?? ''}`);
    });
    cdp.on(sessionId, 'Runtime.consoleAPICalled', (p) => {
      const text = (p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
      if (p.type === 'error') {
        this.errors.push(`[${name} console.error] ${text}`);
      } else if (p.type === 'warning') {
        this.warnings.push(`[${name} console.warn] ${text}`);
      }
    });
  }

  async init() {
    await this.cdp.send('Page.enable', {}, this.sessionId);
    await this.cdp.send('Runtime.enable', {}, this.sessionId);
    await this.cdp.send('Network.enable', {}, this.sessionId);
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, this.sessionId);
  }

  async setOffline(offline) {
    await this.cdp.send(
      'Network.emulateNetworkConditions',
      { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
      this.sessionId,
    );
  }

  async statusChipText() {
    return this.eval(`document.querySelector('.navbar-status')?.getAttribute('aria-label')?.trim() ?? ''`);
  }

  async goto(url) {
    await this.cdp.send('Page.navigate', { url }, this.sessionId);
  }

  async eval(expression) {
    const res = await this.cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      this.sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(`[${this.name}] eval error: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async insertText(text) {
    await this.cdp.send('Input.insertText', { text }, this.sessionId);
  }
}

async function api(base, path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

const startedAt = Date.now();
const tempDir = await mkdtemp(join(tmpdir(), 'legion-collab-e2e-'));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
let serverProc;
let browserProc;
let cdp;

try {
  serverProc = spawn(process.execPath, [serverEntry], {
    cwd: tempDir,
    env: {
      ...process.env,
      LEGENDARY_PORT: String(port),
      LEGENDARY_HOST: '127.0.0.1',
      LEGENDARY_MULTIROOM: 'true',
      LEGENDARY_FRONTENDDIR: frontendDir,
      LEGENDARY_ASSETSDIR: join(legendaryRoot, 'assets'),
      LEGENDARY_ASSETSOVERRIDEDIR: join(tempDir, 'assets-override'),
      LEGENDARY_SESSIONSPATH: join(tempDir, 'sessions.json'),
      LEGENDARY_ACCOUNTSPATH: join(tempDir, 'accounts.json'),
      LEGENDARY_ROOMSDIR: join(tempDir, 'rooms'),
      LEGENDARY_SIGNUPRATELIMIT: '50',
    },
    stdio: 'ignore',
  });

  await waitFor('legendary HTTP server', async () => {
    const r = await fetch(`${base}/api/server`, { signal: AbortSignal.timeout(500) });
    return r.ok;
  });

  const alice = await api(base, '/api/accounts', { method: 'POST', body: { username: 'alice_e2e', password: 'e2e-password-123' } });
  const bob = await api(base, '/api/accounts', { method: 'POST', body: { username: 'bob_e2e', password: 'e2e-password-123' } });
  const set = await api(base, '/api/bank', { method: 'POST', token: alice.token, body: { name: 'Collab E2E Set' } });
  await api(base, `/api/bank/${set.id}/members`, { method: 'POST', token: alice.token, body: { username: 'bob_e2e', access: 'editor' } });
  console.log('PASS  Provisioned hosted set shared between alice_e2e and bob_e2e');

  const profileDir = join(tempDir, 'chrome-profile');
  browserProc = spawn(
    browserBin,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  const wsUrl = await new Promise((res, rej) => {
    let stderr = '';
    const timer = setTimeout(() => rej(new Error(`Browser failed to expose CDP URL. stderr: ${stderr}`)), 10000);
    browserProc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        res(match[1]);
      }
    });
    browserProc.once('exit', (code) => {
      clearTimeout(timer);
      rej(new Error(`Browser exited early with code ${code}: ${stderr}`));
    });
  });

  cdp = await CdpClient.connect(wsUrl);

  async function openCollabTab(name, token, route, reuseContextId = undefined) {
    const browserContextId =
      reuseContextId ?? (await cdp.send('Target.createBrowserContext')).browserContextId;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new PageHandle(cdp, sessionId, name);
    page.browserContextId = browserContextId;
    page.targetId = targetId;
    await page.init();
    await page.goto(`${base}/`);
    await waitFor(`${name} origin load`, () => page.eval(`location.origin === ${JSON.stringify(base)}`));
    await page.eval(`localStorage.setItem('legion.accountToken', ${JSON.stringify(token)}); localStorage.setItem('legion.serverUrl', ${JSON.stringify(base)}); true`);
    await page.goto(`${base}/host/bank/${set.id}/${route}`);
    await waitFor(`${name} collab bar mounted`, () => page.eval(`!!document.querySelector('app-collab-presence-bar')`));
    return page;
  }

  const aliceTab = await openCollabTab('alice', alice.token, 'vcnv');
  const bobTab = await openCollabTab('bob', bob.token, 'vcnv');

  // 0. Status chip settles at "Đã đồng bộ" (never stuck at "Mất kết nối" / "Đang lưu")
  await waitFor('alice status chip synced', async () => (await aliceTab.statusChipText()) === 'Đã đồng bộ');
  await waitFor('bob status chip synced', async () => (await bobTab.statusChipText()) === 'Đã đồng bộ');
  console.log('PASS  Status chip shows "Đã đồng bộ" in both tabs');

  // 1. Both tabs see each other's avatar in the ribbon
  await waitFor('alice sees bob avatar', () => aliceTab.eval(`document.querySelectorAll('app-collab-presence-bar .presence-avatar').length >= 1`));
  await waitFor('bob sees alice avatar', () => bobTab.eval(`document.querySelectorAll('app-collab-presence-bar .presence-avatar').length >= 1`));
  console.log('PASS  Ribbon presence avatars rendered in both tabs');

  // 2. Concurrent multi-cursor CRDT editing inside the SAME obstacle field
  await aliceTab.eval(`document.querySelector('app-collab-text-field [role="textbox"]').click(); true`);
  await bobTab.eval(`document.querySelector('app-collab-text-field [role="textbox"]').click(); true`);
  await waitFor('both focused in obstacle input', async () => {
    const a = await aliceTab.eval(`!!document.querySelector('app-collab-text-field input')`);
    const b = await bobTab.eval(`!!document.querySelector('app-collab-text-field input')`);
    return a && b;
  });

  await aliceTab.insertText('OLYMPIA');
  await waitFor('bob sees OLYMPIA and remote caret', () =>
    bobTab.eval(`document.querySelector('app-collab-text-field input')?.value === 'OLYMPIA' && !!document.querySelector('app-collab-text-field .collab-caret')`),
  );

  // Only the input highlights, not the whole anchor row/wrapper
  const highlightCheck = await bobTab.eval(`({
    fieldHighlighted: !!document.querySelector('app-collab-text-field .collab-field.collab-field-remote'),
    rowHighlighted: !!document.querySelector('[collabAnchor="obstacle"].collab-anchor-active'),
  })`);
  assert.equal(highlightCheck.fieldHighlighted, true, 'Expected collab input itself to be highlighted');
  assert.equal(highlightCheck.rowHighlighted, false, 'Expected anchor wrapper/row NOT to be highlighted');
  console.log('PASS  Only the focused collab input is highlighted, not the wrapper row');

  // Verify remote caret causes 0px inline width shift
  const caretWidth = await bobTab.eval(`(() => {
    const caret = document.querySelector('app-collab-text-field .collab-caret');
    return caret ? Math.round(caret.getBoundingClientRect().width * 100) / 100 : -1;
  })()`);
  assert.equal(caretWidth, 0, `Expected .collab-caret inline width to be 0px, got ${caretWidth}px`);
  console.log('PASS  Remote caret has 0px inline width shift');

  // Move bob's caret to end and type concurrently while alice still has focus
  await bobTab.eval(`(() => { const el = document.querySelector('app-collab-text-field input'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); return true; })()`);
  await bobTab.insertText(' 2026');
  await waitFor('both tabs converge to OLYMPIA 2026', async () => {
    const a = await aliceTab.eval(`document.querySelector('app-collab-text-field input')?.value`);
    const b = await bobTab.eval(`document.querySelector('app-collab-text-field input')?.value`);
    return a === 'OLYMPIA 2026' && b === 'OLYMPIA 2026';
  });
  console.log('PASS  Concurrent multi-cursor Yjs CRDT edit + live remote caret converged to "OLYMPIA 2026"');

  // 2b. Vietnamese Unicode / diacritics input converges cleanly
  await bobTab.eval(`(() => { const el = document.querySelector('app-collab-text-field input'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); return true; })()`);
  await bobTab.cdp.send('Input.imeSetComposition', { text: ' Đường', selectionStart: 6, selectionEnd: 6 }, bobTab.sessionId);
  await bobTab.insertText(' Đường lên đỉnh');
  await waitFor('both tabs converge with Vietnamese text', async () => {
    const a = await aliceTab.eval(`document.querySelector('app-collab-text-field input')?.value`);
    const b = await bobTab.eval(`document.querySelector('app-collab-text-field input')?.value`);
    return a?.endsWith('Đường lên đỉnh') && a === b;
  });
  const expectedText = await aliceTab.eval(`document.querySelector('app-collab-text-field input')?.value`);
  console.log(`PASS  Vietnamese IME edit converged to "${expectedText}"`);

  // 2c. Multi-tab same account deduplicates to 1 avatar and 1 caret
  const aliceTab2 = await openCollabTab('alice2', alice.token, 'vcnv', aliceTab.browserContextId);
  await waitFor('alice2 status chip synced', async () => (await aliceTab2.statusChipText()) === 'Đã đồng bộ');
  await aliceTab2.eval(`document.querySelector('app-collab-text-field [role="textbox"]').click(); true`);
  await waitFor('alice2 focused in obstacle input', () =>
    aliceTab2.eval(`!!document.querySelector('app-collab-text-field input')`),
  );
  await sleep(300);
  const bobAvatarCount = await bobTab.eval(`document.querySelectorAll('app-collab-presence-bar .presence-avatar').length`);
  const bobCaretCount = await bobTab.eval(`document.querySelectorAll('app-collab-text-field .collab-caret').length`);
  assert.equal(bobAvatarCount, 1, `Expected 1 deduplicated avatar for alice_e2e, got ${bobAvatarCount}`);
  assert.equal(bobCaretCount, 1, `Expected 1 deduplicated caret for alice_e2e, got ${bobCaretCount}`);

  // When the same account has 2 tabs on DIFFERENT sections, both tabs show a dot while the bar stays deduped to 1 avatar
  await aliceTab2.eval(`document.querySelector('a[href$="/kd"]').click(); true`);
  await waitFor('alice2 navigated to kd', () => aliceTab2.eval(`location.pathname.endsWith('/kd')`));
  await waitFor('bob sees alice dots on both vcnv and kd tabs', () =>
    bobTab.eval(`!!document.querySelector('a[href$="/vcnv"] span[style*="background"]') && !!document.querySelector('a[href$="/kd"] span[style*="background"]')`),
  );
  const bobAvatarCountDiffTabs = await bobTab.eval(`document.querySelectorAll('app-collab-presence-bar .presence-avatar').length`);
  assert.equal(bobAvatarCountDiffTabs, 1, `Expected 1 avatar when alice_e2e is on 2 different tabs, got ${bobAvatarCountDiffTabs}`);

  await cdp.send('Target.closeTarget', { targetId: aliceTab2.targetId });
  console.log('PASS  Multi-tab same account dedupes same-tab dots/carets/avatars and shows dots across different tabs');

  // Verify SQLite persistence via REST snapshot
  await waitFor('SQLite persisted converged obstacle text', async () => {
    const snap = await api(base, `/api/bank/${set.id}`, { token: alice.token });
    return snap.settings.obstacle === expectedText;
  });
  await waitFor('alice status chip settled after edit', async () => (await aliceTab.statusChipText()) === 'Đã đồng bộ');
  console.log('PASS  Live CRDT edits persisted to SQLite');

  // 2d. Offline disconnect + reconnect sync consistency
  await bobTab.setOffline(true);
  await bobTab.eval(`window.dispatchEvent(new Event('offline')); true`);
  await waitFor('bob shows Mất kết nối while offline', async () => (await bobTab.statusChipText()) === 'Mất kết nối', 10000);
  const bobGhostPeers = await bobTab.eval(`document.querySelectorAll('app-collab-presence-bar .presence-avatar').length`);
  assert.equal(bobGhostPeers, 0, `Expected 0 ghost avatars while offline, got ${bobGhostPeers}`);

  await aliceTab.eval(`(() => {
    const existing = document.querySelector('app-collab-text-field input');
    if (existing) {
      existing.focus();
      existing.setSelectionRange(existing.value.length, existing.value.length);
      return true;
    }
    const box = document.querySelector('app-collab-text-field [role="textbox"]');
    if (box) box.click();
    return Boolean(box);
  })()`);
  await waitFor('alice input ready for offline-period edit', () =>
    aliceTab.eval(`(() => {
      const el = document.querySelector('app-collab-text-field input');
      if (!el) return false;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      return true;
    })()`),
  );
  await aliceTab.insertText('!');
  const afterOfflineEdit = expectedText + '!';
  await waitFor('alice has offline edit locally', () =>
    aliceTab.eval(`document.querySelector('app-collab-text-field input')?.value === ${JSON.stringify(afterOfflineEdit)}`),
  );

  await bobTab.setOffline(false);
  await bobTab.eval(`window.dispatchEvent(new Event('online')); true`);
  await waitFor('bob reconnects to Đã đồng bộ', async () => (await bobTab.statusChipText()) === 'Đã đồng bộ', 12000);
  await waitFor('bob receives edit made while offline', () =>
    bobTab.eval(`(() => {
      const inp = document.querySelector('app-collab-text-field input');
      if (inp) return inp.value === ${JSON.stringify(afterOfflineEdit)};
      const box = document.querySelector('app-collab-text-field [role="textbox"]');
      if (!box) return false;
      const clone = box.cloneNode(true);
      clone.querySelectorAll('[aria-hidden="true"]').forEach(n => n.remove());
      return clone.textContent.trim() === ${JSON.stringify(afterOfflineEdit)};
    })()`),
  );
  console.log('PASS  Offline disconnect cleared ghost peers and reconnected with synced state');

  // 3. Bob switches to TT -> Alice sees tab dot -> Alice clicks Bob's avatar -> follows & jumps to TT
  await bobTab.eval(`document.querySelector('a[href$="/tt"]').click(); true`);
  await waitFor('bob navigated to tt', () => bobTab.eval(`location.pathname.endsWith('/tt')`));
  await waitFor('alice sees presence dot on TT tab', () =>
    aliceTab.eval(`!!document.querySelector('a[href$="/tt"] span[style*="background"]')`),
  );
  console.log('PASS  Round tab presence dot appeared on Tăng tốc');

  await waitFor('bob avatar visible in presence bar', () =>
    aliceTab.eval(`!!document.querySelector('app-collab-presence-bar button.presence-avatar[aria-label*="bob_e2e"]')`),
  );
  await aliceTab.eval(`document.querySelector('app-collab-presence-bar button.presence-avatar[aria-label*="bob_e2e"]').click(); true`);
  await waitFor('alice jumped to /tt', () => aliceTab.eval(`location.pathname.endsWith('/tt')`));
  await waitFor('follow toaster visible with stop button', () =>
    aliceTab.eval(`(() => {
      const snack = document.querySelector('mat-snack-bar-container');
      return !!snack && snack.textContent.includes('Đang theo dõi bob_e2e') && snack.textContent.includes('Dừng');
    })()`),
  );
  // Mutual follow cycle is blocked while Alice follows Bob
  await waitFor('bob sees alice following him', () =>
    bobTab.eval(`document.querySelector('app-collab-presence-bar button.presence-avatar[aria-label*="alice_e2e"]')?.getAttribute('aria-label')?.includes('Đang theo dõi bạn')`),
  );
  await bobTab.eval(`document.querySelector('app-collab-presence-bar button.presence-avatar[aria-label*="alice_e2e"]').click(); true`);
  await sleep(200);
  const bobBlocked = await bobTab.eval(`document.querySelector('app-collab-presence-bar button.presence-avatar[aria-label*="alice_e2e"]')?.getAttribute('aria-pressed') === 'false'`);
  assert.equal(bobBlocked, true, 'Expected mutual follow cycle to be blocked on Bob');
  await waitFor('bob sees cycle blocked toaster', () =>
    bobTab.eval(`document.querySelector('mat-snack-bar-container')?.textContent?.includes('Không thể theo dõi alice_e2e')`),
  );
  console.log('PASS  Mutual follow cycle prevented with clear feedback');

  await aliceTab.eval(`document.querySelector('mat-snack-bar-container button')?.click(); true`);
  await waitFor('follow state cleared after clicking stop', () =>
    aliceTab.eval(`document.querySelector('app-collab-presence-bar button.presence-avatar[aria-label*="bob_e2e"]')?.getAttribute('aria-pressed') === 'false'`),
  );
  console.log('PASS  Clicking avatar followed Bob, jumped to Tăng tốc, and stopped via toaster');

  // 4. Cursor toggle in native options menu
  await aliceTab.eval(`document.querySelector('app-collab-presence-bar button.presence-options-btn').click(); true`);
  await waitFor('options menu opened', () => aliceTab.eval(`!!document.querySelector('.presence-options-menu')`));
  await aliceTab.eval(`document.querySelector('.presence-options-menu button[role="menuitemcheckbox"]').click(); true`);
  await waitFor('showCursors toggled off', () => aliceTab.eval(`['0', 'false'].includes(localStorage.getItem('legion.collab.showCursors') ?? '')`));
  console.log('PASS  Cursor visibility toggle persisted cleanly');

  const allWarnings = [...aliceTab.warnings, ...bobTab.warnings, ...aliceTab2.warnings];
  if (allWarnings.length > 0) {
    console.warn('WARN  Browser console warnings:\n  ' + allWarnings.join('\n  '));
  }
  assert.deepEqual(aliceTab.errors, [], `Alice console errors: ${aliceTab.errors.join('; ')}`);
  assert.deepEqual(bobTab.errors, [], `Bob console errors: ${bobTab.errors.join('; ')}`);
  assert.deepEqual(aliceTab2.errors, [], `Alice tab 2 console errors: ${aliceTab2.errors.join('; ')}`);
  console.log(`PASS  Zero browser console errors (${allWarnings.length} warnings, ${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
} finally {
  cdp?.close();
  if (browserProc && browserProc.exitCode === null) browserProc.kill();
  if (serverProc && serverProc.exitCode === null) serverProc.kill();
  await sleep(250);
  await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
}
