import { ChangeDetectionStrategy, Component, afterNextRender, effect, inject, signal } from '@angular/core';
import { EditorDataService } from '../services/editor.data.service';
import { MatButtonModule } from '@angular/material/button';
import { EmptyStateComponent } from '../../components/empty-state/empty-state.component';
import { ImageInputComponent } from '../components/image-input/image-input.component';
import { IQuestion, QuestionType } from '../editor.interfaces';
import { MatIconModule } from '@angular/material/icon';
import { EditorMediaService } from '../services/editor.media.service';
import { DialogService } from '../services/dialog.service';
import { CollabPresenceService } from '../../host/collab-presence.service';
import { collabColor } from '../../host/collab-colors';
import { CollabAnchorDirective } from '../../host/collab-anchor.directive';
import { CollabTextFieldComponent } from '../../host/collab-text-field/collab-text-field.component';

const handledJumpNonce = new WeakMap<CollabPresenceService, number>();

@Component({
  selector: 'app-tt',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    EmptyStateComponent,
    ImageInputComponent,
    CollabAnchorDirective,
    CollabTextFieldComponent,
    MatButtonModule,
    MatIconModule,
  ],
  templateUrl: './tt.component.html',
  styleUrl: './tt.component.scss',
})
export class EditorTtComponent {
  protected readonly presence = inject(CollabPresenceService, { optional: true });
  protected readonly collabColor = collabColor;

  private readonly allowedImageTypes = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'image/gif',
    'image/avif',
  ]);
  private readonly allowedVideoTypes = new Set([
    'video/mp4',
    'video/webm',
    'video/quicktime',
  ]);

  protected get editorData() {
    this.editorDataService.hosted?.docVersion();
    return this.editorDataService.editorData;
  }

  get questions(): IQuestion[] {
    this.editorDataService.hosted?.docVersion();
    return this.editorDataService.editorData?.questionBank.tt.questions ?? [];
  }

  get activeIndex(): number {
    const len = this.questions.length;
    if (len === 0) return -1;
    return Math.max(0, Math.min(this.selectedQuestionIndex(), len - 1));
  }

  public readonly maxQuestions = 6;
  public readonly selectedQuestionIndex = signal(0);
  public viewAnswer = false;
  public readonly mediaError = signal('');
  public readonly questionType = QuestionType;

  constructor(
    public editorDataService: EditorDataService,
    public editorMediaService: EditorMediaService,
    private dialogService: DialogService,
  ) {
    const presence = this.presence;
    if (presence) {
      afterNextRender(() => this.syncSubTab());
      effect(() => {
        const jump = presence.jumpRequest();
        if (!jump || jump.route !== 'tt' || handledJumpNonce.get(presence) === jump.nonce) return;
        handledJumpNonce.set(presence, jump.nonce);
        if (jump.subTab?.startsWith('q-')) {
          const parsed = Number.parseInt(jump.subTab.slice(2), 10);
          if (Number.isInteger(parsed) && parsed >= 0 && parsed < this.questions.length) {
            this.selectedQuestionIndex.set(parsed);
            this.mediaError.set('');
            this.syncSubTab();
          }
        } else if (jump.anchorId) {
          const matchIdx = this.questions.findIndex((q) => q.bankId === jump.anchorId);
          if (matchIdx >= 0) {
            this.selectedQuestionIndex.set(matchIdx);
            this.mediaError.set('');
            this.syncSubTab();
          }
        }
      });
    }
  }

  public selectQuestion(index: number): void {
    this.selectedQuestionIndex.set(index);
    this.mediaError.set('');
    this.syncSubTab();
  }

  private syncSubTab(): void {
    const idx = this.activeIndex;
    this.presence?.setSubTab(idx >= 0 ? `q-${idx}` : undefined);
  }

  protected onOfflineFieldChange(question: IQuestion, field: 'question' | 'answer', value: string): void {
    if (this.editorDataService.hosted) return;
    question[field] = value;
  }

  protected async onFieldCommit(
    question: IQuestion,
    index: number,
    field: 'question' | 'answer',
    value: string,
  ): Promise<void> {
    const hosted = this.editorDataService.hosted;
    if (!hosted) {
      this.editorDataService.saveCurrentEditorData();
      return;
    }
    if (!question.bankId && value.trim()) {
      await hosted.add(this.questions, { ...question, [field]: value }, undefined, index);
    }
  }

  public async addQuestion(): Promise<void> {
    const data = this.editorDataService.editorData;
    if (!data || data.questionBank.tt.questions.length >= this.maxQuestions) return;
    const blank: IQuestion = { question: '', answer: '', type: QuestionType.IMAGE, value: 40 };
    const hosted = this.editorDataService.hosted;
    if (hosted) {
      await hosted.add(data.questionBank.tt.questions, blank, undefined, data.questionBank.tt.questions.length);
      this.selectedQuestionIndex.set(Math.max(0, this.questions.length - 1));
      this.syncSubTab();
      return;
    }
    data.questionBank.tt.questions.push(blank);
    this.selectedQuestionIndex.set(data.questionBank.tt.questions.length - 1);
    this.editorDataService.saveCurrentEditorData();
  }

  public async removeQuestion(): Promise<void> {
    const data = this.editorDataService.editorData;
    const idx = this.activeIndex;
    if (!data || idx < 0) return;
    const current = data.questionBank.tt.questions[idx];
    const hosted = this.editorDataService.hosted;
    if (hosted) {
      await hosted.remove(current);
      this.selectedQuestionIndex.set(Math.max(0, Math.min(idx, this.questions.length - 1)));
      this.syncSubTab();
      return;
    }
    data.questionBank.tt.questions.splice(idx, 1);
    this.selectedQuestionIndex.set(Math.max(0, Math.min(idx, data.questionBank.tt.questions.length - 1)));
    this.editorDataService.saveCurrentEditorData();
  }

  public uploadNewMedia(isSecondary = false, selectedFile?: File): void {
    const index = this.activeIndex;
    if (index < 0) return;
    const process = async (file?: File | null) => {
      if (!file) return;
      const valid = isSecondary
        ? this.allowedImageTypes.has(file.type)
        : this.allowedImageTypes.has(file.type) || this.allowedVideoTypes.has(file.type);
      if (!valid) {
        this.mediaError.set(
          isSecondary
            ? 'Chọn ảnh PNG, JPG, WebP, GIF hoặc AVIF.'
            : 'Chọn ảnh (PNG, JPG, WebP, GIF, AVIF) hoặc video (MP4, WebM, MOV).',
        );
        return;
      }
      this.mediaError.set('');
      if (this.allowedImageTypes.has(file.type)) {
        file = await this.dialogService.openCropDialog(file, 'tt');
        if (!file) return;
      }
      const hosted = this.editorDataService.hosted;
      if (hosted) {
        const rows = this.editorDataService.editorData?.questionBank.tt.questions;
        if (rows?.[index]) {
          try {
            if (!rows[index].bankId) {
              const qId = await hosted.add(rows, rows[index], isSecondary ? undefined : file, index);
              if (isSecondary && qId) {
                const created = rows.find((q) => q.bankId === qId);
                if (created) await hosted.attachQuestion(created, 'tt', file, true);
              }
            } else {
              await hosted.attachQuestion(rows[index], 'tt', file, isSecondary);
            }
          } catch (error) {
            hosted.report(error);
          }
        }
        return;
      }
      if (this.editorDataService.editorData)
        this.editorDataService
          .editorData.questionBank
          .tt.questions[index]
          = await this.editorMediaService.handleQuestionMedia(
            this.editorDataService.editorData.questionBank.tt.questions[index],
            file,
            'tt',
            this.editorDataService.editorData.uid,
            isSecondary,
          );
      this.editorDataService.saveCurrentEditorData();
      this.editorDataService.editorData = await this.editorDataService.resolveMediaSrcs(this.editorDataService.editorData!);
    };
    if (selectedFile) { void process(selectedFile); return; }
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = isSecondary
      ? 'image/png,image/jpeg,image/webp,image/gif,image/avif'
      : 'image/png,image/jpeg,image/webp,image/gif,image/avif,video/mp4,video/webm,video/quicktime';
    fileInput.onchange = () => { void process(fileInput.files?.item(0)); };
    fileInput.click();
  }
}
