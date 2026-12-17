import { CdkDrag, CdkDragHandle } from '@angular/cdk/drag-drop';
import { Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  signal,
  TemplateRef,
  viewChild,
  ViewContainerRef,
} from '@angular/core';
import { MatButton, MatIconButton } from '@angular/material/button';
import { MatCard } from '@angular/material/card';
import { MatDialog } from '@angular/material/dialog';
import { MatIcon } from '@angular/material/icon';
import { MatMenu, MatMenuItem, MatMenuTrigger } from '@angular/material/menu';
import { MatProgressBar } from '@angular/material/progress-bar';
import { MatSlider, MatSliderThumb } from '@angular/material/slider';
import { MatTooltip } from '@angular/material/tooltip';
import { MatSnackBar } from '@angular/material/snack-bar';
import { firstValueFrom } from 'rxjs';
import { NameDialogComponent, NameDialogData } from '../../components/name-dialog/name-dialog.component';
import { ConfirmationDialogComponent } from '../../components/operator-dialog/confirmation-dialog.component';
import { SoundboardClip, SoundboardControlCommand } from '../../core/contracts/game';
import { ApiService } from '../../core/services/api.service';
import { NetworkService } from '../../core/services/network.service';
import { SessionService } from '../../core/services/session.service';

@Component({
  selector: 'app-soundboard-dock',
  templateUrl: './soundboard-dock.component.html',
  styleUrl: './soundboard-dock.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CdkDrag,
    CdkDragHandle,
    MatButton,
    MatCard,
    MatIcon,
    MatIconButton,
    MatMenu,
    MatMenuItem,
    MatMenuTrigger,
    MatProgressBar,
    MatSlider,
    MatSliderThumb,
    MatTooltip,
  ],
})
export class SoundboardDockComponent {
  private readonly api = inject(ApiService);
  private readonly network = inject(NetworkService);
  private readonly session = inject(SessionService);
  private readonly overlay = inject(Overlay);
  private readonly vcr = inject(ViewContainerRef);
  private readonly dialog = inject(MatDialog);
  private readonly snackBar = inject(MatSnackBar);

  readonly isOpen = signal(false);

  protected readonly collapsed = signal(false);
  protected readonly loading = signal(false);
  protected readonly uploading = signal(false);
  protected readonly draggingFiles = signal(false);
  protected readonly clips = signal<SoundboardClip[]>([]);

  private readonly panelTpl = viewChild<TemplateRef<unknown>>('panelTpl');
  private overlayRef: OverlayRef | null = null;
  private loadedRoomKey: string | null = null;

  protected readonly playback = computed(() => {
    const state = this.session.soundboardState()?.state;
    return state ?? {
      clipId: null,
      url: null,
      playing: false,
      loop: false,
      volume: 1,
      muted: false,
      startedAt: null,
    };
  });

  protected readonly activeClipName = computed(() => {
    const id = this.playback().clipId;
    if (!id) return null;
    return this.clips().find((c) => c.id === id)?.name ?? 'Đang phát âm thanh';
  });

  protected readonly volumePercent = computed(() => Math.round(this.playback().volume * 100));

  constructor() {
    const destroyRef = inject(DestroyRef);
    const offClips = this.network.on<[SoundboardClip[]]>('soundboard-clips', (clips) => {
      this.clips.set(clips);
    });
    destroyRef.onDestroy(() => {
      offClips();
      this.detachOverlay();
    });
  }

  toggle(): void {
    if (this.isOpen()) {
      this.close();
    } else {
      this.open();
    }
  }

  open(): void {
    const tpl = this.panelTpl();
    if (!tpl) return;
    this.isOpen.set(true);
    this.collapsed.set(false);
    this.attachOverlay(tpl);
    void this.ensureLoaded();
  }

  close(): void {
    this.isOpen.set(false);
    this.detachOverlay();
  }

  protected toggleCollapsed(): void {
    this.collapsed.update((v) => !v);
  }

  protected triggerPad(clip: SoundboardClip): void {
    const state = this.playback();
    if (state.playing && state.clipId === clip.id) {
      this.send({ action: 'stop' });
      return;
    }
    this.send({ action: 'play', clipId: clip.id, loop: state.loop });
  }

  protected stop(): void {
    this.send({ action: 'stop' });
  }

  protected toggleLoop(): void {
    this.send({ action: 'loop', value: !this.playback().loop });
  }

  protected toggleMute(): void {
    this.send({ action: 'mute', value: !this.playback().muted });
  }

  protected onVolumeInput(percent: number): void {
    if (!Number.isFinite(percent)) return;
    this.send({ action: 'volume', value: Math.min(1, Math.max(0, percent / 100)) });
  }

  protected onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = input.files ? Array.from(input.files) : [];
    input.value = '';
    if (files.length > 0) void this.uploadFiles(files);
  }

  protected onDragOver(event: DragEvent): void {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    this.draggingFiles.set(true);
  }

  protected onDragLeave(event: DragEvent): void {
    const current = event.currentTarget as HTMLElement | null;
    const related = event.relatedTarget as Node | null;
    if (current && related && current.contains(related)) return;
    this.draggingFiles.set(false);
  }

  protected onDrop(event: DragEvent): void {
    event.preventDefault();
    this.draggingFiles.set(false);
    const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
    if (files.length > 0) void this.uploadFiles(files);
  }

  protected async renameClip(clip: SoundboardClip): Promise<void> {
    const name = await firstValueFrom(
      this.dialog
        .open<NameDialogComponent, NameDialogData, string>(NameDialogComponent, {
          width: '24rem',
          data: { title: 'Đổi tên âm thanh', label: 'Tên hiển thị', value: clip.name },
        })
        .afterClosed(),
    );
    if (!name || name === clip.name) return;
    try {
      const updated = await this.api.renameSoundboardClip(clip.id, name);
      this.clips.update((list) => list.map((item) => (item.id === clip.id ? updated : item)));
    } catch (error) {
      this.showError(error, 'Không thể đổi tên âm thanh.');
    }
  }

  protected async deleteClip(clip: SoundboardClip): Promise<void> {
    const ok = await firstValueFrom(
      this.dialog
        .open(ConfirmationDialogComponent, {
          data: {
            title: 'Xóa âm thanh',
            message: `Xóa "${clip.name}" khỏi bảng âm thanh của phòng?`,
            confirmLabel: 'Xóa',
          },
        })
        .afterClosed(),
    );
    if (!ok) return;
    try {
      await this.api.deleteSoundboardClip(clip.id);
      this.clips.update((list) => list.filter((item) => item.id !== clip.id));
    } catch (error) {
      this.showError(error, 'Không thể xóa âm thanh.');
    }
  }

  private async ensureLoaded(): Promise<void> {
    const key = `${this.session.roomId() ?? 'default'}:${this.session.token ?? ''}`;
    if (this.loadedRoomKey === key) return;
    this.loading.set(true);
    try {
      this.clips.set(await this.api.getSoundboardClips());
      this.loadedRoomKey = key;
    } catch (error) {
      this.showError(error, 'Không tải được bảng âm thanh.');
    } finally {
      this.loading.set(false);
    }
  }

  private async uploadFiles(files: File[]): Promise<void> {
    this.uploading.set(true);
    let uploaded = 0;
    try {
      for (const file of files) {
        try {
          const clip = await this.api.uploadSoundboardClip(file);
          this.clips.update((list) => [...list.filter((c) => c.id !== clip.id), clip]);
          uploaded++;
        } catch (error) {
          this.showError(error, `Không thể tải lên "${file.name}".`);
        }
      }
      if (uploaded > 0) {
        this.snackBar.open(
          uploaded === 1 ? 'Đã thêm 1 âm thanh.' : `Đã thêm ${uploaded} âm thanh.`,
          'Đóng',
          { duration: 2500 },
        );
      }
    } finally {
      this.uploading.set(false);
    }
  }

  private send(cmd: SoundboardControlCommand): void {
    this.network.emit('soundboard-control', cmd);
  }

  private attachOverlay(tpl: TemplateRef<unknown>): void {
    if (this.overlayRef?.hasAttached()) return;
    this.overlayRef = this.overlay.create({
      hasBackdrop: false,
      scrollStrategy: this.overlay.scrollStrategies.noop(),
      positionStrategy: this.overlay.position().global().right('20px').bottom('20px'),
    });
    this.overlayRef.attach(new TemplatePortal(tpl, this.vcr));
  }

  private detachOverlay(): void {
    if (!this.overlayRef) return;
    this.overlayRef.dispose();
    this.overlayRef = null;
  }

  private showError(error: unknown, fallback: string): void {
    const message =
      error instanceof HttpErrorResponse && typeof error.error?.error === 'string'
        ? error.error.error
        : fallback;
    this.snackBar.open(message, 'Đóng', { duration: 4000 });
  }
}
