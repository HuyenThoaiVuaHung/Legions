import { inject, Injectable, signal } from '@angular/core';
import { API_PATHS } from '../contracts/api';
import {
  MediaKeyGrant,
  PreloadAssetEntry,
  PreloadFmp4Asset,
  PreloadFmp4Part,
  PreloadManifest,
  PreloadWholeAsset,
  RoundKind,
  SeatPreloadReport,
} from '../contracts/game';
import { decryptAes256Gcm } from './aes-gcm';
import { ApiService } from './api.service';
import { NetworkService } from './network.service';
import { TokenStore } from './token.store';

export interface ActiveFmp4State {
  entry: PreloadFmp4Asset;
  initKeyB64?: string;
  chunkKeys: ReadonlyMap<number, string>;
}

const CACHE_NAME = 'legion-preload-v1';
const MAX_CONCURRENCY = 2;
const RETRY_DELAYS_MS = [500, 1500, 3000] as const;
const REPORT_THROTTLE_MS = 400;

function grantKey(kind: RoundKind | 'obstacle', fileName: string): string {
  return `${kind}:${fileName}`;
}

/**
 * Eager zero-spoiler media preloader and AES-256-GCM decryption manager for
 * Player and Viewer clients.
 *
 * Downloads encrypted bundles ahead of reveal into Cache Storage (with an
 * in-memory fallback for plain-HTTP LAN), reports per-seat readiness to the
 * server for the Admin dashboard, and decrypts whole assets or fMP4 chunks
 * strictly as keys are released by the server.
 */
@Injectable({ providedIn: 'root' })
export class MediaPreloadService {
  private readonly api = inject(ApiService);
  private readonly network = inject(NetworkService);
  private readonly tokens = inject(TokenStore);

  private active = false;
  private runId = 0;
  private manifest: PreloadManifest | null = null;
  private readonly entriesById = new Map<string, PreloadAssetEntry>();
  private readonly memoryCache = new Map<string, ArrayBuffer>();
  private readonly inFlightBundleFetches = new Map<string, Promise<ArrayBuffer>>();

  /** Whole-asset grants remembered so late-arriving manifests can still decrypt. */
  private readonly wholeGrants = new Map<string, MediaKeyGrant>();
  private readonly wholeDecrypting = new Map<string, Promise<string | null>>();
  private readonly blobUrls = new Map<string, string>();
  private readonly resolvedUrlsMap = signal<ReadonlyMap<string, string>>(new Map());

  /** fMP4 per-asset grant state (init key + unlocked chunk keys). */
  private readonly fmp4Grants = new Map<
    string,
    { assetId: string; initKeyB64?: string; chunkKeys: Map<number, string> }
  >();
  /** Bumped whenever fMP4 metadata or chunk keys change so StageVideoPlayer reacts. */
  readonly fmp4Revision = signal(0);

  readonly status = signal<SeatPreloadReport>({
    manifestVersion: 0,
    loadedAssets: 0,
    totalAssets: 0,
    loadedBytes: 0,
    totalBytes: 0,
    ready: false,
    failedAssets: 0,
  });

  private loadedIds = new Set<string>();
  private failedIds = new Set<string>();
  private reportTimer: ReturnType<typeof setTimeout> | null = null;
  private lastReportedAt = 0;
  private packagingRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private socketUnsubs: (() => void)[] = [];

  /** Begin background encrypted preloading for the active Player/Viewer room session. */
  start(): void {
    this.stop();
    this.active = true;
    const myRun = ++this.runId;

    this.socketUnsubs = [
      this.network.on<[MediaKeyGrant[]]>('media-keys', (grants) => {
        if (Array.isArray(grants)) this.applyKeyGrants(grants);
      }),
      this.network.on<[{ version: number; packaging: boolean }]>(
        'media-manifest-version',
        () => {
          if (this.active && myRun === this.runId) {
            void this.refreshManifest(myRun);
          }
        },
      ),
      this.network.on<[]>('connect', () => {
        if (this.active && myRun === this.runId) {
          this.emitReport(true);
          void this.refreshManifest(myRun);
        }
      }),
    ];

    void this.refreshManifest(myRun);
  }

  /** Halt preloading, revoke decrypted Blob URLs, and clear room key state. */
  stop(): void {
    this.active = false;
    this.runId++;
    for (const off of this.socketUnsubs) off();
    this.socketUnsubs = [];
    if (this.reportTimer) {
      clearTimeout(this.reportTimer);
      this.reportTimer = null;
    }
    if (this.packagingRetryTimer) {
      clearTimeout(this.packagingRetryTimer);
      this.packagingRetryTimer = null;
    }
    for (const url of this.blobUrls.values()) {
      URL.revokeObjectURL(url);
    }
    this.blobUrls.clear();
    this.resolvedUrlsMap.set(new Map());
    this.wholeGrants.clear();
    this.wholeDecrypting.clear();
    this.fmp4Grants.clear();
    this.entriesById.clear();
    this.memoryCache.clear();
    this.inFlightBundleFetches.clear();
    this.loadedIds.clear();
    this.failedIds.clear();
    this.manifest = null;
    this.fmp4Revision.update((v) => v + 1);
    this.status.set({
      manifestVersion: 0,
      loadedAssets: 0,
      totalAssets: 0,
      loadedBytes: 0,
      totalBytes: 0,
      ready: false,
      failedAssets: 0,
    });
  }

  /** True while a revealed whole asset's key has arrived and is decrypting locally. */
  isWholeGrantPending(kind: RoundKind | 'obstacle', fileName: string | undefined | null): boolean {
    if (!fileName) return false;
    const key = grantKey(kind, fileName);
    return this.wholeGrants.has(key) || this.wholeDecrypting.has(key);
  }

  /** Reactive lookup for a decrypted whole asset Blob URL (images, audio, obstacle pieces). */
  resolveUrl(kind: RoundKind | 'obstacle', fileName: string | undefined | null): string | null {
    if (!fileName) return null;
    return this.resolvedUrlsMap().get(grantKey(kind, fileName)) ?? null;
  }

  /** Wait briefly for an in-flight decryption of a revealed whole asset (e.g. audio playback). */
  async resolveUrlAsync(kind: RoundKind | 'obstacle', fileName: string): Promise<string | null> {
    const key = grantKey(kind, fileName);
    const existing = this.blobUrls.get(key);
    if (existing) return existing;
    const inflight = this.wholeDecrypting.get(key);
    if (inflight) return inflight;
    const grant = this.wholeGrants.get(key);
    if (grant) return this.decryptWholeGrant(grant);
    return null;
  }

  /** Inspect current fMP4 manifest + unlocked keys for a video question. */
  getFmp4State(kind: RoundKind, fileName: string | undefined | null): ActiveFmp4State | null {
    if (!fileName) return null;
    // Touch reactive revision so callers inside computed()/effect() re-evaluate on new chunk keys.
    this.fmp4Revision();
    const grant = this.fmp4Grants.get(grantKey(kind, fileName));
    if (!grant) return null;
    const entry = this.entriesById.get(grant.assetId);
    if (!entry || entry.mode !== 'fmp4') return null;
    return {
      entry,
      initKeyB64: grant.initKeyB64,
      chunkKeys: grant.chunkKeys,
    };
  }

  /** Ingest newly released decryption keys (from `media-keys` or `live-state.mediaKeys`). */
  applyKeyGrants(grants: readonly MediaKeyGrant[]): void {
    let fmp4Changed = false;
    for (const grant of grants) {
      if (!grant || !grant.fileName || !grant.assetId) continue;
      const key = grantKey(grant.kind, grant.fileName);

      if (grant.mode === 'whole' && grant.keyB64) {
        const prev = this.wholeGrants.get(key);
        this.wholeGrants.set(key, grant);
        if (!this.blobUrls.has(key) || prev?.assetId !== grant.assetId) {
          void this.decryptWholeGrant(grant);
        }
        continue;
      }

      if (grant.mode === 'fmp4') {
        let state = this.fmp4Grants.get(key);
        if (!state || state.assetId !== grant.assetId) {
          state = { assetId: grant.assetId, chunkKeys: new Map() };
          this.fmp4Grants.set(key, state);
          fmp4Changed = true;
        }
        if (grant.initKeyB64 && state.initKeyB64 !== grant.initKeyB64) {
          state.initKeyB64 = grant.initKeyB64;
          fmp4Changed = true;
        }
        if (Array.isArray(grant.chunkKeys)) {
          for (const ck of grant.chunkKeys) {
            if (!state.chunkKeys.has(ck.index)) {
              state.chunkKeys.set(ck.index, ck.keyB64);
              fmp4Changed = true;
            }
          }
        }
        // If manifest doesn't know this assetId yet, refresh it immediately.
        if (this.active && !this.entriesById.has(grant.assetId)) {
          void this.refreshManifest(this.runId);
        }
      }
    }
    if (fmp4Changed) {
      this.fmp4Revision.update((v) => v + 1);
    }
  }

  /**
   * Decrypt one fMP4 segment (`init` or chunk `i`) from the locally cached
   * encrypted bundle, falling back to a targeted HTTP Byte-Range request if
   * the full background preload has not reached this video yet.
   */
  async decryptFmp4Part(
    assetId: string,
    part: PreloadFmp4Part,
    keyB64: string,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const encryptedSlice = await this.readEncryptedSlice(assetId, part.offset, part.length);
    return decryptAes256Gcm(encryptedSlice, keyB64, part.ivB64);
  }

  // ----------------------------------------------------------- Manifest & cache

  private async refreshManifest(myRun: number): Promise<void> {
    if (!this.active || myRun !== this.runId) return;
    let manifest: PreloadManifest;
    try {
      manifest = await this.api.getPreloadManifest();
    } catch {
      return;
    }
    if (!this.active || myRun !== this.runId) return;

    this.manifest = manifest;
    this.entriesById.clear();
    const validIds = new Set<string>();
    for (const entry of manifest.assets) {
      this.entriesById.set(entry.assetId, entry);
      validIds.add(entry.assetId);
    }

    // Re-trigger any pending whole grants that arrived before the manifest.
    for (const grant of this.wholeGrants.values()) {
      const key = grantKey(grant.kind, grant.fileName);
      if (!this.blobUrls.has(key) && this.entriesById.has(grant.assetId)) {
        void this.decryptWholeGrant(grant);
      }
    }
    this.fmp4Revision.update((v) => v + 1);

    // Prune stale tracking sets against the new manifest.
    this.loadedIds = new Set([...this.loadedIds].filter((id) => validIds.has(id)));
    this.failedIds = new Set([...this.failedIds].filter((id) => validIds.has(id)));

    // Check which assets are already sitting in Cache Storage / memory.
    for (const entry of manifest.assets) {
      if (this.loadedIds.has(entry.assetId)) continue;
      if (await this.isCached(entry.assetId)) {
        this.loadedIds.add(entry.assetId);
      }
    }
    if (!this.active || myRun !== this.runId) return;

    this.updateProgress(true);

    // Preload remaining assets with bounded concurrency.
    const pending = manifest.assets.filter((e) => !this.loadedIds.has(e.assetId));
    if (pending.length > 0) {
      await this.runWorkerPool(pending, myRun);
    }

    if (!this.active || myRun !== this.runId) return;
    this.updateProgress(true);

    if (manifest.packaging) {
      if (this.packagingRetryTimer) clearTimeout(this.packagingRetryTimer);
      this.packagingRetryTimer = setTimeout(() => {
        this.packagingRetryTimer = null;
        void this.refreshManifest(myRun);
      }, 2000);
    }
  }

  private async runWorkerPool(queue: readonly PreloadAssetEntry[], myRun: number): Promise<void> {
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (this.active && myRun === this.runId) {
        const idx = cursor++;
        if (idx >= queue.length) return;
        const entry = queue[idx]!;
        if (this.loadedIds.has(entry.assetId)) continue;
        try {
          await this.fetchAndCacheBundleWithRetry(entry.assetId, myRun);
          if (!this.active || myRun !== this.runId) return;
          this.loadedIds.add(entry.assetId);
          this.failedIds.delete(entry.assetId);
          this.updateProgress(false);
        } catch {
          if (!this.active || myRun !== this.runId) return;
          this.failedIds.add(entry.assetId);
          this.updateProgress(false);
        }
      }
    };
    const count = Math.min(MAX_CONCURRENCY, queue.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
  }

  private async fetchAndCacheBundleWithRetry(assetId: string, myRun: number): Promise<ArrayBuffer> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      if (!this.active || myRun !== this.runId) throw new Error('Preload cancelled');
      try {
        return await this.fetchAndCacheBundle(assetId);
      } catch (err) {
        lastError = err;
        const delay = RETRY_DELAYS_MS[attempt];
        if (delay === undefined) break;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw lastError;
  }

  private bundleUrl(assetId: string): string {
    return `${this.network.apiBase()}${API_PATHS.preloadAsset(assetId)}`;
  }

  private authHeaders(extra?: Record<string, string>): HeadersInit {
    const token = this.tokens.get();
    return {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(extra ?? {}),
    };
  }

  private async openCache(): Promise<Cache | null> {
    if (typeof globalThis.caches === 'undefined') return null;
    try {
      return await globalThis.caches.open(CACHE_NAME);
    } catch {
      return null;
    }
  }

  private async isCached(assetId: string): Promise<boolean> {
    if (this.memoryCache.has(assetId)) return true;
    const cache = await this.openCache();
    if (!cache) return false;
    const hit = await cache.match(this.bundleUrl(assetId));
    return hit !== undefined;
  }

  private fetchAndCacheBundle(assetId: string): Promise<ArrayBuffer> {
    const existing = this.inFlightBundleFetches.get(assetId);
    if (existing) return existing;

    const promise = (async () => {
      const url = this.bundleUrl(assetId);
      const response = await fetch(url, {
        headers: this.authHeaders(),
        cache: 'no-store',
      });
      if (!response.ok) {
        throw new Error(`Preload fetch failed (${response.status})`);
      }
      const buffer = await response.arrayBuffer();
      const cache = await this.openCache();
      if (cache) {
        await cache.put(
          url,
          new Response(buffer.slice(0), {
            headers: { 'Content-Type': 'application/octet-stream' },
          }),
        );
      } else {
        this.memoryCache.set(assetId, buffer);
      }
      return buffer;
    })().finally(() => {
      this.inFlightBundleFetches.delete(assetId);
    });

    this.inFlightBundleFetches.set(assetId, promise);
    return promise;
  }

  private async readFullBundle(assetId: string): Promise<ArrayBuffer> {
    const mem = this.memoryCache.get(assetId);
    if (mem) return mem;
    const cache = await this.openCache();
    if (cache) {
      const hit = await cache.match(this.bundleUrl(assetId));
      if (hit) return hit.arrayBuffer();
    }
    return this.fetchAndCacheBundle(assetId);
  }

  private async readEncryptedSlice(
    assetId: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const mem = this.memoryCache.get(assetId);
    if (mem) {
      return new Uint8Array(mem.slice(offset, offset + length));
    }
    const cache = await this.openCache();
    if (cache) {
      const hit = await cache.match(this.bundleUrl(assetId));
      if (hit) {
        const blob = await hit.blob();
        const sliceBuf = await blob.slice(offset, offset + length).arrayBuffer();
        return new Uint8Array(sliceBuf);
      }
    }
    // Not preloaded yet: fetch just the exact byte range so playback starts immediately.
    const response = await fetch(this.bundleUrl(assetId), {
      headers: this.authHeaders({ Range: `bytes=${offset}-${offset + length - 1}` }),
      cache: 'no-store',
    });
    if (!response.ok) {
      throw new Error(`Range fetch failed (${response.status})`);
    }
    const buf = await response.arrayBuffer();
    if (response.status === 200 && buf.byteLength > length) {
      return new Uint8Array(buf.slice(offset, offset + length));
    }
    return new Uint8Array(buf);
  }

  private decryptWholeGrant(grant: MediaKeyGrant): Promise<string | null> {
    const key = grantKey(grant.kind, grant.fileName);
    const existing = this.wholeDecrypting.get(key);
    if (existing) return existing;

    const myRun = this.runId;
    const promise = (async (): Promise<string | null> => {
      if (!grant.keyB64) return null;
      let entry = this.entriesById.get(grant.assetId) as PreloadWholeAsset | undefined;
      if (!entry || entry.mode !== 'whole') {
        await this.refreshManifest(myRun);
        entry = this.entriesById.get(grant.assetId) as PreloadWholeAsset | undefined;
      }
      if (!entry || entry.mode !== 'whole') return null;

      const encryptedBuf = await this.readFullBundle(grant.assetId);
      if (myRun !== this.runId) return null;

      const plain = await decryptAes256Gcm(
        new Uint8Array(encryptedBuf),
        grant.keyB64,
        entry.ivB64,
      );
      if (myRun !== this.runId) return null;

      const url = URL.createObjectURL(new Blob([plain], { type: entry.mime }));
      const prevUrl = this.blobUrls.get(key);
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      this.blobUrls.set(key, url);
      this.resolvedUrlsMap.set(new Map(this.blobUrls));
      return url;
    })()
      .catch(() => null)
      .finally(() => {
        this.wholeDecrypting.delete(key);
      });

    this.wholeDecrypting.set(key, promise);
    return promise;
  }

  private updateProgress(forceEmit: boolean): void {
    const manifest = this.manifest;
    if (!manifest) return;
    let loadedBytes = 0;
    for (const entry of manifest.assets) {
      if (this.loadedIds.has(entry.assetId)) loadedBytes += entry.sizeBytes;
    }
    const totalAssets = manifest.assets.length;
    const loadedAssets = this.loadedIds.size;
    const failedAssets = this.failedIds.size;
    const ready = !manifest.packaging && loadedAssets >= totalAssets && failedAssets === 0;
    this.status.set({
      manifestVersion: manifest.version,
      loadedAssets,
      totalAssets,
      loadedBytes,
      totalBytes: manifest.totalBytes,
      ready,
      failedAssets,
    });
    this.emitReport(forceEmit || ready);
  }

  private emitReport(immediate: boolean): void {
    if (!this.active) return;
    const send = () => {
      this.reportTimer = null;
      this.lastReportedAt = Date.now();
      if (!this.active) return;
      this.network.emit('media-preload-status', this.status());
    };
    const elapsed = Date.now() - this.lastReportedAt;
    if (immediate || elapsed >= REPORT_THROTTLE_MS) {
      if (this.reportTimer) {
        clearTimeout(this.reportTimer);
        this.reportTimer = null;
      }
      send();
    } else if (!this.reportTimer) {
      this.reportTimer = setTimeout(send, REPORT_THROTTLE_MS - elapsed);
    }
  }
}
