import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatRippleModule } from '@angular/material/core';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/avif'];
const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];

@Component({
  selector: 'image-input',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatRippleModule, MatIconModule, MatButtonModule, MatInputModule],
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

  protected readonly dragging = signal(false);
  readonly error = signal<string | undefined>(undefined);
  private readonly types = computed(() =>
    this.allowVideo() ? [...IMAGE_TYPES, ...VIDEO_TYPES] : IMAGE_TYPES,
  );
  protected readonly acceptedTypes = computed(() => this.types().join(','));

  handleImageInput(): void {
    const el = document.createElement('input');
    el.type = 'file';
    el.accept = this.acceptedTypes();
    el.onchange = () => this.select(el.files);
    el.click();
  }

  protected dragOver(event: DragEvent): void {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = this.disabled() ? 'none' : 'copy';
    if (!this.disabled() && event.dataTransfer?.types.includes('Files')) this.dragging.set(true);
  }

  protected dragLeave(event: DragEvent): void {
    if (
      event.currentTarget instanceof Node &&
      event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    ) {
      return;
    }
    this.dragging.set(false);
  }

  protected drop(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(false);
    this.select(event.dataTransfer?.files);
  }

  private select(files?: FileList | null): void {
    if (this.disabled() || !files?.length) return;
    if (files.length > 1) {
      this.error.set('Mỗi lần chỉ chọn một tệp.');
      return;
    }
    const file = files[0];
    if (!this.types().includes(file.type)) {
      this.error.set(
        this.allowVideo()
          ? 'Chọn ảnh (PNG, JPG, WebP, GIF, AVIF) hoặc video (MP4, WebM, MOV).'
          : 'Chọn ảnh PNG, JPG, WebP, GIF hoặc AVIF.',
      );
      return;
    }
    this.error.set(undefined);
    this.imageChangeEvent.emit(file);
  }
}
