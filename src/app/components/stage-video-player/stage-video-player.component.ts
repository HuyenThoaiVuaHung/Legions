import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { MatIcon } from '@angular/material/icon';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { Role } from '../../core/contracts/api';
import {
  PreloadFmp4Asset,
  VideoPlaybackState,
  VideoStateUpdate,
  VideoTarget,
} from '../../core/contracts/game';
import { ActiveFmp4State, MediaPreloadService } from '../../core/services/media-preload.service';
import { NetworkService } from '../../core/services/network.service';
import { SessionService } from '../../core/services/session.service';
import { SfxService } from '../../core/services/sfx.service';

interface PendingAppend {
  kind: 'init' | 'chunk';
  index?: number;
  bytes: Uint8Array<ArrayBuffer>;
}

type MediaSourceCtor = typeof MediaSource;

function getMediaSourceCtor(): MediaSourceCtor | null {
  const g = globalThis as unknown as {
    MediaSource?: MediaSourceCtor;
    ManagedMediaSource?: MediaSourceCtor;
  };
  return g.MediaSource ?? g.ManagedMediaSource ?? null;
}

@Component({
  selector: 'stage-video-player',
  templateUrl: './stage-video-player.component.html',
  styleUrl: './stage-video-player.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatIcon, MatProgressSpinner],
})
export class StageVideoPlayerComponent {
  private readonly network = inject(NetworkService);
  private readonly session = inject(SessionService);
  private readonly sfx = inject(SfxService);
  private readonly mediaPreload = inject(MediaPreloadService);
  private readonly destroyRef = inject(DestroyRef);

  readonly src = input<string>('');
  readonly mediaFile = input<string | null>(null);
  readonly target = input.required<VideoTarget>();
  readonly poster = input<string | null>(null);
  /** Only Viewer screens expand to remote full-viewport takeover. */
  readonly allowRemoteFullscreen = input(false);

  private readonly videoEl = viewChild<ElementRef<HTMLVideoElement>>('video');
  private readonly canvasEl = viewChild<ElementRef<HTMLCanvasElement>>('canvas');

  protected readonly remoteState = signal<VideoPlaybackState | null>(null);
  protected readonly playing = signal(false);
  protected readonly buffering = signal(false);
  protected readonly hasError = signal(false);
  protected readonly mseUrl = signal<string | null>(null);
  private autoplayMutedFallback = false;
  private internalSyncing = false;
  private lastServerTime = 0;
  private lastServerPerfNow = 0;

  /** True when this seat is a contestant and requires anti-scrub enforcement. */
  protected readonly isPlayerSeat = computed(() => this.session.role() === Role.Player);

  /** Active time-gated fMP4 state from MediaPreloadService, if packaged and MSE-supported. */
  protected readonly fmp4State = computed<ActiveFmp4State | null>(() => {
    const file = this.mediaFile();
    if (!file) return null;
    const state = this.mediaPreload.getFmp4State(this.target(), file);
    if (!state) return null;
    const ctor = getMediaSourceCtor();
    if (!ctor || !ctor.isTypeSupported(state.entry.mime)) return null;
    return state;
  });

  protected readonly useMse = computed(() => this.fmp4State() !== null);

  protected readonly effectiveVideoSrc = computed(() =>
    this.useMse() ? this.mseUrl() : (this.src() || null),
  );

  /**
   * Fallback protection when ffmpeg fMP4 is unavailable: render the decrypted
   * whole video through an off-DOM video element onto a canvas on player seats.
   */
  protected readonly useCanvasFallback = computed(
    () => this.isPlayerSeat() && !this.useMse() && !!this.src(),
  );

  protected readonly isRemoteFullscreen = computed(
    () => this.allowRemoteFullscreen() && (this.remoteState()?.fullscreen ?? false),
  );

  private pendingSync: { state: VideoPlaybackState; serverTime: number } | null = null;

  // MSE runtime state
  private mseAssetId: string | null = null;
  private mseEntry: PreloadFmp4Asset | null = null;
  private mseSessionId = 0;
  private mediaSource: MediaSource | null = null;
  private mseObjectUrl: string | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private initRequested = false;
  private initAppended = false;
  private readonly requestedChunks = new Set<number>();
  private readonly appendedChunks = new Set<number>();
  private appendQueue: PendingAppend[] = [];
  private endOfStreamPending = false;

  // Off-DOM canvas fallback state
  private offscreenVideo: HTMLVideoElement | null = null;
  private offscreenSrc = '';
  private canvasRafId: number | null = null;

  constructor() {
    effect(() => {
      const snapshot = this.session.liveState();
      if (!snapshot) return;
      const target = untracked(() => this.target());
      const state = target === 'tt' ? snapshot.tt.video : snapshot.vd.video;
      if (state) this.applyRemoteState(state, snapshot.serverTime);
    });

    // Reset transient UI state on source change.
    effect(() => {
      const file = this.mediaFile();
      const src = this.src();
      void file;
      void src;
      this.hasError.set(false);
      this.buffering.set(false);
      this.autoplayMutedFallback = false;
      this.playing.set(false);
    });

    // Drive MSE lifecycle & incremental encrypted chunk decryption.
    effect(() => {
      const fmp4 = this.fmp4State();
      const video = this.videoEl()?.nativeElement ?? null;
      if (!fmp4) {
        if (this.mseAssetId !== null) this.teardownMse();
        return;
      }
      if (!video) return;
      this.syncMseWithState(video, fmp4);
    });

    // Drive off-DOM canvas renderer fallback for player seats when not using MSE.
    effect(() => {
      const useCanvas = this.useCanvasFallback();
      const src = this.src();
      const canvas = this.canvasEl()?.nativeElement ?? null;
      if (!useCanvas || !src || !canvas) {
        this.teardownOffscreenCanvas();
        return;
      }
      this.setupOffscreenCanvas(src, canvas);
    });

    const offs = [
      this.network.on<[VideoStateUpdate]>('video-state', (update) => {
        if (update.target !== this.target()) return;
        this.applyRemoteState(update.state, update.serverTime);
      }),
      this.sfx.onUnlock(() => {
        if (this.autoplayMutedFallback) {
          this.unmuteAfterGesture();
        }
      }),
    ];

    this.destroyRef.onDestroy(() => {
      offs.forEach((off) => off());
      this.teardownMse();
      this.teardownOffscreenCanvas();
    });
  }

  // ----------------------------------------------------------- DOM events

  protected onLoadedMetadata(): void {
    const video = this.activeVideoElement();
    if (!video) return;
    this.hasError.set(false);
    this.applyLatestSyncToVideo(video);
  }

  protected onPlay(): void {
    this.playing.set(true);
    this.buffering.set(false);
  }

  protected onPause(): void {
    const video = this.activeVideoElement();
    const state = this.remoteState();
    if (
      this.isPlayerSeat() &&
      !this.internalSyncing &&
      video &&
      state?.playing &&
      !video.ended &&
      this.hasBufferedRangeAt(video, this.estimateServerPosSec(state))
    ) {
      void video.play().catch(() => undefined);
      return;
    }
    this.playing.set(false);
    this.buffering.set(false);
  }

  protected onSeeking(): void {
    if (!this.isPlayerSeat() || this.internalSyncing) return;
    const video = this.activeVideoElement();
    const state = this.remoteState();
    if (!video || !state) return;
    const expected = this.clampedServerPos(video, state);
    if (Number.isFinite(expected) && Math.abs(video.currentTime - expected) > 0.35) {
      this.setVideoCurrentTime(video, expected);
    }
  }

  protected onRateChange(): void {
    if (!this.isPlayerSeat()) return;
    const video = this.activeVideoElement();
    if (video && video.playbackRate !== 1) {
      video.playbackRate = 1;
    }
  }

  protected onWaiting(): void {
    if (this.playing()) this.buffering.set(true);
  }

  protected onCanPlay(): void {
    this.buffering.set(false);
  }

  protected onEnded(): void {
    this.playing.set(false);
    this.buffering.set(false);
  }

  protected onError(): void {
    if (this.useMse() && !this.initAppended) return;
    this.buffering.set(false);
    this.playing.set(false);
    this.hasError.set(true);
  }

  // ----------------------------------------------------------- MSE pipeline

  private syncMseWithState(video: HTMLVideoElement, fmp4: ActiveFmp4State): void {
    const { entry, initKeyB64, chunkKeys } = fmp4;
    if (this.mseAssetId !== entry.assetId) {
      this.teardownMse();
      this.mseAssetId = entry.assetId;
      this.mseEntry = entry;
      const mySession = ++this.mseSessionId;
      const Ctor = getMediaSourceCtor();
      if (!Ctor) return;
      const ms = new Ctor();
      this.mediaSource = ms;
      this.mseObjectUrl = URL.createObjectURL(ms);
      this.mseUrl.set(this.mseObjectUrl);
      ms.addEventListener(
        'sourceopen',
        () => {
          if (mySession !== this.mseSessionId || this.mediaSource !== ms) return;
          try {
            const sb = ms.addSourceBuffer(entry.mime);
            this.sourceBuffer = sb;
            sb.addEventListener('updateend', () => {
              if (mySession !== this.mseSessionId) return;
              this.onSourceBufferUpdateEnd(mySession);
            });
            this.drainAppendQueue(mySession);
          } catch {
            this.hasError.set(true);
          }
        },
        { once: true },
      );
    }

    const sessionId = this.mseSessionId;

    if (initKeyB64 && !this.initRequested) {
      this.initRequested = true;
      void this.mediaPreload
        .decryptFmp4Part(entry.assetId, entry.init, initKeyB64)
        .then((bytes) => {
          if (sessionId !== this.mseSessionId) return;
          this.appendQueue.unshift({ kind: 'init', bytes });
          this.drainAppendQueue(sessionId);
        })
        .catch(() => {
          if (sessionId === this.mseSessionId) this.initRequested = false;
        });
    }

    for (const [index, keyB64] of chunkKeys.entries()) {
      if (this.requestedChunks.has(index)) continue;
      const chunkMeta = entry.chunks[index];
      if (!chunkMeta) continue;
      this.requestedChunks.add(index);
      void this.mediaPreload
        .decryptFmp4Part(entry.assetId, chunkMeta, keyB64)
        .then((bytes) => {
          if (sessionId !== this.mseSessionId) return;
          this.appendQueue.push({ kind: 'chunk', index, bytes });
          this.drainAppendQueue(sessionId);
        })
        .catch(() => {
          if (sessionId === this.mseSessionId) this.requestedChunks.delete(index);
        });
    }
  }

  private drainAppendQueue(sessionId: number): void {
    if (sessionId !== this.mseSessionId) return;
    const sb = this.sourceBuffer;
    const ms = this.mediaSource;
    if (!sb || !ms || ms.readyState !== 'open' || sb.updating) return;

    // Never append media chunks before the init segment has been appended.
    const nextIdx = this.initAppended
      ? 0
      : this.appendQueue.findIndex((item) => item.kind === 'init');
    if (nextIdx === -1 || this.appendQueue.length === 0) {
      if (this.endOfStreamPending && this.mseEntry && this.appendedChunks.size >= this.mseEntry.chunks.length) {
        this.endOfStreamPending = false;
        try {
          if (ms.readyState === 'open') ms.endOfStream();
        } catch {
          // Ignore invalid state transitions during teardown.
        }
      }
      return;
    }

    const [item] = this.appendQueue.splice(nextIdx, 1);
    if (!item) return;
    try {
      sb.appendBuffer(item.bytes);
      if (item.kind === 'init') {
        this.initAppended = true;
      } else if (item.index !== undefined) {
        this.appendedChunks.add(item.index);
        if (this.mseEntry && this.appendedChunks.size >= this.mseEntry.chunks.length) {
          this.endOfStreamPending = true;
        }
      }
    } catch {
      // If SourceBuffer quota is exceeded or state changed, avoid crashing playback.
    }
  }

  private onSourceBufferUpdateEnd(sessionId: number): void {
    if (sessionId !== this.mseSessionId) return;
    const ms = this.mediaSource;
    const entry = this.mseEntry;
    if (
      ms &&
      entry &&
      this.initAppended &&
      ms.readyState === 'open' &&
      !this.sourceBuffer?.updating &&
      (!Number.isFinite(ms.duration) || Math.abs(ms.duration - entry.durationSec) > 0.5)
    ) {
      try {
        ms.duration = entry.durationSec;
      } catch {
        // Some browsers clamp duration once buffered; safe to ignore.
      }
    }

    this.drainAppendQueue(sessionId);

    const video = this.videoEl()?.nativeElement;
    if (video && this.appendedChunks.size > 0) {
      this.applyLatestSyncToVideo(video);
    }
  }

  private teardownMse(): void {
    this.mseSessionId++;
    this.mseAssetId = null;
    this.mseEntry = null;
    this.initRequested = false;
    this.initAppended = false;
    this.requestedChunks.clear();
    this.appendedChunks.clear();
    this.appendQueue = [];
    this.endOfStreamPending = false;
    this.sourceBuffer = null;
    if (this.mediaSource) {
      try {
        if (this.mediaSource.readyState === 'open') {
          this.mediaSource.endOfStream();
        }
      } catch {
        // Ignore teardown errors.
      }
      this.mediaSource = null;
    }
    if (this.mseObjectUrl) {
      URL.revokeObjectURL(this.mseObjectUrl);
      this.mseObjectUrl = null;
    }
    this.mseUrl.set(null);
  }

  // ------------------------------------------------ Off-DOM canvas fallback

  private setupOffscreenCanvas(src: string, canvas: HTMLCanvasElement): void {
    if (this.offscreenVideo && this.offscreenSrc === src) return;
    this.teardownOffscreenCanvas();

    const video = document.createElement('video');
    video.playsInline = true;
    video.preload = 'auto';
    video.src = src;
    this.offscreenVideo = video;
    this.offscreenSrc = src;

    video.addEventListener('loadedmetadata', () => this.onLoadedMetadata());
    video.addEventListener('play', () => this.onPlay());
    video.addEventListener('pause', () => this.onPause());
    video.addEventListener('waiting', () => this.onWaiting());
    video.addEventListener('canplay', () => this.onCanPlay());
    video.addEventListener('ended', () => this.onEnded());
    video.addEventListener('error', () => this.onError());

    const ctx = canvas.getContext('2d');
    const draw = () => {
      if (this.offscreenVideo !== video) return;
      if (ctx && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      }
      this.canvasRafId = requestAnimationFrame(draw);
    };
    this.canvasRafId = requestAnimationFrame(draw);
  }

  private teardownOffscreenCanvas(): void {
    if (this.canvasRafId !== null) {
      cancelAnimationFrame(this.canvasRafId);
      this.canvasRafId = null;
    }
    if (this.offscreenVideo) {
      this.offscreenVideo.pause();
      this.offscreenVideo.removeAttribute('src');
      this.offscreenVideo.load();
      this.offscreenVideo = null;
    }
    this.offscreenSrc = '';
  }

  // ----------------------------------------------------------- Playback sync

  private activeVideoElement(): HTMLVideoElement | null {
    if (this.useCanvasFallback()) return this.offscreenVideo;
    return this.videoEl()?.nativeElement ?? null;
  }

  private unmuteAfterGesture(): void {
    const video = this.activeVideoElement();
    const state = this.remoteState();
    this.autoplayMutedFallback = false;
    if (!video || !state) return;
    video.volume = state.volume;
    video.muted = state.muted;
    if (state.playing && video.paused) {
      void video.play().catch(() => undefined);
    }
  }

  private applyRemoteState(state: VideoPlaybackState, serverTime: number): void {
    this.remoteState.set(state);
    this.lastServerTime = serverTime;
    this.lastServerPerfNow = performance.now();
    const video = this.activeVideoElement();
    if (!video || video.readyState < 1 || (this.useMse() && this.appendedChunks.size === 0)) {
      this.pendingSync = { state, serverTime };
      if (video) {
        video.volume = state.volume;
        video.muted = state.muted;
      }
      return;
    }
    this.pendingSync = null;
    this.syncVideoElement(video, state, serverTime);
  }

  private applyLatestSyncToVideo(video: HTMLVideoElement): void {
    if (this.pendingSync) {
      const { state, serverTime } = this.pendingSync;
      this.pendingSync = null;
      this.syncVideoElement(video, state, serverTime);
      return;
    }
    const state = this.remoteState();
    if (state) {
      const approxServerTime =
        this.lastServerTime > 0
          ? this.lastServerTime + (performance.now() - this.lastServerPerfNow)
          : Date.now();
      this.syncVideoElement(video, state, approxServerTime);
    }
  }

  private estimateServerPosSec(state: VideoPlaybackState): number {
    if (state.playing && state.startedAt !== null) {
      const approxNow =
        this.lastServerTime > 0
          ? this.lastServerTime + (performance.now() - this.lastServerPerfNow)
          : Date.now();
      return state.positionSec + Math.max(0, (approxNow - state.startedAt) / 1000);
    }
    return state.positionSec;
  }

  private clampedServerPos(video: HTMLVideoElement, state: VideoPlaybackState): number {
    const desired = this.estimateServerPosSec(state);
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
    return Math.min(desired, Math.max(0, dur - 0.1));
  }

  private hasBufferedRangeAt(video: HTMLVideoElement, posSec: number): boolean {
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (posSec >= ranges.start(i) - 0.25 && posSec <= ranges.end(i) + 0.15) {
        return true;
      }
    }
    return false;
  }

  private setVideoCurrentTime(video: HTMLVideoElement, pos: number): void {
    this.internalSyncing = true;
    try {
      video.currentTime = pos;
    } finally {
      this.internalSyncing = false;
    }
  }

  private syncVideoElement(
    video: HTMLVideoElement,
    state: VideoPlaybackState,
    serverTime: number,
  ): void {
    video.volume = Math.min(1, Math.max(0, state.volume));
    video.muted = state.muted;
    if (state.muted) this.autoplayMutedFallback = false;

    const desiredPos =
      state.playing && state.startedAt !== null
        ? state.positionSec + Math.max(0, (serverTime - state.startedAt) / 1000)
        : state.positionSec;

    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
    const clampedPos = Math.min(desiredPos, Math.max(0, dur - 0.1));

    // In MSE mode, wait until the target chunk is actually buffered before seeking/playing.
    if (this.useMse() && !this.hasBufferedRangeAt(video, clampedPos)) {
      if (state.playing) {
        this.buffering.set(true);
        this.pendingSync = { state, serverTime };
      }
      return;
    }

    const threshold = state.playing ? 0.45 : 0.05;
    if (
      Number.isFinite(clampedPos) &&
      (Math.abs(video.currentTime - clampedPos) > threshold ||
        (state.positionSec === 0 && desiredPos < 0.25 && video.currentTime > 0.4))
    ) {
      this.setVideoCurrentTime(video, clampedPos);
    }

    if (state.playing) {
      if (desiredPos >= dur - 0.15) return;
      if (video.paused) {
        this.internalSyncing = true;
        void video
          .play()
          .catch(() => {
            if (!video.muted) {
              video.muted = true;
              this.autoplayMutedFallback = true;
              void video.play().catch(() => undefined);
            }
          })
          .finally(() => {
            this.internalSyncing = false;
          });
      }
    } else if (!video.paused) {
      this.internalSyncing = true;
      try {
        video.pause();
      } finally {
        this.internalSyncing = false;
      }
    }
  }
}
