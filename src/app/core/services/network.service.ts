import { Injectable, signal } from '@angular/core';
import { io, Socket } from 'socket.io-client';
import { STORAGE_KEYS } from '../constants';
import { PublicRoom } from '../contracts/api';
import {
  BankActivityEvent,
  BankActivityInput,
  BankPresence,
  BankPresenceState,
} from '../contracts/bank';

export enum ConnectionStatus {
  Disconnected = 'disconnected',
  Connecting = 'connecting',
  Connected = 'connected',
  Error = 'error',
}

export interface BankSocketHandle {
  sendSyncStep1(stateVector: Uint8Array): void;
  sendUpdate(update: Uint8Array, onAck?: (res: { ok: boolean; error?: string }) => void): void;
  sendPresence(state: BankPresenceState): void;
  sendActivity(input: BankActivityInput): void;
  disconnect(): void;
}

export interface BankSocketHandlers {
  onChanged: () => void;
  onPresence: (peers: BankPresence[]) => void;
  onStatus: (state: 'connected' | 'disconnected' | 'revoked') => void;
  onSyncStep1: (sv: Uint8Array) => void;
  onSyncStep2: (update: Uint8Array) => void;
  onUpdate: (update: Uint8Array) => void;
  onReset: (fullState: Uint8Array) => void;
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
  watchBank(setId: string, tabId: string, handlers: BankSocketHandlers): BankSocketHandle {
    const socket = io(`${this.apiBase() || window.location.origin}/bank`, {
      auth: { token: localStorage.getItem(STORAGE_KEYS.accountToken), setId, tabId },
    });

    socket.on('changed', () => handlers.onChanged());
    socket.on('presence', (peers: BankPresence[]) => {
      if (Array.isArray(peers)) handlers.onPresence(peers);
    });
    socket.on('connect', () => handlers.onStatus('connected'));
    socket.on('disconnect', () => handlers.onStatus('disconnected'));
    socket.on('connect_error', () => handlers.onStatus('disconnected'));
    socket.on('access-revoked', () => {
      handlers.onStatus('revoked');
      socket.disconnect();
    });

    socket.on('yjs:sync-step1', (payload: unknown) => {
      const sv = toUint8Array(payload);
      if (sv) handlers.onSyncStep1(sv);
    });
    socket.on('yjs:sync-step2', (payload: unknown) => {
      const update = toUint8Array(payload);
      if (update) handlers.onSyncStep2(update);
    });
    socket.on('yjs:update', (payload: unknown) => {
      const update = toUint8Array(payload);
      if (update) handlers.onUpdate(update);
    });
    socket.on('yjs:reset', (payload: unknown) => {
      const fullState = toUint8Array(payload);
      if (fullState) handlers.onReset(fullState);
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
      sendSyncStep1: (stateVector: Uint8Array) => {
        socket.emit('yjs:sync-step1', stateVector);
      },
      sendUpdate: (update: Uint8Array, onAck?: (res: { ok: boolean; error?: string }) => void) => {
        if (onAck) {
          socket.emit('yjs:update', update, (res: unknown) => {
            if (res && typeof res === 'object' && 'ok' in res) {
              const r = res as { ok: boolean; error?: string };
              onAck({ ok: Boolean(r.ok), error: typeof r.error === 'string' ? r.error : undefined });
            } else {
              onAck({ ok: true });
            }
          });
        } else {
          socket.emit('yjs:update', update);
        }
      },
      sendPresence: (state: BankPresenceState) => {
        socket.emit('presence:update', state);
      },
      sendActivity: (input: BankActivityInput) => {
        socket.emit('activity:push', input);
      },
      disconnect: () => {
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
    handlers.add(fn);
    this.socketRef?.on(event, fn);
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
