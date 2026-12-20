import { ChangeDetectionStrategy, Component, afterNextRender, effect, inject, signal } from '@angular/core';
import { EditorDataService } from '../services/editor.data.service';
import { MatSelectModule } from '@angular/material/select';
import { ReactiveFormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { QuestionTableComponent } from '../components/question-table/question-table.component';
import { O24ControlType } from '../editor.interfaces';
import { BankPresence } from '../../core/contracts/bank';
import { CollabPresenceService } from '../../host/collab-presence.service';
import { collabColor } from '../../host/collab-colors';

const handledJumpNonce = new WeakMap<CollabPresenceService, number>();

@Component({
  selector: 'app-kd',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    MatSelectModule,
    ReactiveFormsModule,
    MatButtonModule,
    MatIconModule,
    QuestionTableComponent,
  ],
  templateUrl: './kd.component.html',
  styleUrl: './kd.component.scss',
})
export class EditorKdComponent {
  protected readonly collabColor = collabColor;
  public readonly selectedO24Control = signal<O24ControlType>(O24ControlType.SINGLEPLAYER);
  public readonly selectedO24SingleplayerPlayerIndex = signal(0);
  public readonly selectedO23QuestionPack = signal(0);
  public readonly controlType = O24ControlType;

  readonly editorDataService = inject(EditorDataService);
  private readonly presence = inject(CollabPresenceService, { optional: true });

  constructor() {
    const presence = this.presence;
    if (presence) {
      afterNextRender(() => this.syncSubTab());
      effect(() => {
        const jump = presence.jumpRequest();
        if (!jump || jump.route !== 'kd' || handledJumpNonce.get(presence) === jump.nonce) return;
        handledJumpNonce.set(presence, jump.nonce);
        const sub = jump.subTab;
        if (!sub) return;
        if (sub === 'multi') {
          this.selectedO24Control.set(O24ControlType.MULTIPLAYER);
          this.syncSubTab();
        } else if (sub.startsWith('single-')) {
          const idx = Number.parseInt(sub.slice(7), 10);
          if (this.editorDataService.editorData?.matchData.matchVersion === 23) {
            if (Number.isInteger(idx) && idx >= 0 && idx < 3) {
              this.selectedO23QuestionPack.set(idx);
              this.syncSubTab();
            }
          } else if (Number.isInteger(idx) && idx >= 0 && idx < 4) {
            this.selectedO24Control.set(O24ControlType.SINGLEPLAYER);
            this.selectedO24SingleplayerPlayerIndex.set(idx);
            this.syncSubTab();
          }
        } else if (sub.startsWith('pack-')) {
          const idx = Number.parseInt(sub.slice(5), 10);
          if (Number.isInteger(idx) && idx >= 0 && idx < 3) {
            this.selectedO23QuestionPack.set(idx);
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

  protected currentSubTab(): string {
    const version = this.editorDataService.editorData?.matchData.matchVersion;
    if (version === 23) return `single-${this.selectedO23QuestionPack()}`;
    if (this.selectedO24Control() === O24ControlType.MULTIPLAYER) return 'multi';
    return `single-${this.selectedO24SingleplayerPlayerIndex()}`;
  }

  protected syncSubTab(): void {
    this.presence?.setSubTab(this.currentSubTab());
  }

  protected onO24ControlChange(value: O24ControlType): void {
    this.selectedO24Control.set(value);
    this.syncSubTab();
  }

  protected onO24PlayerChange(index: number): void {
    this.selectedO24SingleplayerPlayerIndex.set(index);
    this.syncSubTab();
  }

  protected multiPeers(): BankPresence[] {
    return this.presence?.peersForSubTab('kd', 'multi') ?? [];
  }

  protected singlePeers(): BankPresence[] {
    const presence = this.presence;
    if (!presence) return [];
    const seen = new Set<string>();
    const out: BankPresence[] = [];
    for (let i = 0; i < 4; i++) {
      for (const peer of presence.peersForSubTab('kd', `single-${i}`)) {
        if (!seen.has(peer.accountId)) {
          seen.add(peer.accountId);
          out.push(peer);
        }
      }
    }
    return out;
  }

  protected playerPeers(index: number): BankPresence[] {
    return this.presence?.peersForSubTab('kd', `single-${index}`) ?? [];
  }

  protected packPeers(index: number): BankPresence[] {
    return this.presence?.peersForSubTab('kd', `single-${index}`) ?? [];
  }

  public save(): void {
    this.editorDataService.saveCurrentEditorData();
  }

  public changeO23QuestionPackIndex(index: number): void {
    this.selectedO23QuestionPack.set(index);
    this.syncSubTab();
  }
}
