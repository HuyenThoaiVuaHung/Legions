import { ChangeDetectionStrategy, ChangeDetectorRef, Component, inject } from '@angular/core';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCardModule } from '@angular/material/card';
import { MatExpansionModule } from '@angular/material/expansion';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { ImageInputComponent } from '../components/image-input/image-input.component';
import { EditorDataService } from '../services/editor.data.service';
import { PlayerTableComponent } from '../components/player-table/player-table.component';
import { MatDividerModule } from '@angular/material/divider';
import { CommonModule } from '@angular/common';
import { MenuItemComponent } from '../../components/menu-item/menu-item.component';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { IMiscMedia, MatchVersion, Pallette } from '../editor.interfaces';
import { EditorMediaService } from '../services/editor.media.service';
import { DialogService, ImageCropPreset } from '../services/dialog.service';
import { CollabAnchorDirective } from '../../host/collab-anchor.directive';
import { CollabTextFieldComponent } from '../../host/collab-text-field/collab-text-field.component';

@Component({
  selector: 'app-general',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    CollabAnchorDirective,
    CollabTextFieldComponent,
    MatCardModule,
    MatExpansionModule,
    MatButtonModule,
    MatFormFieldModule,
    ReactiveFormsModule,
    MatSelectModule,
    MatInputModule,
    MatSlideToggleModule,
    ImageInputComponent,
    PlayerTableComponent,
    MatDividerModule,
    CommonModule,
    MenuItemComponent,
    MatIconModule,
    MatProgressSpinnerModule,
    FormsModule,
  ],
  templateUrl: './general.component.html',
  styleUrl: './general.component.scss',
})
export class EditorGeneralComponent {
  private readonly cropPresets: Record<string, ImageCropPreset> = {
    logo: 'logo',
    'logo-long': 'wordmark',
    placeholder: 'placeholder',
    background: 'background',
    players: 'contestant',
  };

  private readonly cdr = inject(ChangeDetectorRef);
  public matchVersionSnapshot: MatchVersion;
  public readonly palettes = Pallette;

  constructor(
    public editorDataService: EditorDataService,
    public mediaService: EditorMediaService,
    private dialogService: DialogService,
  ) {
    this.matchVersionSnapshot = this.editorDataService.editorData?.matchData.matchVersion ?? 26;
  }

  protected get editorData() {
    this.editorDataService.hosted?.docVersion();
    return this.editorDataService.editorData;
  }

  protected onOfflineMatchNameChange(value: string): void {
    if (this.editorDataService.hosted || !this.editorDataService.editorData) return;
    this.editorDataService.editorData.matchData.matchName = value;
  }

  protected onOfflineCommit(): void {
    if (!this.editorDataService.hosted) void this.save();
  }

  public async onMatchVersionChange(next: MatchVersion): Promise<void> {
    const hosted = this.editorDataService.hosted;
    if (hosted) {
      if (!hosted.canEdit()) {
        if (this.editorDataService.editorData) {
          this.editorDataService.editorData.matchData.matchVersion = this.matchVersionSnapshot;
          this.cdr.markForCheck();
        }
        return;
      }
      const structuralKdChange = (this.matchVersionSnapshot === 23) !== (next === 23);
      if (structuralKdChange) {
        const ok = await this.dialogService.openConfirmationDialog(
          'Bạn có chắc không?',
          'Điều này sẽ xoá toàn bộ dữ liệu của phần thi khởi động hiện tại.',
        );
        if (!ok) {
          if (this.editorDataService.editorData) {
            this.editorDataService.editorData.matchData.matchVersion = this.matchVersionSnapshot;
            this.cdr.markForCheck();
          }
          return;
        }
      }
      this.matchVersionSnapshot = next;
      hosted.setMatchVersion(next);
      return;
    }
    await this.editorDataService.handleMatchVersionChange(this.matchVersionSnapshot);
    if (this.editorDataService.editorData) {
      this.matchVersionSnapshot = this.editorDataService.editorData.matchData.matchVersion;
    }
    this.cdr.markForCheck();
  }

  public onPaletteChange(pallette: Pallette): void {
    const hosted = this.editorDataService.hosted;
    if (hosted) {
      hosted.setPalette(pallette);
      return;
    }
    void this.save();
  }

  public onDarkModeChange(darkMode: boolean): void {
    const hosted = this.editorDataService.hosted;
    if (hosted) {
      hosted.setDarkMode(darkMode);
      return;
    }
    void this.save();
  }

  protected playerImageSrc(index: number): string {
    const misc = this.editorData?.uiConfig.miscImageSrc;
    const fromArray = misc?.players?.[index];
    if (fromArray) return fromArray;
    const fromSlot = misc?.[`player-${index}`];
    if (typeof fromSlot === 'string' && fromSlot) return fromSlot;
    return '../../assets/misc/logo.png';
  }

  async save(): Promise<void> {
    this.editorDataService.saveCurrentEditorData();
  }

  public async handleImageChange(file: File, type: keyof IMiscMedia, index?: number): Promise<void> {
    if (!this.editorDataService.editorData) return;
    const hosted = this.editorDataService.hosted;
    if (hosted && !hosted.canEdit()) return;
    const preset = this.cropPresets[String(type)];
    const cropped = preset ? await this.dialogService.openCropDialog(file, preset) : file;
    if (!cropped || !this.editorDataService.editorData) return;
    if (hosted) {
      try {
        const fn = await hosted.upload('misc', cropped);
        if (type === 'players') {
          hosted.setPlayerImage(index ?? 0, fn);
        } else {
          hosted.setMiscImage(String(type), fn);
        }
      } catch (error) {
        hosted.report(error);
      }
      return;
    }
    if (type !== 'players') {
      this.editorDataService.editorData.uiConfig.miscImageSrcNames[type] = await this.mediaService.setMedia(
        this.editorDataService.editorData.uid,
        cropped,
        'misc',
      );
    } else {
      if (!this.editorDataService.editorData.uiConfig.miscImageSrcNames.players) {
        this.editorDataService.editorData.uiConfig.miscImageSrcNames.players = new Array(
          this.editorDataService.editorData.matchData.players.length,
        ).fill('');
      }
      const fn = await this.mediaService.setMedia(this.editorDataService.editorData.uid, cropped, 'misc');
      this.editorDataService.editorData.uiConfig.miscImageSrcNames.players[index!] = fn;
    }
    this.editorDataService.editorData = await this.editorDataService.resolveMediaSrcs(this.editorDataService.editorData);
    this.editorDataService.saveCurrentEditorData();
  }
}
