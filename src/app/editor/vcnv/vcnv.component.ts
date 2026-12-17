import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { EditorDataService } from '../services/editor.data.service';
import { QuestionTableComponent } from '../components/question-table/question-table.component';
import { ImageInputComponent } from '../components/image-input/image-input.component';
import { EditorMediaService } from '../services/editor.media.service';
import { DialogService } from '../services/dialog.service';
import { CnvViewerComponent } from '../components/cnv-viewer/cnv-viewer.component';
import { MatButtonModule } from '@angular/material/button';
import { EmptyStateComponent } from '../../components/empty-state/empty-state.component';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { splitVcnvImage } from '../../core/vcnv-image.util';
import { CollabAnchorDirective } from '../../host/collab-anchor.directive';
import { CollabTextFieldComponent } from '../../host/collab-text-field/collab-text-field.component';

@Component({
  selector: 'app-vcnv',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    EmptyStateComponent,
    CollabAnchorDirective,
    CollabTextFieldComponent,
    QuestionTableComponent,
    ImageInputComponent,
    CnvViewerComponent,
    MatButtonModule,
    MatIconModule,
    MatProgressSpinnerModule,
  ],
  templateUrl: './vcnv.component.html',
  styleUrl: './vcnv.component.scss',
})
export class EditorVcnvComponent {
  constructor(
    public editorDataService: EditorDataService,
    public editorMediaService: EditorMediaService,
    private dialogService: DialogService,
  ) {}

  public readonly imageProccessing = signal(false);

  protected get editorData() {
    this.editorDataService.hosted?.docVersion();
    return this.editorDataService.editorData;
  }

  protected onOfflineObstacleChange(value: string): void {
    if (this.editorDataService.hosted || !this.editorDataService.editorData) return;
    this.editorDataService.editorData.questionBank.vcnv.cnv = value;
  }

  protected onOfflineCommit(): void {
    if (!this.editorDataService.hosted) this.save();
  }

  save(): void {
    this.editorDataService.saveCurrentEditorData();
  }

  async handleQuestionMediaChange(event: { questionIndex: number; media: File }): Promise<void> {
    if (this.editorDataService.editorData) {
      const updated = await this.editorMediaService.handleQuestionMedia(
        this.editorDataService.editorData.questionBank.vcnv.questions[event.questionIndex],
        event.media,
        'vcnv',
        this.editorDataService.editorData.uid,
      );
      const next = [...this.editorDataService.editorData.questionBank.vcnv.questions];
      next[event.questionIndex] = updated;
      this.editorDataService.editorData.questionBank.vcnv.questions = next;
    }
    this.save();
  }

  handleCnvImage(selectedFile?: File): void {
    const process = async (file?: File) => {
      if (file && this.editorDataService.editorData) {
        const cropped = await this.dialogService.openCropDialog(file, 'vcnv');
        if (!cropped) return;
        const hosted = this.editorDataService.hosted;
        if (hosted && !hosted.canEdit()) return;
        this.imageProccessing.set(true);
        try {
          if (hosted) {
            const pieces = await splitVcnvImage(cropped);
            const names: string[] = [];
            for (const piece of pieces) {
              const pieceFile = new File([piece], `${crypto.randomUUID()}.png`, { type: 'image/png' });
              names.push(await hosted.upload('vcnv', pieceFile));
            }
            hosted.setObstacleImages(names);
          } else {
            this.editorDataService.editorData.questionBank.vcnv.cnvMediaSrcNames =
              await this.editorMediaService.handleCnvMedia(
                cropped,
                this.editorDataService.editorData.uid,
              );
            this.editorDataService.editorData =
              await this.editorDataService.resolveMediaSrcs(
                this.editorDataService.editorData,
              );
            this.save();
          }
        } catch (error) {
          hosted?.report(error);
        } finally {
          this.imageProccessing.set(false);
        }
      }
    };
    if (selectedFile) { void process(selectedFile); return; }
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.onchange = () => { void process(fileInput.files?.[0]); };
    fileInput.click();
  }
}
