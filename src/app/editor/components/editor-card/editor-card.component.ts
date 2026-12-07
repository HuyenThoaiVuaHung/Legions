import { ChangeDetectionStrategy, Component, OnInit, inject, input, signal } from '@angular/core';
import { EditorDataService } from '../../services/editor.data.service';
import { IEditorData } from '../../editor.interfaces';
import { MatCardModule } from '@angular/material/card';
import { MatButtonModule } from '@angular/material/button';
import { PlayerTableComponent } from '../player-table/player-table.component';
import { MatIconModule } from '@angular/material/icon';
import { MatRippleModule } from '@angular/material/core';
import { Router } from '@angular/router';
import { FileHandlerService } from '../../services/file.handler.service';

@Component({
  selector: 'editor-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    MatCardModule,
    MatButtonModule,
    PlayerTableComponent,
    MatIconModule,
    MatRippleModule,
  ],
  templateUrl: './editor-card.component.html',
  styleUrl: './editor-card.component.scss',
})
export class EditorCardComponent implements OnInit {
  private readonly editorDataService = inject(EditorDataService);
  private readonly router = inject(Router);
  private readonly fileHandlerService = inject(FileHandlerService);

  readonly uid = input.required<string>();
  protected readonly editorData = signal<IEditorData | undefined>(undefined);
  protected get hosted(): boolean {
    return this.router.url.startsWith('/host/drafts');
  }

  async ngOnInit(): Promise<void> {
    const uid = this.uid();
    try {
      this.editorData.set(await this.editorDataService.loadLocalEditorData(uid));
    } catch {
      // A uid listed in localStorage whose OPFS data is gone or unreadable.
      this.editorDataService.forgetEditorDataUid(uid);
    }
  }

  load(): void {
    const data = this.editorData();
    if (data) this.editorDataService.setEditorData(data);
    if (this.editorDataService.editorData) {
      void this.router.navigate([
        this.router.url.startsWith('/host/drafts') ? '/host/drafts/general' : '/editor/general',
      ]);
    }
  }

  async delete(): Promise<void> {
    const uid = this.uid();
    await this.editorDataService.deleteLocalEditorData(uid);
    if (this.editorDataService.editorData?.uid === uid) {
      this.editorDataService.unloadEditorData();
    }
    this.editorDataService.loadAvailableEditorDataUids();
  }

  download(): void {
    this.fileHandlerService.downloadEditorData(this.uid());
  }
}
