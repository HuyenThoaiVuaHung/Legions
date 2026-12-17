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
  private valueCache?: number;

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

  protected onOfflineFieldChange(question: IQuestion, field: 'question' | 'answer', value: string): void {
    if (this.hosted) return;
    question[field] = value;
  }

  protected onOfflineCommit(): void {
    if (!this.hosted) this.save();
  }

  protected onValueModeChange(question: IQuestion, mode: 'view' | 'edit'): void {
    if (mode === 'edit') {
      this.valueCache = question.value;
      if (this.presence && question.bankId) this.presence.setFocus(question.bankId, 'value');
    } else if (this.presence && question.bankId) {
      this.presence.clearFocus(question.bankId, 'value');
    }
  }

  protected saveValue(question: IQuestion): void {
    this.valueCache = undefined;
    if (this.hosted) {
      this.hosted.setQuestionField(question, { value: Number(question.value) || 0 });
      return;
    }
    this.save();
  }

  protected cancelValue(question: IQuestion): void {
    if (this.valueCache !== undefined) {
      question.value = this.valueCache;
      this.valueCache = undefined;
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
        await this.hosted.attachQuestion(question, ctx, file);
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
