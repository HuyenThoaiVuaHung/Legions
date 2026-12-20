import { inject, Injectable } from '@angular/core';
import { API_PATHS, Role } from '../contracts/api';
import { SessionService } from './session.service';
import { RoundKind } from '../contracts/game';
import { AssetService } from './asset.service';
import { MediaPreloadService } from './media-preload.service';
import { NetworkService } from './network.service';

/**
 * Resolves question-media file names to playable URLs:
 * - For Admin/MC: appends the short-lived HMAC staff media ticket (`?ticket=`).
 * - For Player/Viewer: returns the locally decrypted preloaded Blob URL so media
 *   renders instantaneously with zero network latency on reveal.
 */
@Injectable({ providedIn: 'root' })
export class MediaService {
  private readonly session = inject(SessionService);
  private readonly network = inject(NetworkService);
  private readonly assets = inject(AssetService);
  private readonly preload = inject(MediaPreloadService);

  /** Backend-hosted placeholder shown when a media name is empty. */
  get placeholder(): string {
    return this.assets.brand('placeholder');
  }

  /** URL for a media file of a round; placeholder when the name is empty. */
  resolve(kind: RoundKind | 'misc', fileName: string | undefined | null): string {
    if (!fileName) return this.placeholder;
    const role = this.session.role();
    if (kind !== 'misc' && (role === Role.Player || role === Role.Viewer || role === null)) {
      const decrypted = this.preload.resolveUrl(kind, fileName);
      if (decrypted) return decrypted;
      // Avoid firing speculative raw requests for fMP4 videos or while a whole key is decrypting.
      if (this.preload.getFmp4State(kind, fileName)) return '';
      if (this.preload.isWholeGrantPending(kind, fileName)) return this.placeholder;
    }
    return this.rawUrl(kind, fileName);
  }

  /**
   * Wait briefly for an already-preloaded audio file to finish decrypting
   * (typically < 2 ms) before falling back to the server URL.
   */
  async resolveAudioUrl(kind: RoundKind, fileName: string): Promise<string> {
    const role = this.session.role();
    if (role === Role.Player || role === Role.Viewer || role === null) {
      const decrypted = await this.preload.resolveUrlAsync(kind, fileName);
      if (decrypted) return decrypted;
    }
    return this.rawUrl(kind, fileName);
  }

  private rawUrl(kind: RoundKind | 'misc', fileName: string): string {
    const room = this.session.roomId();
    const base = `${this.network.apiBase()}${room ? API_PATHS.roomMediaFile(room, kind, fileName) : API_PATHS.mediaFile(kind, fileName)}`;
    if (kind === 'misc') return base;
    const ticket = this.session.mediaTicket();
    return ticket ? `${base}?ticket=${encodeURIComponent(ticket)}` : base;
  }
}
