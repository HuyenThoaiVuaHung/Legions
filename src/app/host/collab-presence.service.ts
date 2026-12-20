import { computed, Injectable, OnDestroy, signal } from '@angular/core';
import {
  BankActivityEvent,
  BankActivityInput,
  BankPresence,
  BankPresenceState,
  BankTextSelection,
  CollabSection,
  MAX_ACTIVITIES_PER_SET,
} from '../core/contracts/bank';
import { randomUuid } from '../core/utils/uuid';
import { collabColor, playCollabChime } from './collab-colors';

export interface CollabJumpTarget {
  route: CollabSection;
  subTab?: string;
  anchorId?: string;
  nonce: number;
  colorIndex?: number;
}

export interface CollabNotification {
  id: string;
  message: string;
  route: CollabSection;
  subTab?: string;
  anchorId?: string;
  kind: 'join' | 'change';
  colorIndex: number;
}

interface HighlightStyleSnapshot {
  outline: string;
  outlineOffset: string;
  transition: string;
}

const SHOW_CURSORS_KEY = 'legion.collab.showCursors';
const SOUND_ENABLED_KEY = 'legion.collab.soundEnabled';
const PRESENCE_THROTTLE_MS = 50;
const NOTIFICATION_TTL_MS = 4500;
const NOTIFY_COOLDOWN_MS = 4000;
const TYPING_TTL_MS = 5000;
const TICK_INTERVAL_MS = 5000;

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return raw !== '0' && raw !== 'false';
  } catch {
    return fallback;
  }
}

function writeBoolPref(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Storage may be unavailable.
  }
}

@Injectable()
export class CollabPresenceService implements OnDestroy {
  readonly tab = randomUuid();

  readonly tick = signal(Date.now());
  readonly peers = signal<BankPresence[]>([]);
  readonly remotePeers = computed(() =>
    this.stripExpiredTyping(
      this.peers().filter((p) => p.tabId !== this.tab),
      this.tick(),
    ),
  );
  /** Remote collaborators deduplicated by accountId (most recently active tab wins). */
  readonly uniqueRemotePeers = computed<BankPresence[]>(() =>
    this.dedupeByAccount(this.remotePeers()).sort(
      (a, b) => b.lastActiveAt - a.lastActiveAt || b.tabId.localeCompare(a.tabId),
    ),
  );
  readonly activities = signal<BankActivityEvent[]>([]);
  readonly showCursors = signal<boolean>(readBoolPref(SHOW_CURSORS_KEY, true));
  readonly soundEnabled = signal<boolean>(readBoolPref(SOUND_ENABLED_KEY, true));
  readonly jumpRequest = signal<CollabJumpTarget | null>(null);
  readonly followingAccountId = signal<string | null>(null);
  readonly followingPeer = computed<BankPresence | null>(() => {
    const id = this.followingAccountId();
    if (!id) return null;
    return this.uniqueRemotePeers().find((p) => p.accountId === id) ?? null;
  });
  readonly notification = signal<CollabNotification | null>(null);
  readonly accountId = signal('');
  readonly username = signal('');

  private presenceState: BankPresenceState = { route: 'general' };
  private sendPresenceFn?: (state: BankPresenceState) => void;
  private sendActivityFn?: (input: BankActivityInput) => void;
  private isOnlineFn?: () => boolean;
  private closed = false;

  private jumpNonce = 0;
  private presenceTimer?: ReturnType<typeof setTimeout>;
  private lastPresenceSentAt = 0;
  private lastSentPayload?: string;
  private notificationTimer?: ReturnType<typeof setTimeout>;
  private tickTimer?: ReturnType<typeof setInterval>;
  private readonly lastNotifyByUser = new Map<string, number>();
  private readonly anchors = new Map<string, HTMLElement>();
  private readonly highlightTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  private readonly originalHighlightStyles = new WeakMap<HTMLElement, HighlightStyleSnapshot>();

  attach(
    accountId: string,
    username: string,
    sendPresence: (state: BankPresenceState) => void,
    sendActivity: (input: BankActivityInput) => void,
    isOnline: () => boolean,
  ): void {
    this.closed = false;
    this.accountId.set(accountId);
    this.username.set(username);
    this.sendPresenceFn = sendPresence;
    this.sendActivityFn = sendActivity;
    this.isOnlineFn = isOnline;
    this.lastSentPayload = undefined;
    this.startTickTimer();
  }

  onConnected(): void {
    this.lastSentPayload = undefined;
    this.pushPresence(true);
  }

  onDisconnected(): void {
    clearTimeout(this.presenceTimer);
    this.presenceTimer = undefined;
    this.lastSentPayload = undefined;
    this.peers.set([]);
    this.followingAccountId.set(null);
  }

  onPresence(peers: BankPresence[]): void {
    const cleaned = this.stripExpiredTyping(peers, Date.now());
    this.peers.set(cleaned);
    if (this.followingAccountId()) {
      const target = this.followingPeer();
      if (!target) {
        this.stopFollowing();
        return;
      }
      const cycle = this.findFollowCycle(target.tabId, cleaned);
      if (cycle && this.tab === cycle.reduce((max, id) => (id.localeCompare(max) > 0 ? id : max), this.tab)) {
        this.stopFollowing();
        return;
      }
      this.pushPresence(false);
    }
  }

  onActivityInit(events: BankActivityEvent[]): void {
    this.activities.set([...events].reverse().slice(0, MAX_ACTIVITIES_PER_SET));
  }

  onActivityEvent(event: BankActivityEvent): void {
    this.activities.update((list) => {
      if (list.some((item) => item.id === event.id)) return list;
      return [event, ...list].slice(0, MAX_ACTIVITIES_PER_SET);
    });

    if (event.accountId === this.accountId()) return;

    const isJoin = event.kind === 'join';
    if (!isJoin && event.route !== this.presenceState.route) return;

    const now = Date.now();
    this.pruneNotifyCooldowns(now);
    const cooldownKey = `${event.accountId}:${isJoin ? 'join' : 'change'}`;
    const lastAt = this.lastNotifyByUser.get(cooldownKey) ?? 0;
    if (now - lastAt < NOTIFY_COOLDOWN_MS) return;
    this.lastNotifyByUser.set(cooldownKey, now);

    const summary = event.summary?.trim() ?? '';
    const message = isJoin
      ? `${event.username} đã tham gia chỉnh sửa`
      : summary.startsWith(event.username)
        ? summary
        : `${event.username} ${summary || 'đã cập nhật nội dung'}`;

    const notif: CollabNotification = {
      id: event.id,
      message,
      route: event.route,
      subTab: event.subTab,
      anchorId: event.anchorId,
      kind: isJoin ? 'join' : 'change',
      colorIndex: event.colorIndex,
    };
    this.notification.set(notif);

    clearTimeout(this.notificationTimer);
    this.notificationTimer = setTimeout(() => {
      if (this.notification()?.id === notif.id) {
        this.notification.set(null);
      }
    }, NOTIFICATION_TTL_MS);

    if (this.soundEnabled()) {
      playCollabChime(notif.kind);
    }
  }

  reset(initialRoute: CollabSection = 'general'): void {
    this.closed = true;
    this.stopTickTimer();
    clearTimeout(this.presenceTimer);
    this.presenceTimer = undefined;
    clearTimeout(this.notificationTimer);
    this.notificationTimer = undefined;
    for (const [el, timer] of this.highlightTimers.entries()) {
      clearTimeout(timer);
      this.restoreHighlight(el);
    }
    this.highlightTimers.clear();
    this.anchors.clear();
    this.peers.set([]);
    this.activities.set([]);
    this.notification.set(null);
    this.jumpRequest.set(null);
    this.followingAccountId.set(null);
    this.lastNotifyByUser.clear();
    this.lastSentPayload = undefined;
    this.lastPresenceSentAt = 0;
    this.presenceState = { route: initialRoute };
    this.sendPresenceFn = undefined;
    this.sendActivityFn = undefined;
    this.isOnlineFn = undefined;
  }

  ngOnDestroy(): void {
    this.reset();
  }

  currentRoute(): CollabSection {
    return this.presenceState.route;
  }

  subTabFor(route: CollabSection): string | undefined {
    return this.presenceState.route === route ? this.presenceState.subTab : undefined;
  }

  setRoute(route: CollabSection, subTab?: string): void {
    this.presenceState = {
      route,
      ...(subTab !== undefined ? { subTab } : {}),
    };
    this.pushPresence(false);
  }

  setSubTab(subTab?: string): void {
    this.presenceState = {
      route: this.presenceState.route,
      ...(subTab !== undefined ? { subTab } : {}),
    };
    this.pushPresence(false);
  }

  setFocus(
    anchorId?: string,
    field?: string,
    selection?: BankTextSelection,
    typing?: boolean,
  ): void {
    this.presenceState = {
      route: this.presenceState.route,
      ...(this.presenceState.subTab !== undefined ? { subTab: this.presenceState.subTab } : {}),
      ...(anchorId !== undefined ? { anchorId } : {}),
      ...(field !== undefined ? { field } : {}),
      ...(selection !== undefined ? { selection } : {}),
      ...(typing !== undefined ? { typing } : {}),
    };
    this.pushPresence(false);
  }

  clearFocus(anchorId?: string, field?: string): void {
    if (anchorId !== undefined && this.presenceState.anchorId !== anchorId) return;
    if (field !== undefined && this.presenceState.field !== field) return;
    if (
      this.presenceState.anchorId === undefined &&
      this.presenceState.field === undefined &&
      this.presenceState.selection === undefined &&
      this.presenceState.typing === undefined
    ) {
      return;
    }
    this.presenceState = {
      route: this.presenceState.route,
      ...(this.presenceState.subTab !== undefined ? { subTab: this.presenceState.subTab } : {}),
    };
    this.pushPresence(false);
  }

  peersForRoute(route: CollabSection): BankPresence[] {
    return this.dedupeByAccount(
      this.remotePeers().filter((p) => p.route === route),
    );
  }

  peersForSubTab(route: CollabSection, subTab: string): BankPresence[] {
    return this.dedupeByAccount(
      this.remotePeers().filter((p) => p.route === route && p.subTab === subTab),
    );
  }

  peersForAnchor(anchorId: string, field?: string): BankPresence[] {
    return this.dedupeByAccount(
      this.remotePeers().filter(
        (p) => p.anchorId === anchorId && (field === undefined || p.field === field),
      ),
    );
  }

  jumpTo(target: Omit<CollabJumpTarget, 'nonce'>): void {
    this.jumpRequest.set({ ...target, nonce: ++this.jumpNonce });
  }

  wouldCycleIfFollowing(peer: BankPresence): boolean {
    if (peer.tabId === this.tab) return true;
    return this.findFollowCycle(peer.tabId, this.peers()) !== null;
  }

  followPeer(peer: BankPresence): boolean {
    if (this.followingAccountId() === peer.accountId) {
      this.stopFollowing();
      return true;
    }
    if (this.wouldCycleIfFollowing(peer)) {
      return false;
    }
    this.followingAccountId.set(peer.accountId);
    this.pushPresence(false);
    this.jumpTo({
      route: peer.route,
      subTab: peer.subTab,
      anchorId: peer.anchorId,
      colorIndex: peer.colorIndex,
    });
    return true;
  }

  stopFollowing(): void {
    if (this.followingAccountId() !== null) {
      this.followingAccountId.set(null);
      this.pushPresence(false);
    }
  }

  registerAnchor(anchorId: string, el: HTMLElement): () => void {
    this.anchors.set(anchorId, el);
    return () => {
      if (this.anchors.get(anchorId) === el) {
        this.anchors.delete(anchorId);
      }
    };
  }

  scrollToAnchor(anchorId: string, colorIndex?: number): boolean {
    const el = this.anchors.get(anchorId);
    if (!el) return false;

    el.scrollIntoView({ behavior: 'smooth', block: 'center' });

    const ring =
      colorIndex !== undefined ? collabColor(colorIndex).ring : 'var(--mat-sys-primary)';
    const existingTimer = this.highlightTimers.get(el);
    if (existingTimer) clearTimeout(existingTimer);

    if (!this.originalHighlightStyles.has(el)) {
      this.originalHighlightStyles.set(el, {
        outline: el.style.outline,
        outlineOffset: el.style.outlineOffset,
        transition: el.style.transition,
      });
    }

    el.style.transition = 'outline-color 200ms ease, box-shadow 200ms ease';
    el.style.outline = `2px solid ${ring}`;
    el.style.outlineOffset = '3px';

    const timer = setTimeout(() => {
      this.restoreHighlight(el);
      this.highlightTimers.delete(el);
    }, 1400);
    this.highlightTimers.set(el, timer);
    return true;
  }

  toggleCursors(): void {
    const next = !this.showCursors();
    this.showCursors.set(next);
    writeBoolPref(SHOW_CURSORS_KEY, next);
  }

  toggleSound(): void {
    const next = !this.soundEnabled();
    this.soundEnabled.set(next);
    writeBoolPref(SOUND_ENABLED_KEY, next);
  }

  emitActivity(input: BankActivityInput): void {
    if (!this.isOnlineFn?.() || this.closed) return;
    this.sendActivityFn?.(input);
  }

  private startTickTimer(): void {
    this.stopTickTimer();
    this.tick.set(Date.now());
    this.tickTimer = setInterval(() => {
      const now = Date.now();
      this.tick.set(now);
      this.pruneNotifyCooldowns(now);
    }, TICK_INTERVAL_MS);
  }

  private stopTickTimer(): void {
    clearInterval(this.tickTimer);
    this.tickTimer = undefined;
  }

  private pruneNotifyCooldowns(now: number): void {
    const cutoff = now - NOTIFY_COOLDOWN_MS * 2;
    for (const [key, ts] of this.lastNotifyByUser.entries()) {
      if (ts < cutoff) this.lastNotifyByUser.delete(key);
    }
  }

  private restoreHighlight(el: HTMLElement): void {
    const original = this.originalHighlightStyles.get(el);
    if (!original) return;
    el.style.outline = original.outline;
    el.style.outlineOffset = original.outlineOffset;
    el.style.transition = original.transition;
    this.originalHighlightStyles.delete(el);
  }

  private stripExpiredTyping(list: BankPresence[], now: number): BankPresence[] {
    let changed = false;
    const next = list.map((peer) => {
      if (peer.typing && now - peer.lastActiveAt > TYPING_TTL_MS) {
        changed = true;
        return { ...peer, typing: false };
      }
      return peer;
    });
    return changed ? next : list;
  }

  private findFollowCycle(targetTabId: string, peers: BankPresence[]): string[] | null {
    const byTab = new Map<string, BankPresence>();
    for (const peer of peers) byTab.set(peer.tabId, peer);
    const visited = new Set<string>([this.tab]);
    const cycle = [this.tab];
    let cur: string | undefined = targetTabId;
    while (cur) {
      if (cur === this.tab) return cycle;
      if (visited.has(cur)) return null;
      visited.add(cur);
      cycle.push(cur);
      cur = byTab.get(cur)?.following;
    }
    return null;
  }

  private buildOutboundPresence(): BankPresenceState {
    const following = this.followingPeer()?.tabId;
    return {
      ...this.presenceState,
      ...(following !== undefined ? { following } : {}),
    };
  }

  private pushPresence(forceImmediate = false): void {
    if (!this.isOnlineFn?.() || !this.sendPresenceFn || this.closed) return;

    const outbound = this.buildOutboundPresence();
    const payload = JSON.stringify(outbound);
    if (!forceImmediate && payload === this.lastSentPayload) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = undefined;
      return;
    }

    const now = Date.now();
    const elapsed = now - this.lastPresenceSentAt;

    if (forceImmediate || elapsed >= PRESENCE_THROTTLE_MS) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = undefined;
      this.lastPresenceSentAt = now;
      this.lastSentPayload = payload;
      this.sendPresenceFn(outbound);
      return;
    }

    if (!this.presenceTimer) {
      this.presenceTimer = setTimeout(() => {
        this.presenceTimer = undefined;
        if (!this.isOnlineFn?.() || !this.sendPresenceFn || this.closed) return;
        const latest = this.buildOutboundPresence();
        const latestPayload = JSON.stringify(latest);
        if (latestPayload === this.lastSentPayload) return;
        this.lastPresenceSentAt = Date.now();
        this.lastSentPayload = latestPayload;
        this.sendPresenceFn(latest);
      }, PRESENCE_THROTTLE_MS - elapsed);
    }
  }

  private dedupeByAccount(list: BankPresence[]): BankPresence[] {
    const byAccount = new Map<string, BankPresence>();
    for (const peer of list) {
      const prev = byAccount.get(peer.accountId);
      if (
        !prev ||
        peer.lastActiveAt > prev.lastActiveAt ||
        (peer.lastActiveAt === prev.lastActiveAt && peer.tabId.localeCompare(prev.tabId) > 0)
      ) {
        byAccount.set(peer.accountId, peer);
      }
    }
    return [...byAccount.values()];
  }
}
