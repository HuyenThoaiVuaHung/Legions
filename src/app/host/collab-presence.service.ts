import { computed, Injectable, signal } from '@angular/core';
import {
  BankActivityEvent,
  BankActivityInput,
  BankPresence,
  BankPresenceState,
  BankTextSelection,
  CollabSection,
} from '../core/contracts/bank';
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

const SHOW_CURSORS_KEY = 'legion.collab.showCursors';
const SOUND_ENABLED_KEY = 'legion.collab.soundEnabled';
const MAX_ACTIVITIES = 60;
const PRESENCE_THROTTLE_MS = 50;
const NOTIFICATION_TTL_MS = 4500;
const NOTIFY_COOLDOWN_MS = 4000;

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
export class CollabPresenceService {
  readonly tab = crypto.randomUUID();

  readonly peers = signal<BankPresence[]>([]);
  readonly remotePeers = computed(() => this.peers().filter((p) => p.tabId !== this.tab));
  readonly activities = signal<BankActivityEvent[]>([]);
  readonly showCursors = signal<boolean>(readBoolPref(SHOW_CURSORS_KEY, true));
  readonly soundEnabled = signal<boolean>(readBoolPref(SOUND_ENABLED_KEY, true));
  readonly jumpRequest = signal<CollabJumpTarget | null>(null);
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
  private notificationTimer?: ReturnType<typeof setTimeout>;
  private readonly lastNotifyByUser = new Map<string, number>();
  private readonly anchors = new Map<string, HTMLElement>();
  private readonly highlightTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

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
  }

  onConnected(): void {
    this.pushPresence(true);
  }

  onPresence(peers: BankPresence[]): void {
    this.peers.set(peers);
  }

  onActivityInit(events: BankActivityEvent[]): void {
    this.activities.set([...events].reverse().slice(0, MAX_ACTIVITIES));
  }

  onActivityEvent(event: BankActivityEvent): void {
    this.activities.update((list) => {
      if (list.some((item) => item.id === event.id)) return list;
      return [event, ...list].slice(0, MAX_ACTIVITIES);
    });

    if (event.accountId === this.accountId()) return;

    const isJoin = event.kind === 'join';
    if (!isJoin && event.route !== this.presenceState.route) return;

    const now = Date.now();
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

  reset(): void {
    this.closed = true;
    clearTimeout(this.presenceTimer);
    this.presenceTimer = undefined;
    clearTimeout(this.notificationTimer);
    this.notificationTimer = undefined;
    for (const timer of this.highlightTimers.values()) clearTimeout(timer);
    this.highlightTimers.clear();
    this.anchors.clear();
    this.sendPresenceFn = undefined;
    this.sendActivityFn = undefined;
    this.isOnlineFn = undefined;
  }

  subTabFor(route: CollabSection): string | undefined {
    return this.presenceState.route === route ? this.presenceState.subTab : undefined;
  }

  setRoute(route: CollabSection, subTab?: string): void {
    this.presenceState = {
      route,
      ...(subTab !== undefined ? { subTab } : {}),
    };
    this.pushPresence(true);
  }

  setSubTab(subTab?: string): void {
    this.presenceState = {
      route: this.presenceState.route,
      ...(subTab !== undefined ? { subTab } : {}),
    };
    this.pushPresence(true);
  }

  setFocus(
    anchorId?: string,
    field?: string,
    selection?: BankTextSelection,
    typing?: boolean,
  ): void {
    const prevAnchor = this.presenceState.anchorId;
    const prevField = this.presenceState.field;
    this.presenceState = {
      route: this.presenceState.route,
      ...(this.presenceState.subTab !== undefined ? { subTab: this.presenceState.subTab } : {}),
      ...(anchorId !== undefined ? { anchorId } : {}),
      ...(field !== undefined ? { field } : {}),
      ...(selection !== undefined ? { selection } : {}),
      ...(typing !== undefined ? { typing } : {}),
    };
    const focusChanged = prevAnchor !== anchorId || prevField !== field;
    this.pushPresence(focusChanged);
  }

  clearFocus(anchorId?: string, field?: string): void {
    if (anchorId !== undefined && this.presenceState.anchorId !== anchorId) return;
    if (field !== undefined && this.presenceState.field !== field) return;
    if (
      this.presenceState.anchorId === undefined &&
      this.presenceState.field === undefined &&
      this.presenceState.selection === undefined
    ) {
      return;
    }
    this.presenceState = {
      route: this.presenceState.route,
      ...(this.presenceState.subTab !== undefined ? { subTab: this.presenceState.subTab } : {}),
    };
    this.pushPresence(true);
  }

  peersForRoute(route: CollabSection): BankPresence[] {
    return this.dedupeByAccount(
      this.peers().filter((p) => p.tabId !== this.tab && p.route === route),
    );
  }

  peersForSubTab(route: CollabSection, subTab: string): BankPresence[] {
    return this.dedupeByAccount(
      this.peers().filter((p) => p.tabId !== this.tab && p.route === route && p.subTab === subTab),
    );
  }

  peersForAnchor(anchorId: string, field?: string): BankPresence[] {
    return this.peers().filter(
      (p) =>
        p.tabId !== this.tab &&
        p.anchorId === anchorId &&
        (field === undefined || p.field === field),
    );
  }

  jumpTo(target: Omit<CollabJumpTarget, 'nonce'>): void {
    this.jumpRequest.set({ ...target, nonce: ++this.jumpNonce });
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

    const prevTransition = el.style.transition;
    const prevOutline = el.style.outline;
    const prevOutlineOffset = el.style.outlineOffset;
    el.style.transition = 'outline-color 200ms ease, box-shadow 200ms ease';
    el.style.outline = `2px solid ${ring}`;
    el.style.outlineOffset = '3px';

    const timer = setTimeout(() => {
      el.style.outline = prevOutline;
      el.style.outlineOffset = prevOutlineOffset;
      el.style.transition = prevTransition;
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

  private pushPresence(immediate = false): void {
    if (!this.isOnlineFn?.() || !this.sendPresenceFn || this.closed) return;
    const now = Date.now();
    const elapsed = now - this.lastPresenceSentAt;

    if (immediate || elapsed >= PRESENCE_THROTTLE_MS) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = undefined;
      this.lastPresenceSentAt = now;
      this.sendPresenceFn({ ...this.presenceState });
      return;
    }

    if (!this.presenceTimer) {
      this.presenceTimer = setTimeout(() => {
        this.presenceTimer = undefined;
        if (!this.isOnlineFn?.() || !this.sendPresenceFn || this.closed) return;
        this.lastPresenceSentAt = Date.now();
        this.sendPresenceFn({ ...this.presenceState });
      }, PRESENCE_THROTTLE_MS - elapsed);
    }
  }

  private dedupeByAccount(list: BankPresence[]): BankPresence[] {
    const byAccount = new Map<string, BankPresence>();
    for (const peer of list) {
      const prev = byAccount.get(peer.accountId);
      if (!prev || peer.lastActiveAt > prev.lastActiveAt) {
        byAccount.set(peer.accountId, peer);
      }
    }
    return [...byAccount.values()];
  }
}
