import { ChangeDetectionStrategy, Component, DestroyRef, effect, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { Role } from '../core/contracts/api';
import { SoundboardStateUpdate } from '../core/contracts/game';
import { NetworkService } from '../core/services/network.service';
import { SessionService } from '../core/services/session.service';
import { SfxService } from '../core/services/sfx.service';
import { SoundboardPlayerService } from '../core/services/soundboard-player.service';

/**
 * Shell for every player/viewer screen. Browsers block audio autoplay until
 * the user interacts with the page at least once, so this shows a one-shot
 * overlay hint and resumes any deferred/live looping or timed audio as soon
 * as the user clicks or presses a key.
 */
@Component({
  selector: 'app-player',
  templateUrl: './player.component.html',
  styleUrl: './player.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet],
  host: {
    '(window:keydown)': 'unlockAudio()',
  },
})
export class PlayerComponent {
  private readonly network = inject(NetworkService);
  private readonly session = inject(SessionService);
  private readonly soundboard = inject(SoundboardPlayerService);
  protected readonly sfx = inject(SfxService);

  constructor() {
    const destroyRef = inject(DestroyRef);
    const offLock = this.network.on<[boolean]>('waiting-screen-lock', (locked) => {
      if (locked) this.sfx.stopAll();
    });
    const offSoundboard = this.network.on<[SoundboardStateUpdate]>('soundboard-state', (update) => {
      if (this.session.role() === Role.Viewer) this.soundboard.sync(update);
    });

    effect(() => {
      const snapshot = this.session.liveState();
      if (!snapshot) return;
      if (snapshot.waitingScreenLocked) {
        this.sfx.stopAll();
      } else {
        this.sfx.syncFromLiveState(snapshot);
      }
      if (this.session.role() === Role.Viewer && snapshot.soundboard) {
        this.soundboard.sync({ state: snapshot.soundboard, serverTime: snapshot.serverTime });
      }
    });

    destroyRef.onDestroy(() => {
      offLock();
      offSoundboard();
      this.sfx.stopAll();
      this.soundboard.stop();
    });
  }

  unlockAudio(): void {
    if (this.sfx.audioBlocked()) {
      this.sfx.unlock();
    }
  }
}
