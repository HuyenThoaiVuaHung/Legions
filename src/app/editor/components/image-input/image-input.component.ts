import { ChangeDetectionStrategy, Component, input, output, signal, viewChild } from '@angular/core';
import { MediaDropzoneComponent } from '../../../components/media-dropzone/media-dropzone.component';

@Component({
  selector: 'image-input',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MediaDropzoneComponent],
  templateUrl: './image-input.component.html',
  styleUrl: './image-input.component.scss',
})
export class ImageInputComponent {
  readonly title = input<string | undefined>(undefined);
  readonly description = input<string | undefined>(undefined);
  readonly src = input<string | undefined>(undefined);
  readonly allowVideo = input(false);
  readonly disabled = input(false);
  readonly imageChangeEvent = output<File>();

  readonly error = signal<string | undefined>(undefined);

  private readonly dropzone = viewChild(MediaDropzoneComponent);

  handleImageInput(): void {
    this.dropzone()?.openFilePicker();
  }
}
