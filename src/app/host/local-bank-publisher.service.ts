import { inject, Injectable } from '@angular/core';
import JSZip from 'jszip';
import { BankMiscImages } from '../core/contracts/bank';
import { EditorDataService } from '../editor/services/editor.data.service';
import { FsService } from '../editor/services/fs.service';
import { BankApiService } from './bank-api.service';

const BRAND_SLOTS = ['logo', 'logo-long', 'background', 'placeholder'] as const;

/** Publish a browser draft atomically into the hosted question bank via `.legion` import. */
@Injectable({ providedIn: 'root' })
export class LocalBankPublisher {
  private readonly bank = inject(BankApiService);
  private readonly editor = inject(EditorDataService);
  private readonly fs = inject(FsService);

  async publish(uid: string): Promise<string> {
    if (this.editor.editorData?.uid === uid) await this.editor.flushCurrentEditorData();
    const data = await this.editor.loadLocalEditorData(uid);
    const raw = JSON.parse(this.editor.serializeEditorData(data));
    const miscNames: BankMiscImages = {};
    for (const slot of BRAND_SLOTS) {
      const name = data.uiConfig.miscImageSrcNames[slot];
      if (typeof name === 'string' && name) miscNames[slot] = name;
    }
    const rawPlayers = data.uiConfig.miscImageSrcNames.players;
    if (Array.isArray(rawPlayers)) {
      const playerImages = Array.from({ length: 4 }, (_, i) =>
        typeof rawPlayers[i] === 'string' ? rawPlayers[i] : '',
      );
      if (playerImages.some(Boolean)) miscNames.players = playerImages;
    }
    raw.uiConfig.miscImageSrcNames = miscNames;

    const zip = new JSZip();
    zip.file('editorData.json', JSON.stringify(raw));

    const mediaRefs = new Set<string>();
    const addRef = (kind: string, name?: string) => {
      if (name) mediaRefs.add(`${kind}/${name}`);
    };
    const kd = data.questionBank.kd;
    for (const list of kd.o23Questions ?? []) for (const q of list) { addRef('kd', q.mediaSrcName); addRef('kd', q.secondaryMediaSrcName); }
    if (kd.o24Questions) {
      for (const q of kd.o24Questions[0] ?? []) { addRef('kd', q.mediaSrcName); addRef('kd', q.secondaryMediaSrcName); }
      for (const list of kd.o24Questions[1] ?? []) for (const q of list) { addRef('kd', q.mediaSrcName); addRef('kd', q.secondaryMediaSrcName); }
    }
    for (const name of data.questionBank.vcnv.cnvMediaSrcNames) addRef('vcnv', name);
    for (const q of data.questionBank.vcnv.questions) { addRef('vcnv', q.mediaSrcName); addRef('vcnv', q.secondaryMediaSrcName); }
    for (const q of data.questionBank.tt.questions) { addRef('tt', q.mediaSrcName); addRef('tt', q.secondaryMediaSrcName); }
    for (const list of data.questionBank.vd.questions) for (const q of list) { addRef('vd', q.mediaSrcName); addRef('vd', q.secondaryMediaSrcName); }
    for (const q of data.questionBank.chp.questions) { addRef('chp', q.mediaSrcName); addRef('chp', q.secondaryMediaSrcName); }
    for (const slot of BRAND_SLOTS) addRef('misc', miscNames[slot]);
    for (const name of miscNames.players ?? []) addRef('misc', name);

    for (const rel of mediaRefs) {
      try {
        const source = await this.fs.getFile(`${uid}/${rel}`);
        zip.file(rel, await source.arrayBuffer());
      } catch {
        // Skip missing local media files rather than aborting the draft publish.
      }
    }

    const blob = await zip.generateAsync({ type: 'blob' });
    const file = new File([blob], `${data.matchData.matchName || 'draft'}.legion`, { type: 'application/zip' });
    const item = await this.bank.importLegion(file);
    return item.id;
  }
}
