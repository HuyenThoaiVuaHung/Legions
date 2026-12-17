import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { MatButton } from '@angular/material/button';
import { MatCard } from '@angular/material/card';
import { MatRipple } from '@angular/material/core';
import { MatIcon } from '@angular/material/icon';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import { MatTooltip } from '@angular/material/tooltip';

const IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
] as const;
const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'] as const;

@Component({
  selector: 'app-media-dropzone',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatButton, MatCard, MatIcon, MatProgressSpinner, MatRipple, MatTooltip],
  templateUrl: './media-dropzone.component.html',
  styleUrl: './media-dropzone.component.scss',
})
export class MediaDropzoneComponent {
  readonly src = input<string | undefined>(undefined);
  readonly hasPreview = input(false);
  readonly accept = input<string | undefined>(undefined);
  readonly allowVideo = input(false);
  readonly disabled = input(false);
  readonly loading = input(false);
  readonly label = input('Thêm ảnh');
  readonly replaceLabel = input('Tải ảnh mới');
  readonly icon = input<string | undefined>(undefined);
  readonly tooltip = input('');
  readonly aspectVideo = input(false);
  readonly compact = input(false);

  readonly fileSelected = output<File>();
  readonly errorChange = output<string | undefined>();

  readonly error = signal<string | undefined>(undefined);
  protected readonly dragging = signal(false);

  private readonly fileInput = viewChild<ElementRef<HTMLInputElement>>('fileInput');

  protected readonly isDisabled = computed(() => this.disabled() || this.loading());
  protected readonly showPreview = computed(() => this.hasPreview() || Boolean(this.src()));
  protected readonly resolvedIcon = computed(
    () => this.icon() ?? (this.allowVideo() ? 'perm_media' : 'add_photo_alternate'),
  );
  private readonly defaultTypes = computed<readonly string[]>(() =>
    this.allowVideo() ? [...IMAGE_TYPES, ...VIDEO_TYPES] : IMAGE_TYPES,
  );
  protected readonly acceptedTypes = computed(
    () => this.accept() ?? this.defaultTypes().join(','),
  );

  openFilePicker(): void {
    if (this.isDisabled()) return;
    this.fileInput()?.nativeElement.click();
  }

  protected onFileInput(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    this.select(inputEl.files);
    inputEl.value = '';
  }

  protected onDragOver(event: DragEvent): void {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = this.isDisabled() ? 'none' : 'copy';
    }
    if (!this.isDisabled() && event.dataTransfer?.types.includes('Files')) {
      this.dragging.set(true);
    }
  }

  protected onDragLeave(event: DragEvent): void {
    if (
      event.currentTarget instanceof Node &&
      event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    ) {
      return;
    }
    this.dragging.set(false);
  }

  protected onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(false);
    this.select(event.dataTransfer?.files);
  }

  private select(files?: FileList | null): void {
    if (this.isDisabled() || !files?.length) return;
    if (files.length > 1) {
      this.setError('Mỗi lần chỉ chọn một tệp.');
      return;
    }
    const file = files[0];
    if (!this.isAcceptedFile(file)) {
      this.setError(this.invalidTypeMessage());
      return;
    }
    this.setError(undefined);
    this.fileSelected.emit(file);
  }

  private isAcceptedFile(file: File): boolean {
    const customAccept = this.accept()?.trim();
    if (!customAccept) {
      return this.defaultTypes().includes(file.type);
    }
    const tokens = customAccept
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (!tokens.length) return true;

    const mime = file.type.toLowerCase();
    const name = file.name.toLowerCase();
    return tokens.some((token) => {
      if (token === '*/*') return true;
      if (token.endsWith('/*')) return mime.startsWith(token.slice(0, -1));
      if (token.startsWith('.')) return name.endsWith(token);
      return mime === token;
    });
  }

  private invalidTypeMessage(): string {
    const customAccept = this.accept()?.trim();
    if (customAccept && !customAccept.startsWith('image/')) {
      return 'Định dạng tệp không được hỗ trợ.';
    }
    return this.allowVideo()
      ? 'Chọn ảnh (PNG, JPG, WebP, GIF, AVIF) hoặc video (MP4, WebM, MOV).'
      : 'Chọn ảnh PNG, JPG, WebP, GIF hoặc AVIF.';
  }

  private setError(message: string | undefined): void {
    this.error.set(message);
    this.errorChange.emit(message);
  }
}
