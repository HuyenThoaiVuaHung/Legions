import { inject, Injectable } from '@angular/core';
import { SoundboardStateUpdate } from '../contracts/game';
import { NetworkService } from './network.service';
import { SfxService } from './sfx.service';

interface PendingSoundboard {
  url: string;
  key: string;
  loop: boolean;
  volume: number;
  muted: boolean;
  baseOffsetSec: number;
  recordedAt: number;
}

/**
 * Drives custom room soundboard audio on the viewer/stage screen.
 * Mirrors server-authoritative playback state and resumes cleanly once
 * the user unlocks browser autoplay.
 */
@Injectable({ providedIn: 'root' })
export class SoundboardPlayerService {
  private readonly network = inject(NetworkService);
  private readonly sfx = inject(SfxService);

  private audio: HTMLAudioElement | null = null;
  private activeKey: string | null = null;
  private pending: PendingSoundboard | null = null;
  private readonly unsubscribeUnlock: () => void;

  constructor() {
    this.unsubscribeUnlock = this.sfx.onUnlock(() => {
      if (!this.pending) return;
      const p = this.pending;
      this.pending = null;
      const elapsed = p.baseOffsetSec + (Date.now() - p.recordedAt) / 1000;
      this.startAudio(p.url, p.key, elapsed, p.loop, p.volume, p.muted);
    });
  }

  sync(update: SoundboardStateUpdate): void {
    const { state, serverTime } = update;
    if (!state.playing || !state.url || !state.clipId || state.startedAt === null) {
      this.stop();
      return;
    }

    const resolvedUrl = this.resolveUrl(state.url);
    const key = `${state.clipId}:${state.startedAt}`;

    if (this.activeKey === key && this.audio) {
      this.audio.loop = state.loop;
      this.audio.volume = state.volume;
      this.audio.muted = state.muted;
      return;
    }
    if (this.pending?.key === key) {
      this.pending.loop = state.loop;
      this.pending.volume = state.volume;
      this.pending.muted = state.muted;
      return;
    }

    const offsetSec = Math.max(0, (serverTime - state.startedAt) / 1000);
    this.startAudio(resolvedUrl, key, offsetSec, state.loop, state.volume, state.muted);
  }

  stop(): void {
    this.pending = null;
    this.activeKey = null;
    if (this.audio) {
      this.audio.pause();
      this.audio.src = '';
      this.audio = null;
    }
  }

  private resolveUrl(raw: string): string {
    if (/^https?:\/\//i.test(raw)) return raw;
    return `${this.network.apiBase()}${raw}`;
  }

  private startAudio(
    url: string,
    key: string,
    offsetSec: number,
    loop: boolean,
    volume: number,
    muted: boolean,
  ): void {
    this.stop();
    const audio = new Audio(url);
    audio.loop = loop;
    audio.volume = volume;
    audio.muted = muted;
    this.audio = audio;
    this.activeKey = key;
    const recordedAt = Date.now();

    audio.addEventListener('ended', () => {
      if (this.audio === audio && !audio.loop) {
        this.audio = null;
        this.activeKey = null;
      }
    });

    const begin = (): void => {
      if (this.audio !== audio) return;
      if (offsetSec > 0.15 && Number.isFinite(audio.duration) && audio.duration > 0) {
        if (audio.loop) {
          audio.currentTime = offsetSec % audio.duration;
        } else if (offsetSec >= audio.duration - 0.3) {
          this.stop();
          return;
        } else {
          audio.currentTime = offsetSec;
        }
      }
      void audio.play().then(
        () => this.sfx.audioBlocked.set(false),
        () => {
          if (this.audio !== audio) return;
          this.sfx.audioBlocked.set(true);
          this.pending = {
            url,
            key,
            loop: audio.loop,
            volume: audio.volume,
            muted: audio.muted,
            baseOffsetSec: offsetSec,
            recordedAt,
          };
        },
      );
    };

    if (offsetSec > 0.15 && audio.readyState < 1) {
      audio.addEventListener('loadedmetadata', begin, { once: true });
      audio.load();
    } else {
      begin();
    }
  }
}
