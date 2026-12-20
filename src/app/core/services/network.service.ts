import { Injectable, signal } from '@angular/core';
import { io, Socket } from 'socket.io-client';
import { STORAGE_KEYS } from '../constants';
import { PublicRoom } from '../contracts/api';
import {
  BankActivityEvent,
  BankActivityInput,
  BankPresence,
  BankPresenceState,
  BankYjsResetPayload,
  BankYjsUpdateAck,
  CollabSection,
} from '../contracts/bank';

export enum ConnectionStatus {
  Disconnected = 'disconnected',
  Connecting = 'connecting',
  Connected = 'connected',
  Error = 'error',
}

export interface BankSocketHandle {
  sendSyncStep1(stateVector: Uint8Array, epoch?: number): void;
  sendSyncStep2(update: Uint8Array, epoch?: number, onAck?: (res: BankYjsUpdateAck) => void): void;
  sendUpdate(update: Uint8Array, epoch?: number, onAck?: (res: BankYjsUpdateAck) => void): void;
  sendPresence(state: BankPresenceState): void;
  sendActivity(input: BankActivityInput): void;
  disconnect(): void;
}

export interface BankSocketHandlers {
  onChanged: () => void;
  onPresence: (peers: BankPresence[]) => void;
  onStatus: (state: 'connecting' | 'connected' | 'disconnected' | 'revoked') => void;
  onSyncStep1: (sv: Uint8Array, epoch?: number) => void;
  onSyncStep2: (update: Uint8Array, epoch?: number) => void;
  onUpdate: (update: Uint8Array) => void;
  onReset: (fullState: Uint8Array, epoch?: number) => void;
  onError: (message: string) => void;
  onActivityInit: (events: BankActivityEvent[]) => void;
  onActivityEvent: (event: BankActivityEvent) => void;
}

function toUint8Array(payload: unknown): Uint8Array | null {
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (
    payload !== null &&
    typeof payload === 'object' &&
    'data' in payload &&
    Array.isArray((payload as { data: unknown }).data)
  ) {
    return new Uint8Array((payload as { data: number[] }).data);
  }
  return null;
}

const ACK_TIMEOUT_MS = 5000;
const ACK_TIMEOUT_ERROR = 'Hết thời gian chờ máy chủ xác nhận.';
const VALID_ACK_CODES = new Set(['rejected', 'stale-epoch', 'denied', 'invalid']);

function parseEpochField(
  payload: unknown,
  key: 'sv' | 'update' | 'state',
): { bytes: Uint8Array; epoch?: number } | null {
  if (
    payload !== null &&
    typeof payload === 'object' &&
    !(payload instanceof Uint8Array) &&
    !(payload instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(payload) &&
    key in payload
  ) {
    const obj = payload as Record<string, unknown>;
    const bytes = toUint8Array(obj[key]);
    if (!bytes) return null;
    const epoch = typeof obj['epoch'] === 'number' && Number.isFinite(obj['epoch']) ? obj['epoch'] : undefined;
    return { bytes, epoch };
  }
  const bytes = toUint8Array(payload);
  return bytes ? { bytes } : null;
}

function parseResetPayload(raw: unknown): BankYjsResetPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const state = toUint8Array(obj['state']);
  const epoch = obj['epoch'];
  if (!state || typeof epoch !== 'number' || !Number.isFinite(epoch)) return null;
  return { epoch, state };
}

function parseUpdateAck(err: unknown, res: unknown): BankYjsUpdateAck {
  if (err) return { ok: false, error: ACK_TIMEOUT_ERROR };
  if (res && typeof res === 'object' && 'ok' in res) {
    const obj = res as Record<string, unknown>;
    if (obj['ok'] === true) {
      const epoch = typeof obj['epoch'] === 'number' && Number.isFinite(obj['epoch']) ? obj['epoch'] : 0;
      return { ok: true, epoch };
    }
    if (obj['ok'] === false) {
      const code =
        typeof obj['code'] === 'string' && VALID_ACK_CODES.has(obj['code'])
          ? (obj['code'] as 'rejected' | 'stale-epoch' | 'denied' | 'invalid')
          : undefined;
      return {
        ok: false,
        error: typeof obj['error'] === 'string' && obj['error'].trim() ? obj['error'] : 'Không thể lưu thay đổi.',
        code,
        reset: parseResetPayload(obj['reset']),
      };
    }
  }
  return { ok: false, error: ACK_TIMEOUT_ERROR };
}

function toErrorMessage(payload: unknown): string {
  if (typeof payload === 'string' && payload.trim()) return payload;
  if (payload && typeof payload === 'object') {
    const obj = payload as { error?: unknown; message?: unknown };
    if (typeof obj.error === 'string' && obj.error.trim()) return obj.error;
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message;
  }
  return 'Lỗi đồng bộ dữ liệu.';
}

/**
 * Owns the socket.io connection and the server base URL. Nothing outside
 * this file (and SessionService) may touch the raw Socket.
 */
@Injectable({ providedIn: 'root' })
export class NetworkService {
  private socketRef: Socket | null = null;
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  readonly status = signal(ConnectionStatus.Disconnected);
  readonly serverUrl = signal(localStorage.getItem(STORAGE_KEYS.serverUrl) ?? '');

  /** HTTP base for REST/media calls; '' means same-origin. */
  apiBase(): string {
    return this.serverUrl().replace(/\/$/, '');
  }

  /** (Re)connects, replacing any previous socket. Token rides the handshake. */
  connect(url: string, token?: string): Socket {
    this.socketRef?.removeAllListeners();
    this.socketRef?.disconnect();

    this.serverUrl.set(url);
    this.status.set(ConnectionStatus.Connecting);
    const socket = io(url || window.location.origin, {
      auth: token ? { token } : undefined,
    });
    this.socketRef = socket;
    for (const [event, handlers] of this.listeners) {
      for (const handler of handlers) {
        socket.on(event, handler);
      }
    }

    socket.on('connect', () => {
      this.status.set(ConnectionStatus.Connected);
      this.serverUrl.set(url);
      localStorage.setItem(STORAGE_KEYS.serverUrl, url);
    });
    socket.on('connect_error', () => {
      this.status.set(ConnectionStatus.Error);
      socket.disconnect();
    });
    socket.on('disconnect', () => {
      if (this.status() !== ConnectionStatus.Error) {
        this.status.set(ConnectionStatus.Disconnected);
      }
    });
    return socket;
  }

  /** Landing-page room list: a tokenless lobby socket, independent of the session socket. */
  watchRooms(url: string, handler: (rooms: PublicRoom[]) => void): () => void {
    const lobby = io(url || window.location.origin, { auth: { lobby: true } });
    lobby.on('rooms-list', handler);
    return () => {
      lobby.removeAllListeners();
      lobby.disconnect();
    };
  }

  /** Authoring has its own account-authenticated connection, independent of live rooms. */
  watchBank(
    setId: string,
    tabId: string,
    handlers: BankSocketHandlers,
    getRoute?: () => CollabSection,
  ): BankSocketHandle {
    const rawBase = this.apiBase() || window.location.origin;
    const parsed = new URL(rawBase, window.location.origin);
    const prefix = parsed.pathname.replace(/\/+$/, '');
    const namespaceUrl = `${parsed.origin}/bank`;
    const socket = io(namespaceUrl, {
      ...(prefix ? { path: `${prefix}/socket.io` } : {}),
      auth: (cb) =>
        cb({
          token: localStorage.getItem(STORAGE_KEYS.accountToken),
          setId,
          tabId,
          ...(getRoute ? { route: getRoute() } : {}),
        }),
    });

    let revoked = false;
    const onReconnectAttempt = () => {
      if (!revoked) handlers.onStatus('connecting');
    };
    handlers.onStatus('connecting');
    socket.io.on('reconnect_attempt', onReconnectAttempt);

    socket.on('changed', () => handlers.onChanged());
    socket.on('presence', (peers: BankPresence[]) => {
      if (Array.isArray(peers)) handlers.onPresence(peers);
    });
    socket.on('connect', () => {
      if (!revoked) handlers.onStatus('connected');
    });
    socket.on('disconnect', () => {
      if (!revoked) handlers.onStatus('disconnected');
    });
    socket.on('connect_error', (err: unknown) => {
      if (revoked) return;
      handlers.onError(toErrorMessage(err));
      handlers.onStatus('disconnected');
    });
    socket.on('access-revoked', () => {
      revoked = true;
      handlers.onStatus('revoked');
      socket.disconnect();
    });

    socket.on('yjs:sync-step1', (payload: unknown) => {
      const msg = parseEpochField(payload, 'sv');
      if (msg) handlers.onSyncStep1(msg.bytes, msg.epoch);
    });
    socket.on('yjs:sync-step2', (payload: unknown) => {
      const msg = parseEpochField(payload, 'update');
      if (msg) handlers.onSyncStep2(msg.bytes, msg.epoch);
    });
    socket.on('yjs:update', (payload: unknown) => {
      const msg = parseEpochField(payload, 'update');
      if (msg) handlers.onUpdate(msg.bytes);
    });
    socket.on('yjs:reset', (payload: unknown) => {
      const msg = parseEpochField(payload, 'state');
      if (msg) handlers.onReset(msg.bytes, msg.epoch);
    });
    socket.on('yjs:error', (payload: unknown) => {
      handlers.onError(toErrorMessage(payload));
    });

    socket.on('activity:init', (events: BankActivityEvent[]) => {
      if (Array.isArray(events)) handlers.onActivityInit(events);
    });
    socket.on('activity:event', (event: BankActivityEvent) => {
      if (event && typeof event === 'object') handlers.onActivityEvent(event);
    });

    return {
      sendSyncStep1: (stateVector: Uint8Array, epoch?: number) => {
        socket.emit('yjs:sync-step1', { epoch: epoch ?? 0, sv: stateVector });
      },
      sendSyncStep2: (update: Uint8Array, epoch?: number, onAck?: (res: BankYjsUpdateAck) => void) => {
        const payload = { epoch: epoch ?? 0, update };
        if (onAck) {
          socket.timeout(ACK_TIMEOUT_MS).emit('yjs:sync-step2', payload, (err: unknown, res: unknown) => {
            onAck(parseUpdateAck(err, res));
          });
        } else {
          socket.emit('yjs:sync-step2', payload);
        }
      },
      sendUpdate: (update: Uint8Array, epoch?: number, onAck?: (res: BankYjsUpdateAck) => void) => {
        const payload = epoch !== undefined ? { epoch, update } : { update };
        if (onAck) {
          socket.timeout(ACK_TIMEOUT_MS).emit('yjs:update', payload, (err: unknown, res: unknown) => {
            onAck(parseUpdateAck(err, res));
          });
        } else {
          socket.emit('yjs:update', payload);
        }
      },
      sendPresence: (state: BankPresenceState) => {
        socket.emit('presence:update', state);
      },
      sendActivity: (input: BankActivityInput) => {
        socket.emit('activity:push', input);
      },
      disconnect: () => {
        socket.io.off('reconnect_attempt', onReconnectAttempt);
        socket.removeAllListeners();
        socket.disconnect();
      },
    };
  }

  closeRoomSocket(): void {
    this.socketRef?.removeAllListeners();
    this.socketRef?.disconnect();
    this.socketRef = null;
    this.status.set(ConnectionStatus.Disconnected);
  }

  disconnect(): void {
    this.closeRoomSocket();
    localStorage.removeItem(STORAGE_KEYS.serverUrl);
  }

  /** Subscribe to a server event across socket (re)connections. Returns an unsubscribe function. */
  on<T extends unknown[]>(event: string, handler: (...args: T) => void): () => void {
    const fn = handler as (...args: unknown[]) => void;
    let handlers = this.listeners.get(event);
    if (!handlers) {
      handlers = new Set();
      this.listeners.set(event, handlers);
    }
    if (!handlers.has(fn)) {
      handlers.add(fn);
      this.socketRef?.on(event, fn);
    }
    return () => {
      const current = this.listeners.get(event);
      if (current) {
        current.delete(fn);
        if (current.size === 0) this.listeners.delete(event);
      }
      this.socketRef?.off(event, fn);
    };
  }

  emit(event: string, ...args: unknown[]): void {
    this.socketRef?.emit(event, ...args);
  }

  /** Emit and wait for the server's ack (2 s timeout). Rejects when offline or on timeout. */
  emitWithAck(event: string, ...args: unknown[]): Promise<unknown> {
    if (!this.socketRef) return Promise.reject(new Error('socket not connected'));
    return this.socketRef.timeout(2000).emitWithAck(event, ...args);
  }

  get connected(): boolean {
    return this.status() === ConnectionStatus.Connected;
  }
}
