import { ChangeDetectionStrategy, Component, afterNextRender, effect, inject, signal } from '@angular/core';
import { QuestionTableComponent } from '../components/question-table/question-table.component';
import { MatButtonModule } from '@angular/material/button';
import { EditorDataService } from '../services/editor.data.service';
import { CollabPresenceService } from '../../host/collab-presence.service';
import { collabColor } from '../../host/collab-colors';

const handledJumpNonce = new WeakMap<CollabPresenceService, number>();

@Component({
  selector: 'app-vd',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    QuestionTableComponent,
    MatButtonModule,
  ],
  templateUrl: './vd.component.html',
  styleUrl: './vd.component.scss',
})
export class EditorVdComponent {
  protected readonly presence = inject(CollabPresenceService, { optional: true });
  protected readonly collabColor = collabColor;
  public readonly selectedPlayerIndex = signal(0);

  constructor(public editorDataService: EditorDataService) {
    const presence = this.presence;
    if (presence) {
      afterNextRender(() => this.syncSubTab());
      effect(() => {
        const jump = presence.jumpRequest();
        if (!jump || jump.route !== 'vd' || handledJumpNonce.get(presence) === jump.nonce) return;
        handledJumpNonce.set(presence, jump.nonce);
        if (jump.subTab?.startsWith('p-')) {
          const idx = Number.parseInt(jump.subTab.slice(2), 10);
          if (Number.isInteger(idx) && idx >= 0 && idx < 4) {
            this.selectedPlayerIndex.set(idx);
            this.syncSubTab();
          }
        }
      });
    }
  }

  protected get editorData() {
    this.editorDataService.hosted?.docVersion();
    return this.editorDataService.editorData;
  }

  protected selectPlayer(index: number): void {
    this.selectedPlayerIndex.set(index);
    this.syncSubTab();
  }

  private syncSubTab(): void {
    this.presence?.setSubTab(`p-${this.selectedPlayerIndex()}`);
  }
}
