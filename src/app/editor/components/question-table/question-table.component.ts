import { ChangeDetectionStrategy, ChangeDetectorRef, Component, inject, input, output } from '@angular/core';
import { IQuestion, QuestionType, IPlayer } from '../../editor.interfaces';
import { CdkDropList, CdkDrag, CdkDragHandle, CdkDragDrop, moveItemInArray } from '@angular/cdk/drag-drop';
import { FormsModule } from '@angular/forms';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { InlineEditComponent, InlineEditModeDirective, InlineViewDirective } from '../../../components/inline-edit/inline-edit.component';
import { MatCardModule } from '@angular/material/card';
import { MatDividerModule } from '@angular/material/divider';
import { MatButtonModule } from '@angular/material/button';
import { MatTooltipModule } from '@angular/material/tooltip';
import { BankPresence } from '../../../core/contracts/bank';
import { DialogService } from '../../services/dialog.service';
import { CollabPresenceService } from '../../../host/collab-presence.service';
import { HostedEditorSession } from '../../../host/hosted-editor-session';
import { collabColor } from '../../../host/collab-colors';
import { CollabAnchorDirective } from '../../../host/collab-anchor.directive';
import { CollabTextFieldComponent } from '../../../host/collab-text-field/collab-text-field.component';
import { EmptyStateComponent } from '../../../components/empty-state/empty-state.component';

@Component({
  selector: 'question-table',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    EmptyStateComponent,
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
    MatSelectModule,
    FormsModule,
    MatFormFieldModule,
    MatCardModule,
    MatDividerModule,
    MatButtonModule,
    MatTooltipModule,
  ],
  templateUrl: './question-table.component.html',
  styleUrl: './question-table.component.scss',
})
export class QuestionTableComponent {
  protected readonly hosted = inject(HostedEditorSession, { optional: true });
  protected readonly presence = inject(CollabPresenceService, { optional: true });
  protected readonly collabColor = collabColor;
  private readonly dialogService = inject(DialogService);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly valueCache = new WeakMap<IQuestion, number>();

  readonly questions = input.required<IQuestion[]>();
  readonly allowDelete = input(true);
  readonly mediaPlacement = input<'inline' | 'under'>('inline');
  readonly allowCreate = input(true);
  readonly context = input<'kd' | 'vcnv' | 'tt' | 'vd' | 'chp' | undefined>(undefined);
  readonly questionsChangeEvent = output<IQuestion[]>();
  readonly onQuestionMediaChange = output<{
    questionIndex: number;
    media: File;
  }>();

  protected readonly finishingPointValues = [20, 30];
  readonly questionType = QuestionType;

  protected get rows(): IQuestion[] {
    this.hosted?.docVersion();
    return this.questions();
  }

  protected trackQuestion(index: number, question: IQuestion): string {
    return question.bankId ? question.bankId : `slot-${index}`;
  }

  protected rowPeers(bankId?: string): BankPresence[] {
    if (!this.presence || !this.presence.showCursors() || !bankId) return [];
    const byAccount = new Map<string, BankPresence>();
    for (const peer of this.presence.peersForAnchor(bankId)) {
      const prev = byAccount.get(peer.accountId);
      if (!prev || peer.lastActiveAt > prev.lastActiveAt) {
        byAccount.set(peer.accountId, peer);
      }
    }
    return [...byAccount.values()];
  }

  protected onOfflineFieldChange(question: IQuestion, field: 'question' | 'answer', value: string): void {
    if (this.hosted) return;
    question[field] = value;
  }

  protected async onFieldCommit(
    question: IQuestion,
    index: number,
    field: 'question' | 'answer',
    value: string,
  ): Promise<void> {
    if (!this.hosted) {
      this.save();
      return;
    }
    if (!question.bankId && value.trim()) {
      await this.hosted.add(this.questions(), { ...question, [field]: value }, undefined, index);
    }
  }

  protected onValueModeChange(question: IQuestion, mode: 'view' | 'edit'): void {
    if (mode === 'edit') {
      this.valueCache.set(question, question.value);
      if (this.presence && question.bankId) this.presence.setFocus(question.bankId, 'value');
    } else {
      this.valueCache.delete(question);
      if (this.presence && question.bankId) {
        this.presence.clearFocus(question.bankId, 'value');
      }
    }
  }

  protected async saveValue(question: IQuestion, index: number): Promise<void> {
    this.valueCache.delete(question);
    if (this.hosted) {
      const val = Number(question.value) || 0;
      if (!question.bankId) {
        await this.hosted.add(this.questions(), { ...question, value: val }, undefined, index);
        return;
      }
      this.hosted.setQuestionField(question, { value: val });
      return;
    }
    this.save();
  }

  protected cancelValue(question: IQuestion): void {
    const cached = this.valueCache.get(question);
    if (cached !== undefined) {
      question.value = cached;
      this.valueCache.delete(question);
    }
  }

  protected async attach(question: IQuestion, index: number, event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || !target.files?.[0]) return;
    let file: File | undefined = target.files[0];
    target.value = '';
    if (file.type.startsWith('image/')) {
      file = await this.dialogService.openCropDialog(file, 'questionFree');
      if (!file) return;
    }
    const ctx = this.context();
    if (this.hosted && ctx) {
      try {
        if (!question.bankId) {
          await this.hosted.add(this.questions(), question, file, index);
        } else {
          await this.hosted.attachQuestion(question, ctx, file);
        }
      } catch (error) {
        this.hosted.report(error);
      }
    } else {
      this.onQuestionMediaChange.emit({ questionIndex: index, media: file });
    }
  }

  protected remove(question: IQuestion, index: number): void {
    if (this.hosted) {
      void this.hosted.remove(question);
      return;
    }
    const list = this.questions();
    list.splice(index, 1);
    this.cdr.markForCheck();
    this.questionsChangeEvent.emit(list);
  }

  save(): void {
    this.questionsChangeEvent.emit(this.questions());
  }

  drop(event: CdkDragDrop<IPlayer[]>): void {
    const list = this.questions();
    if (this.hosted) {
      void this.hosted.move(list, event.previousIndex, event.currentIndex);
      return;
    }
    moveItemInArray(list, event.previousIndex, event.currentIndex);
    this.questionsChangeEvent.emit(list);
  }

  async add(): Promise<void> {
    const data = await this.dialogService.openQuestionDialog(
      {
        question: '',
        answer: '',
        type: QuestionType.TEXT,
        value: 10,
      },
      this.context() === 'vd' ? this.finishingPointValues : undefined,
    );
    if (data) {
      const list = this.questions();
      if (this.hosted) {
        await this.hosted.add(list, data.question, data.media);
        return;
      }
      list.push(data.question);
      this.cdr.markForCheck();
      this.questionsChangeEvent.emit(list);
      this.onQuestionMediaChange.emit({
        questionIndex: list.length - 1,
        media: data.media,
      });
    }
  }
}
