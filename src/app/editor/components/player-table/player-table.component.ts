import { ChangeDetectionStrategy, Component, inject, input, output } from '@angular/core';
import {
  CdkDrag,
  CdkDragDrop,
  CdkDragHandle,
  CdkDropList,
  moveItemInArray,
} from '@angular/cdk/drag-drop';
import {
  InlineEditComponent,
  InlineEditModeDirective,
  InlineViewDirective,
} from '../../../components/inline-edit/inline-edit.component';
import { FormsModule } from '@angular/forms';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatTooltipModule } from '@angular/material/tooltip';
import { IPlayer } from '../../editor.interfaces';
import { EditorDataService } from '../../services/editor.data.service';
import { HostedEditorSession } from '../../../host/hosted-editor-session';
import { CollabAnchorDirective } from '../../../host/collab-anchor.directive';
import { CollabTextFieldComponent } from '../../../host/collab-text-field/collab-text-field.component';

@Component({
  selector: 'player-table',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CollabAnchorDirective,
    CollabTextFieldComponent,
    CdkDropList,
    CdkDrag,
    InlineEditComponent,
    InlineEditModeDirective,
    InlineViewDirective,
    MatIconModule,
    CdkDragHandle,
    MatInputModule,
    MatTooltipModule,
    FormsModule,
    MatFormFieldModule,
  ],
  templateUrl: './player-table.component.html',
  styleUrl: './player-table.component.scss',
})
export class PlayerTableComponent {
  private readonly editorDataService = inject(EditorDataService);
  protected readonly hosted = inject(HostedEditorSession, { optional: true });

  readonly players = input.required<IPlayer[]>();
  readonly editable = input(true);
  readonly playersChangeEvent = output<IPlayer[]>();

  protected get playerRows(): IPlayer[] {
    this.hosted?.docVersion();
    return this.players();
  }

  protected onOfflineNameChange(player: IPlayer, value: string): void {
    if (this.hosted) return;
    player.name = value;
  }

  protected onOfflineCommit(): void {
    if (!this.hosted) this.save();
  }

  save(): void {
    if (this.hosted) return;
    this.editorDataService.saveCurrentEditorData();
  }

  drop(event: CdkDragDrop<IPlayer[]>): void {
    if (this.hosted) return;
    const list = this.players();
    moveItemInArray(list, event.previousIndex, event.currentIndex);
    this.playersChangeEvent.emit(list);
  }
}
