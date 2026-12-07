import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MAT_DIALOG_DATA, MatDialogActions, MatDialogClose, MatDialogContent, MatDialogTitle } from '@angular/material/dialog';
import { IQuestion, QuestionType } from '../../editor.interfaces';
import { MatFormFieldModule } from '@angular/material/form-field';
import { FormBuilder, FormsModule, ReactiveFormsModule, Validators } from '@angular/forms';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatCardModule } from '@angular/material/card';
import { MatIconModule } from '@angular/material/icon';
import { DialogService } from '../../services/dialog.service';

@Component({
  selector: 'app-question-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    MatButtonModule,
    MatDialogActions,
    MatDialogClose,
    MatDialogTitle,
    MatDialogContent,
    MatFormFieldModule,
    FormsModule,
    MatInputModule,
    ReactiveFormsModule,
    MatSelectModule,
    MatCardModule,
    MatIconModule,
  ],
  templateUrl: './question-dialog.component.html',
  styleUrl: './question-dialog.component.scss',
})
export class QuestionDialog {
  private readonly destroyRef = inject(DestroyRef);
  private readonly dialogService = inject(DialogService);
  private readonly fb = inject(FormBuilder);
  readonly data = inject<{ question: IQuestion; valueList?: number[] }>(MAT_DIALOG_DATA);

  readonly media = signal<File | undefined>(undefined);
  readonly mediaBlobUrl = signal<string | undefined>(undefined);
  readonly error = signal<string | undefined>(undefined);
  readonly questionForm = this.fb.group({
    question: [this.data.question.question, Validators.required],
    answer: [this.data.question.answer, Validators.required],
    type: [this.data.question.type, Validators.required],
    value: [this.data.valueList ? this.data.valueList[0] : this.data.question.value],
  });
  readonly questionType = QuestionType;

  constructor() {
    this.destroyRef.onDestroy(() => {
      const url = this.mediaBlobUrl();
      if (url) URL.revokeObjectURL(url);
    });
  }

  uploadMedia(): void {
    const el = document.createElement('input');
    el.type = 'file';
    el.accept = 'image/*, video/*, audio/*';
    el.onchange = async () => {
      let file: File | undefined = el.files?.[0];
      el.value = '';
      if (!file) {
        this.error.set('No file selected.');
        return;
      }
      if (file.type.startsWith('image/')) {
        file = await this.dialogService.openCropDialog(file, 'questionFree');
        if (!file) return;
      }
      const prev = this.mediaBlobUrl();
      if (prev) URL.revokeObjectURL(prev);
      this.error.set(undefined);
      this.media.set(file);
      this.mediaBlobUrl.set(URL.createObjectURL(file));
    };
    el.click();
  }
}