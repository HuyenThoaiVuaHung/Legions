import { inject, Injectable, signal } from '@angular/core';
import * as Y from 'yjs';
import {
  BankActivityKind,
  BankMiscImages,
  BankQuestion,
  BankYjsUpdateAck,
  CollabSection,
  MATCH_VERSIONS,
  MatchVersion,
  QuestionSet,
  SetSettings,
} from '../core/contracts/bank';
import { BankSocketHandle, NetworkService } from '../core/services/network.service';
import { randomUuid } from '../core/utils/uuid';
import {
  IEditorData, IMiscMedia, IQuestion, MatchPosition, O24ControlType, Pallette, QuestionType,
} from '../editor/editor.interfaces';
import { BankApiService } from './bank-api.service';
import { CollabPresenceService } from './collab-presence.service';

export type { CollabJumpTarget, CollabNotification } from './collab-presence.service';

export const COLLAB_LOCAL_ORIGIN = Symbol('legion-local');
const REMOTE_ORIGIN = Symbol('legion-remote');
const TICKET_REFRESH_MS = 20 * 60 * 1000;
const BATCH_DEBOUNCE_MS = 120;
const BATCH_MAX_WAIT_MS = 300;
const FLUSH_TIMEOUT_MS = 5000;
const INITIAL_CHANGED_SUPPRESS_MS = 1500;
const MAX_VCNV_QUESTIONS = 5;
const MAX_TT_QUESTIONS = 6;
const COMBINING_MARK_RE = /\p{M}/u;
type MediaUrlFn = (kind: string, name?: string) => string | undefined;

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
const isSplitSurrogateAt = (s: string, i: number): boolean =>
  i > 0 && i < s.length && isHighSurrogate(s.charCodeAt(i - 1)) && isLowSurrogate(s.charCodeAt(i));
const isCombiningAt = (s: string, i: number): boolean => {
  if (i < 0 || i >= s.length) return false;
  const cp = s.codePointAt(i);
  return cp !== undefined && COMBINING_MARK_RE.test(String.fromCodePoint(cp));
};

function sameMiscImages(a: IMiscMedia | undefined, b: BankMiscImages | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (k === 'players') {
      const pa = a.players;
      const pb = b.players;
      if (!pa && !pb) continue;
      if (!pa || !pb || pa.length !== pb.length) return false;
      for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return false;
      continue;
    }
    if (a[k] !== (b as Record<string, unknown>)[k]) return false;
  }
  return true;
}

const isMatchVersion = (v: unknown): v is MatchVersion =>
  typeof v === 'number' && (MATCH_VERSIONS as readonly number[]).includes(v);
const readText = (val: unknown, fallback = ''): string =>
  val instanceof Y.Text ? val.toString() : typeof val === 'string' ? val : fallback;
const readStringArray = (val: unknown, length: number): string[] =>
  Array.from({ length }, (_, i) => {
    const entry = val instanceof Y.Array && i < val.length ? val.get(i) : '';
    return typeof entry === 'string' ? entry : '';
  });
const blankQuestion = (key: string): IQuestion => ({
  question: '', answer: '', type: key === 'tt' ? QuestionType.IMAGE : QuestionType.TEXT, value: key === 'tt' ? 40 : 10,
});
const toQuestion = (row: BankQuestion): IQuestion => ({
  bankId: row.id, question: row.question, answer: row.answer, type: row.type, value: row.value,
  mediaSrcName: row.mediaSrcName, secondaryMediaSrcName: row.secondaryMediaSrcName,
});

function poolToRoute(pool: string): { route: CollabSection; subTab?: string } {
  if (pool === 'kd-multi') return { route: 'kd', subTab: 'multi' };
  if (pool.startsWith('kd-single-')) return { route: 'kd', subTab: 'single-' + pool.slice(10) };
  if (pool === 'vcnv' || pool === 'tt' || pool === 'chp') return { route: pool };
  if (pool.startsWith('vd-')) return { route: 'vd', subTab: 'p-' + pool.slice(3) };
  return { route: 'general' };
}

function listPools(data: IEditorData): [string, IQuestion[]][] {
  const bank = data.questionBank;
  const kd = bank.kd.o24Questions;
  const result: [string, IQuestion[]][] = [
    ['vcnv', bank.vcnv.questions], ['tt', bank.tt.questions], ['chp', bank.chp.questions],
  ];
  if (kd) result.push(['kd-multi', kd[O24ControlType.MULTIPLAYER]]);
  (kd?.singleplayer ?? bank.kd.o23Questions ?? []).forEach((p, i) => result.push(['kd-single-' + i, p]));
  bank.vd.questions.forEach((p, i) => result.push(['vd-' + i, p]));
  return result;
}

function applyMediaUrls(data: IEditorData, mediaUrl: MediaUrlFn): void {
  for (const [pool, questions] of listPools(data)) {
    const kind = pool.split('-')[0];
    for (const q of questions) {
      q.mediaSrc = mediaUrl(kind, q.mediaSrcName);
      q.secondaryMediaSrc = mediaUrl(kind, q.secondaryMediaSrcName);
    }
  }
  data.questionBank.vcnv.cnvMediaSrcs = data.questionBank.vcnv.cnvMediaSrcNames
    .map((n) => mediaUrl('vcnv', n))
    .filter((u): u is string => Boolean(u));
  const miscNames = data.uiConfig.miscImageSrcNames;
  const miscSrc: IMiscMedia = {};
  for (const [k, v] of Object.entries(miscNames)) {
    if (k !== 'players' && typeof v === 'string' && v) miscSrc[k] = mediaUrl('misc', v);
  }
  if (Array.isArray(miscNames.players)) {
    miscSrc.players = Array.from({ length: 4 }, (_, i) => mediaUrl('misc', miscNames.players![i]) ?? '');
  }
  data.uiConfig.miscImageSrc = miscSrc;
}

function buildEditorData(
  id: string,
  updatedAt: number,
  settings: SetSettings,
  poolOf: (key: string, minimum?: number) => IQuestion[],
  mediaUrl: MediaUrlFn,
  target?: IEditorData,
): IEditorData {
  const d: IEditorData = target ?? {
    uid: id,
    dateModified: updatedAt,
    matchData: { matchName: '', matchVersion: settings.matchVersion, matchPos: MatchPosition.IDLE, players: [] },
    uiConfig: { darkMode: true, pallette: Pallette.ROSE, miscImageSrcNames: {} },
    questionBank: {
      kd: {}, vcnv: { cnv: '', cnvMediaSrcNames: [], questions: [] },
      tt: { questions: [] }, vd: { questions: [] }, chp: { questions: [] },
    },
  };
  const obstacleImages = Array.from({ length: 5 }, (_, i) => settings.obstacleImages[i] ?? '');
  d.dateModified = updatedAt;
  d.matchData.matchName = settings.matchName;
  d.matchData.matchVersion = settings.matchVersion;
  while (d.matchData.players.length < 4) d.matchData.players.push({ name: '', score: 0, isReady: false });
  for (let i = 0; i < 4; i++) d.matchData.players[i].name = settings.players[i] ?? '';

  d.uiConfig.darkMode = settings.uiConfig.darkMode;
  d.uiConfig.pallette = settings.uiConfig.pallette as Pallette;
  const nextMisc = settings.uiConfig.miscImageSrcNames ?? {};
  if (!sameMiscImages(d.uiConfig.miscImageSrcNames, nextMisc)) {
    d.uiConfig.miscImageSrcNames = structuredClone(nextMisc) as IMiscMedia;
  }

  d.questionBank.kd = settings.matchVersion === 23
    ? { o23Questions: [0, 1, 2].map((i) => poolOf('kd-single-' + i)) }
    : { o24Questions: { multiplayer: poolOf('kd-multi'), singleplayer: [0, 1, 2, 3].map((i) => poolOf('kd-single-' + i)) } };
  d.questionBank.vcnv.cnv = settings.obstacle;
  d.questionBank.vcnv.cnvMediaSrcNames.splice(0, d.questionBank.vcnv.cnvMediaSrcNames.length, ...obstacleImages);
  d.questionBank.vcnv.questions = poolOf('vcnv', 5);
  d.questionBank.tt.questions = poolOf('tt', 4);
  d.questionBank.vd.questions = [0, 1, 2, 3].map((i) => poolOf('vd-' + i));
  d.questionBank.chp.questions = poolOf('chp');
  applyMediaUrls(d, mediaUrl);
  return d;
}

/**
 * Apply a minimal diff to a Y.Text without replacing unchanged characters,
 * keeping UTF-16 surrogate pairs and combining-mark sequences intact.
 */
export function applyYTextDiff(yText: Y.Text, next: string, origin?: unknown): void {
  const normalized = next.replace(/\r\n/g, '\n');
  const prev = yText.toString();
  if (prev === normalized) return;
  let start = 0;
  const minLen = Math.min(prev.length, normalized.length);
  while (start < minLen && prev.charCodeAt(start) === normalized.charCodeAt(start)) start++;
  let prevEnd = prev.length;
  let nextEnd = normalized.length;
  while (prevEnd > start && nextEnd > start && prev.charCodeAt(prevEnd - 1) === normalized.charCodeAt(nextEnd - 1)) {
    prevEnd--;
    nextEnd--;
  }
  while (start > 0) {
    if (
      isSplitSurrogateAt(prev, start) ||
      isSplitSurrogateAt(normalized, start) ||
      isCombiningAt(prev, start) ||
      isCombiningAt(normalized, start)
    ) {
      start--;
      continue;
    }
    break;
  }
  while (
    prevEnd < prev.length &&
    nextEnd < normalized.length &&
    (isSplitSurrogateAt(prev, prevEnd) ||
      isSplitSurrogateAt(normalized, nextEnd) ||
      isCombiningAt(prev, prevEnd) ||
      isCombiningAt(normalized, nextEnd))
  ) {
    prevEnd++;
    nextEnd++;
  }
  const run = () => {
    if (prevEnd > start) yText.delete(start, prevEnd - start);
    if (nextEnd > start) yText.insert(start, normalized.slice(start, nextEnd));
  };
  if (yText.doc) yText.doc.transact(run, origin);
  else run();
}

export function encodeRelPos(pos: Y.RelativePosition): string {
  const bytes = Y.encodeRelativePosition(pos);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function decodeRelPos(encoded: string): Y.RelativePosition | null {
  try {
    return Y.decodeRelativePosition(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

@Injectable()
export class HostedEditorSession {
  private readonly api = inject(BankApiService);
  private readonly network = inject(NetworkService);
  readonly presence = inject(CollabPresenceService);

  readonly set = signal<QuestionSet | null>(null);
  readonly error = signal('');
  readonly connectionState = signal<'connecting' | 'connected' | 'disconnected' | 'revoked'>('connecting');
  readonly online = signal(false);
  readonly synced = signal(false);
  readonly saving = signal(false);
  readonly pendingChanges = signal(false);
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);
  readonly docVersion = signal(0);

  data?: IEditorData;
  id = '';

  private _doc = new Y.Doc();
  private docDestroyed = false;
  private docEpoch = 0;
  private docUpdateHandler?: (update: Uint8Array, origin: unknown) => void;
  private undoManager?: Y.UndoManager;
  private socket?: BankSocketHandle;
  private pagehideHandler?: (event: PageTransitionEvent) => void;
  private ticketTimer?: ReturnType<typeof setInterval>;
  private batchTimer?: ReturnType<typeof setTimeout>;
  private batchMaxTimer?: ReturnType<typeof setTimeout>;
  private pendingBatch: Uint8Array[] = [];
  private closed = false;
  private openGeneration = 0;
  private openedAt = 0;
  private initialChangedSkipped = false;
  private metadataRequest = 0;
  private inFlightUpdates = 0;
  private syncGeneration = 0;
  private flushResolvers: (() => void)[] = [];
  private readonly poolNames = new WeakMap<IQuestion[], string>();

  get doc(): Y.Doc { return this._doc; }

  mediaUrl(kind: string, name?: string): string | undefined {
    const ticket = this.set()?.mediaTicket;
    if (!name || !ticket || !this.id) return undefined;
    return `${this.network.apiBase()}/api/bank/${encodeURIComponent(this.id)}/media/${encodeURIComponent(kind)}/${encodeURIComponent(name)}?ticket=${encodeURIComponent(ticket)}`;
  }

  resolveMedia(data: IEditorData): Promise<IEditorData> {
    applyMediaUrls(data, (k, n) => this.mediaUrl(k, n));
    return Promise.resolve(data);
  }

  async open(id: string, accountId: string, username: string, initialRoute: CollabSection = 'general'): Promise<void> {
    const openGen = ++this.openGeneration;
    this.syncGeneration++;
    clearInterval(this.ticketTimer);
    this.ticketTimer = undefined;
    this.discardPendingBatch();
    this.drainFlushResolvers();
    this.detachPagehide();
    this.presence.reset(initialRoute);
    this.socket?.disconnect();
    this.socket = undefined;
    this.destroyUndoManager();
    this.detachDocListener(this._doc);
    if (!this.docDestroyed) {
      this._doc.destroy();
      this.docDestroyed = true;
    }
    this._doc = new Y.Doc();
    this.docDestroyed = false;

    this.closed = false;
    this.id = id;
    this.docEpoch = 0;
    this.inFlightUpdates = 0;
    this.metadataRequest++;
    this.saving.set(false);
    this.pendingChanges.set(false);
    this.online.set(false);
    this.synced.set(false);
    this.connectionState.set('connecting');
    this.set.set(null);
    this.data = undefined;
    this.error.set('');

    let initialSet: QuestionSet;
    try {
      initialSet = await this.api.get(id);
      if (this.closed || openGen !== this.openGeneration) return;
      this.set.set(initialSet);
    } catch (error) {
      if (this.closed || openGen !== this.openGeneration) return;
      this.report(error);
      return;
    }

    this.data = buildEditorData(
      initialSet.item.id,
      initialSet.item.updatedAt,
      initialSet.settings,
      (key, minimum = 0) => {
        const rows = initialSet.questions.filter((q) => q.pool === key).sort((a, b) => a.position - b.position);
        const slotCount = minimum ? Math.max(minimum, rows.reduce((m, r) => Math.max(m, r.position), -1) + 1) : 0;
        const list = slotCount
          ? Array.from({ length: slotCount }, (_, i) => {
              const row = rows.find((r) => r.position === i);
              return row ? toQuestion(row) : blankQuestion(key);
            })
          : rows.map(toQuestion);
        this.poolNames.set(list, key);
        return list;
      },
      (k, n) => this.mediaUrl(k, n),
    );
    if (this.closed || openGen !== this.openGeneration) return;

    clearInterval(this.ticketTimer);
    this.ticketTimer = setInterval(() => void this.reload(), TICKET_REFRESH_MS);
    this.presence.attach(
      accountId, username,
      (s) => this.socket?.sendPresence(s),
      (i) => this.socket?.sendActivity(i),
      () => this.online(),
    );

    this.attachDocListener(this._doc);
    this.createUndoManager(this._doc);
    this.openedAt = Date.now();
    this.initialChangedSkipped = false;
    this.pagehideHandler = (event: PageTransitionEvent) => {
      if (!event.persisted) {
        this.socket?.disconnect();
      }
    };
    window.addEventListener('pagehide', this.pagehideHandler);
    this.socket = this.network.watchBank(id, this.presence.tab, {
      onChanged: () => {
        if (!this.initialChangedSkipped && Date.now() - this.openedAt < INITIAL_CHANGED_SUPPRESS_MS) {
          this.initialChangedSkipped = true;
          return;
        }
        void this.reload();
      },
      onPresence: (peers) => this.presence.onPresence(peers),
      onStatus: (state) => {
        this.connectionState.set(state);
        const connected = state === 'connected';
        this.online.set(connected);
        if (state === 'revoked') {
          this.syncGeneration++;
          this.synced.set(false);
          this.discardPendingBatch();
          this.inFlightUpdates = 0;
          this.saving.set(false);
          this.updatePendingChanges();
          this.drainFlushResolvers();
          this.error.set('Quyền truy cập đã kết thúc.');
          return;
        }
        if (connected) {
          this.socket?.sendSyncStep1(Y.encodeStateVector(this._doc), this.docEpoch);
          this.presence.onConnected();
        } else {
          this.syncGeneration++;
          this.synced.set(false);
          this.discardPendingBatch();
          this.inFlightUpdates = 0;
          this.saving.set(false);
          this.drainFlushResolvers();
        }
      },
      onSyncStep1: (sv, epoch) => {
        if (!this.hasEditAccess()) return;
        if (this.docEpoch !== 0 && epoch !== undefined && epoch !== this.docEpoch) {
          // Server reset while offline; avoid pushing stale local edits.
          return;
        }
        const diff = Y.encodeStateAsUpdate(this._doc, sv);
        if (diff.byteLength > 2) this.sendSyncStep2Diff(diff, epoch ?? this.docEpoch);
      },
      onSyncStep2: (update, epoch) => {
        if (this.docEpoch !== 0 && epoch !== undefined && epoch !== this.docEpoch) {
          this.replaceDoc(update, epoch);
          return;
        }
        if (update.byteLength > 0) Y.applyUpdate(this._doc, update, REMOTE_ORIGIN);
        if (epoch !== undefined) this.docEpoch = epoch;
        this.synced.set(true);
        this.projectFromDoc();
        this.docVersion.update((v) => v + 1);
        if (this.pendingBatch.length === 0 && this.inFlightUpdates === 0 && this.error()) {
          this.error.set('');
        }
        this.updatePendingChanges();
      },
      onUpdate: (update) => { if (update.byteLength > 0) Y.applyUpdate(this._doc, update, REMOTE_ORIGIN); },
      onReset: (fullState, epoch) => this.replaceDoc(fullState, epoch),
      onError: (message) => this.error.set(message),
      onActivityInit: (events) => this.presence.onActivityInit(events),
      onActivityEvent: (event) => this.presence.onActivityEvent(event),
    }, () => this.presence.currentRoute());
  }

  /** Refreshes REST metadata (name, access, members, timestamps, mediaTicket) without wiping live Y.Doc. */
  async reload(): Promise<void> {
    if (!this.id || this.closed) return;
    const req = ++this.metadataRequest;
    const prevTicket = this.set()?.mediaTicket;
    try {
      const set = await this.api.get(this.id);
      if (this.closed || req !== this.metadataRequest) return;
      this.set.set(set);
      if (this.data) {
        this.data.dateModified = set.item.updatedAt;
        if (set.mediaTicket !== prevTicket) {
          applyMediaUrls(this.data, (k, n) => this.mediaUrl(k, n));
          this.docVersion.update((v) => v + 1);
        }
      }
    } catch (error) {
      this.report(error);
    }
  }

  hasEditAccess(): boolean {
    const access = this.set()?.item.access;
    return access === 'owner' || access === 'editor';
  }

  canEdit(): boolean { return this.online() && this.synced() && this.hasEditAccess(); }

  async finish(): Promise<boolean> {
    if (!this.hasEditAccess()) return true;
    if (this.online() && this.synced()) this.flushBatchNow();
    if (this.inFlightUpdates > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
        this.flushResolvers.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    return (
      this.online() &&
      this.synced() &&
      this.inFlightUpdates === 0 &&
      this.pendingBatch.length === 0 &&
      !this.error()
    );
  }

  close(): void {
    this.closed = true;
    this.openGeneration++;
    this.syncGeneration++;
    this.metadataRequest++;
    clearInterval(this.ticketTimer);
    this.ticketTimer = undefined;
    this.discardPendingBatch();
    this.inFlightUpdates = 0;
    this.saving.set(false);
    this.pendingChanges.set(false);
    this.online.set(false);
    this.synced.set(false);
    this.connectionState.set('disconnected');
    this.detachPagehide();
    this.presence.reset();
    this.socket?.disconnect();
    this.socket = undefined;
    this.destroyUndoManager();
    this.detachDocListener(this._doc);
    if (!this.docDestroyed) {
      this._doc.destroy();
      this.docDestroyed = true;
    }
    this.drainFlushResolvers();
  }

  private detachPagehide(): void {
    if (this.pagehideHandler) {
      window.removeEventListener('pagehide', this.pagehideHandler);
      this.pagehideHandler = undefined;
    }
  }

  undo(): void {
    if (!this.canEdit()) return;
    this.undoManager?.undo();
  }

  redo(): void {
    if (!this.canEdit()) return;
    this.undoManager?.redo();
  }

  report(error: unknown): void {
    const msg = (error as { error?: { error?: unknown } } | null)?.error?.error;
    this.error.set(typeof msg === 'string' ? msg : error instanceof Error ? error.message : 'Không thể lưu thay đổi. Hãy thử lại.');
  }

  // ---------------------------------------------------------------------------
  // Yjs accessors & CRDT mutators
  // ---------------------------------------------------------------------------

  getQuestionYText(questionId: string, field: 'question' | 'answer'): Y.Text | null {
    if (!questionId) return null;
    const qMap = this._doc.getMap<Y.Map<unknown>>('questions').get(questionId);
    const val = qMap instanceof Y.Map ? qMap.get(field) : null;
    return val instanceof Y.Text ? val : null;
  }

  getSettingsYText(field: 'matchName' | 'obstacle'): Y.Text | null {
    const val = this._doc.getMap<unknown>('settings').get(field);
    return val instanceof Y.Text ? val : null;
  }

  getPlayerYText(index: number): Y.Text | null {
    if (index < 0 || index >= 4) return null;
    const players = this._doc.getMap<unknown>('settings').get('players');
    const val = players instanceof Y.Array && index < players.length ? players.get(index) : null;
    return val instanceof Y.Text ? val : null;
  }

  async add(questions: IQuestion[], question: IQuestion, file?: File, position?: number): Promise<string | undefined> {
    const pool = this.poolNames.get(questions);
    if (!pool || !this.canEdit()) return undefined;
    const cap = this.poolCap(pool);
    const currentArr = this._doc.getMap<Y.Array<string>>('pools').get(pool);
    if (cap !== null && currentArr instanceof Y.Array && currentArr.length >= cap) {
      this.error.set(pool === 'vcnv' ? 'VCNV đã đủ tối đa 5 câu hỏi.' : 'Tăng tốc đã đủ tối đa 6 câu hỏi.');
      return undefined;
    }
    try {
      const mediaSrcName = file ? await this.upload(pool.split('-')[0], file) : (question.mediaSrcName ?? '');
      if (this.closed || !this.canEdit()) return undefined;
      const type = file ? this.mediaType(file) : (question.type ?? QuestionType.TEXT);
      const qId = randomUuid();
      let inserted = false;
      this._doc.transact(() => {
        const poolsMap = this._doc.getMap<Y.Array<string>>('pools');
        let poolArr = poolsMap.get(pool);
        if (!(poolArr instanceof Y.Array)) { poolArr = new Y.Array<string>(); poolsMap.set(pool, poolArr); }
        if (cap !== null && poolArr.length >= cap) return;

        const qMap = new Y.Map<unknown>();
        qMap.set('question', new Y.Text(question.question ?? ''));
        qMap.set('answer', new Y.Text(question.answer ?? ''));
        qMap.set('type', type);
        qMap.set('value', Number.isFinite(question.value) ? question.value : 10);
        qMap.set('mediaSrcName', mediaSrcName);
        qMap.set('secondaryMediaSrcName', question.secondaryMediaSrcName ?? '');
        this._doc.getMap<Y.Map<unknown>>('questions').set(qId, qMap);

        if (position !== undefined && position >= 0 && position < poolArr.length) poolArr.insert(position, [qId]);
        else poolArr.push([qId]);
        inserted = true;
      }, COLLAB_LOCAL_ORIGIN);
      if (!inserted) {
        this.error.set(pool === 'vcnv' ? 'VCNV đã đủ tối đa 5 câu hỏi.' : 'Tăng tốc đã đủ tối đa 6 câu hỏi.');
        return undefined;
      }
      const loc = poolToRoute(pool);
      this.activity('add', 'đã thêm một câu hỏi mới', loc.route, loc.subTab, qId);
      return qId;
    } catch (error) {
      this.report(error);
      return undefined;
    }
  }

  async remove(question: IQuestion): Promise<void> {
    if (!question.bankId || !this.canEdit()) return;
    const qId = question.bankId;
    let poolFound = '';
    this._doc.transact(() => {
      this._doc.getMap<Y.Array<string>>('pools').forEach((arr, key) => {
        if (!(arr instanceof Y.Array)) return;
        const idx = arr.toArray().indexOf(qId);
        if (idx !== -1) { poolFound = key; arr.delete(idx, 1); }
      });
      this._doc.getMap<Y.Map<unknown>>('questions').delete(qId);
    }, COLLAB_LOCAL_ORIGIN);
    const loc = poolToRoute(poolFound);
    this.activity('delete', 'đã xóa một câu hỏi', loc.route, loc.subTab);
  }

  async move(questions: IQuestion[], from: number, to: number): Promise<void> {
    const pool = this.poolNames.get(questions);
    const poolArr = pool ? this._doc.getMap<Y.Array<string>>('pools').get(pool) : undefined;
    if (!this.canEdit() || from === to || !pool || !(poolArr instanceof Y.Array)) return;
    if (from < 0 || to < 0 || from >= poolArr.length || to >= poolArr.length) return;
    let moved = false;
    this._doc.transact(() => {
      const snapshot = poolArr.toArray();
      const movedId = poolArr.get(from);
      if (typeof movedId !== 'string' || !movedId) return;
      if (snapshot.indexOf(movedId) !== from) return;
      poolArr.delete(from, 1);
      poolArr.insert(Math.min(to, poolArr.length), [movedId]);
      moved = true;
    }, COLLAB_LOCAL_ORIGIN);
    if (!moved) return;
    const loc = poolToRoute(pool);
    this.activity('reorder', 'đã sắp xếp lại thứ tự câu hỏi', loc.route, loc.subTab);
  }

  setQuestionField(
    question: IQuestion,
    patch: Partial<Pick<IQuestion, 'question' | 'answer' | 'type' | 'value' | 'mediaSrcName' | 'secondaryMediaSrcName'>>,
  ): void {
    if (!question.bankId || !this.canEdit()) return;
    const qMap = this._doc.getMap<Y.Map<unknown>>('questions').get(question.bankId);
    if (!(qMap instanceof Y.Map)) return;
    this._doc.transact(() => {
      for (const field of ['question', 'answer'] as const) {
        if (patch[field] === undefined) continue;
        const yText = qMap.get(field);
        if (yText instanceof Y.Text) applyYTextDiff(yText, patch[field]!, COLLAB_LOCAL_ORIGIN);
        else qMap.set(field, new Y.Text(patch[field]!));
      }
      if (patch.type !== undefined) qMap.set('type', patch.type);
      if (patch.value !== undefined) qMap.set('value', patch.value);
      if (patch.mediaSrcName !== undefined) qMap.set('mediaSrcName', patch.mediaSrcName ?? '');
      if (patch.secondaryMediaSrcName !== undefined) qMap.set('secondaryMediaSrcName', patch.secondaryMediaSrcName ?? '');
    }, COLLAB_LOCAL_ORIGIN);
  }

  async attachQuestion(question: IQuestion, kind: string, file: File, secondary = false): Promise<void> {
    if (!question.bankId || !this.canEdit()) return;
    try {
      const name = await this.upload(kind, file);
      if (this.closed || !this.canEdit()) return;
      this.setQuestionField(question, secondary ? { secondaryMediaSrcName: name } : { mediaSrcName: name, type: this.mediaType(file) });
      const route = (['kd', 'vcnv', 'tt', 'vd', 'chp'].includes(kind) ? kind : 'general') as CollabSection;
      this.activity('media', 'đã cập nhật tệp đính kèm câu hỏi', route, this.presence.subTabFor(route), question.bankId);
    } catch (error) {
      this.report(error);
    }
  }

  async upload(kind: string, file: File): Promise<string> {
    if (!this.canEdit()) throw new Error('Không thể tải tệp khi ngoại tuyến hoặc chỉ xem.');
    return (await this.api.upload(this.id, kind, file)).name;
  }

  setMatchVersion(version: MatchVersion): void { this.setSetting('matchVersion', version, `đã đổi luật thi sang Olympia ${version}`); }
  setDarkMode(darkMode: boolean): void { this.setSetting('darkMode', darkMode, darkMode ? 'đã bật giao diện tối' : 'đã bật giao diện sáng'); }
  setPalette(pallette: number): void { this.setSetting('pallette', pallette, 'đã thay đổi bảng màu giao diện'); }

  setObstacleImages(names: string[]): void {
    if (!this.canEdit()) return;
    this._doc.transact(() => {
      const arr = this.ensureStringArray('obstacleImages');
      if (arr.length > 5) arr.delete(5, arr.length - 5);
      while (arr.length < 5) arr.push(['']);
      for (let i = 0; i < 5; i++) {
        const next = names[i] ?? '';
        if (arr.get(i) !== next) {
          arr.delete(i, 1);
          arr.insert(i, [next]);
        }
      }
    }, COLLAB_LOCAL_ORIGIN);
    this.activity('media', 'đã cập nhật hình ảnh chướng ngại vật', 'vcnv', undefined, 'settings');
  }

  setMiscImage(slot: string, name: string): void {
    if (!this.canEdit()) return;
    this._doc.transact(() => {
      const settings = this._doc.getMap<unknown>('settings');
      let misc = settings.get('miscImageSrcNames');
      if (!(misc instanceof Y.Map)) { misc = new Y.Map<string>(); settings.set('miscImageSrcNames', misc); }
      if (name) (misc as Y.Map<string>).set(slot, name);
      else (misc as Y.Map<string>).delete(slot);
    }, COLLAB_LOCAL_ORIGIN);
    this.activity('media', 'đã cập nhật ảnh thương hiệu', 'general', undefined, 'settings');
  }

  setPlayerImage(index: number, name: string): void {
    if (!this.canEdit() || index < 0 || index >= 4) return;
    this._doc.transact(() => {
      const images = this.ensureStringArray('playerImages');
      if (images.length > 4) images.delete(4, images.length - 4);
      while (images.length < 4) images.push(['']);
      if (images.get(index) !== name) {
        images.delete(index, 1);
        images.insert(index, [name]);
      }
    }, COLLAB_LOCAL_ORIGIN);
    this.activity('media', `đã cập nhật ảnh thí sinh ${index + 1}`, 'general', undefined, 'settings');
  }

  // ---------------------------------------------------------------------------
  // Internal Yjs sync & projection
  // ---------------------------------------------------------------------------

  private poolCap(pool: string): number | null {
    if (pool === 'vcnv') return MAX_VCNV_QUESTIONS;
    if (pool === 'tt') return MAX_TT_QUESTIONS;
    return null;
  }

  private activity(kind: BankActivityKind, summary: string, route: CollabSection, subTab?: string, anchorId?: string): void {
    this.presence.emitActivity({ kind, summary, route, subTab, anchorId });
  }

  private setSetting(key: string, value: unknown, summary: string): void {
    if (!this.canEdit()) return;
    this._doc.transact(() => this._doc.getMap<unknown>('settings').set(key, value), COLLAB_LOCAL_ORIGIN);
    this.activity('settings', summary, 'general', undefined, 'settings');
  }

  private ensureStringArray(key: string): Y.Array<string> {
    const settings = this._doc.getMap<unknown>('settings');
    const existing = settings.get(key);
    if (existing instanceof Y.Array) return existing as Y.Array<string>;
    const created = new Y.Array<string>();
    settings.set(key, created);
    return created;
  }

  private createUndoManager(doc: Y.Doc): void {
    this.destroyUndoManager();
    const um = new Y.UndoManager(
      [doc.getMap('settings'), doc.getMap('questions'), doc.getMap('pools')],
      { trackedOrigins: new Set([COLLAB_LOCAL_ORIGIN]), captureTimeout: 500 },
    );
    const sync = () => {
      this.canUndo.set(um.undoStack.length > 0);
      this.canRedo.set(um.redoStack.length > 0);
    };
    um.on('stack-item-added', sync);
    um.on('stack-item-popped', sync);
    um.on('stack-cleared', sync);
    this.undoManager = um;
    sync();
  }

  private destroyUndoManager(): void {
    this.undoManager?.destroy();
    this.undoManager = undefined;
    this.canUndo.set(false);
    this.canRedo.set(false);
  }

  private attachDocListener(doc: Y.Doc): void {
    this.docUpdateHandler = (update: Uint8Array, origin: unknown) => {
      if (this.closed) return;
      this.projectFromDoc();
      this.docVersion.update((v) => v + 1);
      if (origin !== REMOTE_ORIGIN && this.hasEditAccess()) {
        if (this.online() && this.synced()) {
          this.enqueueLocalUpdate(update);
        } else {
          this.pendingChanges.set(true);
        }
      }
    };
    doc.on('update', this.docUpdateHandler);
  }

  private detachDocListener(doc: Y.Doc): void {
    if (!this.docUpdateHandler) return;
    doc.off('update', this.docUpdateHandler);
    this.docUpdateHandler = undefined;
  }

  private clearBatchTimers(): void {
    if (this.batchTimer) { clearTimeout(this.batchTimer); this.batchTimer = undefined; }
    if (this.batchMaxTimer) { clearTimeout(this.batchMaxTimer); this.batchMaxTimer = undefined; }
  }

  private discardPendingBatch(): void {
    this.clearBatchTimers();
    this.pendingBatch = [];
  }

  private updatePendingChanges(): void {
    this.pendingChanges.set(this.pendingBatch.length > 0 || this.inFlightUpdates > 0);
  }

  private enqueueLocalUpdate(update: Uint8Array): void {
    this.pendingBatch.push(update);
    this.pendingChanges.set(true);
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = setTimeout(() => this.flushBatchNow(), BATCH_DEBOUNCE_MS);
    if (!this.batchMaxTimer) {
      this.batchMaxTimer = setTimeout(() => this.flushBatchNow(), BATCH_MAX_WAIT_MS);
    }
  }

  private flushBatchNow(): void {
    this.clearBatchTimers();
    if (this.pendingBatch.length === 0 || !this.online() || !this.synced() || !this.socket || !this.hasEditAccess()) {
      return;
    }
    const merged = this.pendingBatch.length === 1 ? this.pendingBatch[0] : Y.mergeUpdates(this.pendingBatch);
    this.pendingBatch = [];
    this.sendLocalUpdate(merged);
  }

  private replaceDoc(fullState: Uint8Array, epoch?: number): void {
    this.syncGeneration++;
    this.discardPendingBatch();
    this.inFlightUpdates = 0;
    this.saving.set(false);
    this.pendingChanges.set(false);
    this.destroyUndoManager();
    this.detachDocListener(this._doc);
    if (!this.docDestroyed) {
      this._doc.destroy();
      this.docDestroyed = true;
    }
    this._doc = new Y.Doc();
    this.docDestroyed = false;
    this.attachDocListener(this._doc);
    this.createUndoManager(this._doc);
    if (epoch !== undefined) this.docEpoch = epoch;
    if (fullState.byteLength > 0) Y.applyUpdate(this._doc, fullState, REMOTE_ORIGIN);
    this.synced.set(true);
    this.projectFromDoc();
    this.docVersion.update((v) => v + 1);
    this.drainFlushResolvers();
  }

  private handleWriteAck(res: BankYjsUpdateAck, gen: number): void {
    if (this.closed || gen !== this.syncGeneration) return;
    this.inFlightUpdates = Math.max(0, this.inFlightUpdates - 1);
    if (this.inFlightUpdates === 0) {
      this.saving.set(false);
      this.drainFlushResolvers();
    }
    if (!res.ok) {
      this.error.set(res.error || 'Không thể lưu thay đổi.');
      if (res.reset) this.replaceDoc(res.reset.state, res.reset.epoch);
    } else {
      if (res.epoch) this.docEpoch = res.epoch;
      if (this.inFlightUpdates === 0 && this.pendingBatch.length === 0 && this.error()) {
        this.error.set('');
      }
    }
    this.updatePendingChanges();
  }

  private sendSyncStep2Diff(diff: Uint8Array, epoch: number): void {
    if (!this.socket) return;
    const gen = this.syncGeneration;
    this.inFlightUpdates++;
    this.saving.set(true);
    this.pendingChanges.set(true);
    this.socket.sendSyncStep2(diff, epoch, (res) => this.handleWriteAck(res, gen));
  }

  private sendLocalUpdate(update: Uint8Array): void {
    if (!this.socket || !this.online() || !this.synced()) return;
    const gen = this.syncGeneration;
    this.inFlightUpdates++;
    this.saving.set(true);
    this.pendingChanges.set(true);
    this.socket.sendUpdate(update, this.docEpoch || undefined, (res) => this.handleWriteAck(res, gen));
  }

  private drainFlushResolvers(): void {
    const resolvers = this.flushResolvers;
    this.flushResolvers = [];
    for (const resolve of resolvers) resolve();
  }

  private mediaType(file: File): QuestionType {
    return file.type.startsWith('video/') ? QuestionType.VIDEO : file.type.startsWith('audio/') ? QuestionType.AUDIO : QuestionType.IMAGE;
  }

  /** Projects live Y.Doc state into `this.data` in-place, preserving `IQuestion` references & `poolNames`. */
  private projectFromDoc(): void {
    const settingsMap = this._doc.getMap<unknown>('settings');
    const questionsMap = this._doc.getMap<Y.Map<unknown>>('questions');
    const poolsMap = this._doc.getMap<Y.Array<string>>('pools');
    if (settingsMap.size === 0 && questionsMap.size === 0 && poolsMap.size === 0) return;

    const setMeta = this.set();
    const rawVersion = settingsMap.get('matchVersion');
    const playersVal = settingsMap.get('players');
    const miscNames: IMiscMedia = {};
    const miscVal = settingsMap.get('miscImageSrcNames');
    if (miscVal instanceof Y.Map) miscVal.forEach((v, k) => { if (typeof v === 'string' && v) miscNames[k] = v; });
    const playerImages = readStringArray(settingsMap.get('playerImages'), 4);
    if (playerImages.some(Boolean)) miscNames.players = playerImages;

    const darkMode = settingsMap.get('darkMode');
    const pallette = settingsMap.get('pallette');
    const settings: SetSettings = {
      matchName: readText(settingsMap.get('matchName'), this.data?.matchData.matchName ?? ''),
      matchVersion: isMatchVersion(rawVersion) ? rawVersion : (this.data?.matchData.matchVersion ?? setMeta?.settings.matchVersion ?? 26),
      players: Array.from({ length: 4 }, (_, i) =>
        playersVal instanceof Y.Array && i < playersVal.length ? readText(playersVal.get(i)) : (this.data?.matchData.players[i]?.name ?? ''),
      ),
      obstacle: readText(settingsMap.get('obstacle'), this.data?.questionBank.vcnv.cnv ?? ''),
      obstacleImages: readStringArray(settingsMap.get('obstacleImages'), 5),
      uiConfig: {
        darkMode: typeof darkMode === 'boolean' ? darkMode : (this.data?.uiConfig.darkMode ?? true),
        pallette: typeof pallette === 'number' && Number.isFinite(pallette) ? pallette : (this.data?.uiConfig.pallette ?? Pallette.ROSE),
        miscImageSrcNames: miscNames,
      },
    };

    const existingQuestions = new Map<string, IQuestion>();
    const existingPools = new Map<string, IQuestion[]>();
    if (this.data) {
      for (const [poolKey, arr] of listPools(this.data)) {
        existingPools.set(poolKey, arr);
        for (const q of arr) if (q.bankId) existingQuestions.set(q.bankId, q);
      }
    }

    const syncPool = (key: string, minimum = 0): IQuestion[] => {
      const target = existingPools.get(key) ?? [];
      const rawArr = poolsMap.get(key);
      const ids = rawArr instanceof Y.Array ? rawArr.toArray() : [];
      const count = minimum > 0 ? Math.max(minimum, ids.length) : ids.length;
      const nextItems: IQuestion[] = [];
      for (let i = 0; i < count; i++) {
        const qId = typeof ids[i] === 'string' ? ids[i] : '';
        const qMap = qId ? questionsMap.get(qId) : undefined;
        if (qId && qMap instanceof Y.Map) {
          const t = qMap.get('type');
          const v = qMap.get('value');
          const fields = {
            question: readText(qMap.get('question')),
            answer: readText(qMap.get('answer')),
            type: typeof t === 'number' && Number.isFinite(t) ? (t as QuestionType) : QuestionType.TEXT,
            value: typeof v === 'number' && Number.isFinite(v) ? v : 10,
            mediaSrcName: typeof qMap.get('mediaSrcName') === 'string' ? (qMap.get('mediaSrcName') as string) : '',
            secondaryMediaSrcName: typeof qMap.get('secondaryMediaSrcName') === 'string' ? (qMap.get('secondaryMediaSrcName') as string) : '',
          };
          const existing = existingQuestions.get(qId);
          nextItems.push(existing ? Object.assign(existing, fields) : { bankId: qId, ...fields });
        } else if (minimum > 0) {
          const prev = target[i];
          nextItems.push(prev && !prev.bankId ? prev : blankQuestion(key));
        }
      }
      target.splice(0, target.length, ...nextItems);
      this.poolNames.set(target, key);
      return target;
    };

    this.data = buildEditorData(
      setMeta?.item.id ?? this.id, setMeta?.item.updatedAt ?? this.data?.dateModified ?? Date.now(),
      settings, syncPool, (k, n) => this.mediaUrl(k, n), this.data,
    );
  }
}
