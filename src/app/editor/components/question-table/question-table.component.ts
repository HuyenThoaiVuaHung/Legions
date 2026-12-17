import { ChangeDetectionStrategy, ChangeDetectorRef, Component, effect, inject, input, output } from '@angular/core';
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
import { HostedEditorSession } from '../../../host/hosted-editor-session';
import { EmptyStateComponent } from '../../../components/empty-state/empty-state.component';

@Component({
  selector: 'question-table',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    EmptyStateComponent,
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
  private readonly dialogService = inject(DialogService);
  private readonly cdr = inject(ChangeDetectorRef);

  constructor() {
    if (this.hosted) {
      effect(() => {
        this.hosted!.set();
        const data = this.hosted!.data;
        if (data) void this.hosted!.resolveMedia(data).then(() => this.cdr.markForCheck());
      });
    }
  }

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

  protected editable(question: IQuestion): boolean {
    return !this.hosted || (this.hosted.canEdit() && !!question.bankId && this.hosted.active() === question.bankId);
  }

  protected async openField(question: IQuestion, field: InlineEditComponent): Promise<void> {
    if (!this.hosted) return;
    if (await this.hosted.beginQuestion(question, this.questions())) {
      field.displayEditMode();
      this.cdr.markForCheck();
    }
  }

  protected onTextareaEnter(event: Event, field: InlineEditComponent): void {
    if ((event as KeyboardEvent).shiftKey) return;
    event.preventDefault();
    field.saveEdit();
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
        if (!await this.hosted.beginQuestion(question, this.questions())) return;
        await this.hosted.attachQuestion(ctx, file);
        if (this.hosted.data) {
          await this.hosted.resolveMedia(this.hosted.data);
          this.cdr.markForCheck();
        }
      } catch (error) {
        this.hosted.report(error);
      }
    } else {
      this.onQuestionMediaChange.emit({ questionIndex: index, media: file });
    }
  }

  save(): void {
    if (this.hosted) {
      void this.hosted.commit();
      return;
    }
    this.questionsChangeEvent.emit(this.questions());
  }

  cancel(): void {
    if (this.hosted) void this.hosted.finish();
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
