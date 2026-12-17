import { HttpClient, HttpHeaders } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { STORAGE_KEYS } from '../core/constants';
import { BankLinkAccess, BankSharing, QuestionSet, QuestionSetItem } from '../core/contracts/bank';
import { IEditorData } from '../editor/editor.interfaces';
import { NetworkService } from '../core/services/network.service';

@Injectable({ providedIn: 'root' })
export class BankApiService {
  private readonly http = inject(HttpClient);
  private readonly network = inject(NetworkService);

  private url(id = '', suffix = ''): string {
    return `${this.network.apiBase()}/api/bank${id ? '/' + encodeURIComponent(id) : ''}${suffix}`;
  }

  private options() {
    return {
      headers: new HttpHeaders({
        Authorization: `Bearer ${localStorage.getItem(STORAGE_KEYS.accountToken) ?? ''}`,
      }),
    };
  }

  create(name?: string): Promise<QuestionSetItem> {
    return firstValueFrom(
      this.http.post<QuestionSetItem>(this.url(), name !== undefined ? { name } : {}, this.options()),
    );
  }

  importData(editorData: unknown, replaceId?: string): Promise<QuestionSetItem> {
    return firstValueFrom(
      this.http.post<QuestionSetItem>(
        this.url(),
        replaceId ? { editorData, replaceId } : { editorData },
        this.options(),
      ),
    );
  }

  importLegion(file: File, replaceId?: string): Promise<QuestionSetItem> {
    const form = new FormData();
    form.append('file', file);
    if (replaceId) form.append('replaceId', replaceId);
    return firstValueFrom(
      this.http.post<QuestionSetItem>(this.url('', '/import-legion'), form, this.options()),
    );
  }

  exportLegion(id: string): Promise<Blob> {
    return firstValueFrom(
      this.http.get(this.url(id, '/export-legion'), { ...this.options(), responseType: 'blob' }),
    );
  }

  exportJson(id: string): Promise<IEditorData> {
    return firstValueFrom(this.http.get<IEditorData>(this.url(id, '/export'), this.options()));
  }

  get(id: string): Promise<QuestionSet> {
    return firstValueFrom(this.http.get<QuestionSet>(this.url(id), this.options()));
  }

  share(id: string, username: string, access: 'editor' | 'viewer' | null): Promise<QuestionSet> {
    return firstValueFrom(
      this.http.post<QuestionSet>(this.url(id, '/members'), { username, access }, this.options()),
    );
  }

  sharing(id: string): Promise<BankSharing> {
    return firstValueFrom(this.http.get<BankSharing>(this.url(id, '/sharing'), this.options()));
  }

  searchAccounts(id: string, query: string): Promise<string[]> {
    return firstValueFrom(
      this.http.get<string[]>(this.url(id, '/sharing/accounts'), {
        ...this.options(),
        params: { q: query },
      }),
    );
  }

  setSharingLink(id: string, settings: BankLinkAccess): Promise<BankLinkAccess> {
    return firstValueFrom(
      this.http.put<BankLinkAccess>(this.url(id, '/sharing/link'), settings, this.options()),
    );
  }

  openSharingLink(id: string, token: string): Promise<void> {
    return firstValueFrom(
      this.http.post<void>(this.url(id, '/sharing/open'), { token }, this.options()),
    );
  }

  upload(id: string, kind: string, file: File): Promise<{ name: string }> {
    const form = new FormData();
    form.append('kind', kind);
    form.append('file', file);
    return firstValueFrom(
      this.http.post<{ name: string }>(this.url(id, '/media'), form, this.options()),
    );
  }
}
