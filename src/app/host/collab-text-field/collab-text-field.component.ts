import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import * as Y from 'yjs';
import { BankPresence, BankTextSelection, CollabSection } from '../../core/contracts/bank';
import { CollabColor, collabColor } from '../collab-colors';
import { CollabPresenceService } from '../collab-presence.service';
import {
  applyYTextDiff,
  COLLAB_LOCAL_ORIGIN,
  decodeRelPos,
  encodeRelPos,
  HostedEditorSession,
} from '../hosted-editor-session';

interface CaretMarker {
  accountId: string;
  username: string;
  color: CollabColor;
  typing: boolean;
}

interface TextSegment {
  text: string;
  highlightBg: string | null;
  caretsBefore: CaretMarker[];
}

interface RemoteRange {
  peer: BankPresence;
  color: CollabColor;
  start: number;
  end: number;
  caret: number;
  hasSelection: boolean;
}

const TYPING_IDLE_MS = 1200;

@Component({
  selector: 'app-collab-text-field',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './collab-text-field.component.html',
  styleUrl: './collab-text-field.component.scss',
})
export class CollabTextFieldComponent {
  protected readonly presence = inject(CollabPresenceService, { optional: true });
  private readonly hosted = inject(HostedEditorSession, { optional: true });
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly destroyRef = inject(DestroyRef);

  readonly yText = input<Y.Text | null>(null);
  readonly anchorId = input<string>('');
  readonly field = input<string>('');
  readonly multiline = input<boolean>(false);
  readonly placeholder = input<string>('Nhập nội dung');
  readonly emptyText = input<string>('—');
  readonly disabled = input<boolean>(false);
  readonly ariaLabel = input<string>('');
  readonly displayClass = input<string>('');
  readonly value = input<string>('');
  readonly activityRoute = input<CollabSection | undefined>(undefined);
  readonly activitySummary = input<string>('');

  readonly valueChange = output<string>();
  readonly committed = output<string>();

  private readonly inputEl = viewChild<ElementRef<HTMLInputElement | HTMLTextAreaElement>>('editorEl');
  private readonly mirrorEl = viewChild<ElementRef<HTMLDivElement>>('mirrorEl');
  private readonly viewEl = viewChild<ElementRef<HTMLDivElement>>('viewEl');

  protected readonly editing = signal(false);
  protected readonly yValue = signal('');
  private readonly yTick = signal(0);
  private readonly offlineDraft = signal<string | null>(null);

  private localAnchorRel: Y.RelativePosition | null = null;
  private localHeadRel: Y.RelativePosition | null = null;
  private localDirection: 'forward' | 'backward' | 'none' = 'none';
  private typingTimer?: ReturnType<typeof setTimeout>;
  private isTyping = false;
  private composing = false;
  private pendingRemoteText: string | null = null;
  private textAtCompositionStart = '';
  private reconcilingSelection = false;
  private dirtyDuringFocus = false;
  private lastPublishedKey = '';
  private valueAtFocus = '';
  private readonly lastResolvedRanges = new Map<string, { start: number; end: number; caret: number }>();

  protected readonly currentText = computed(() => {
    const raw = this.yText() ? this.yValue() : (this.offlineDraft() ?? this.value());
    return this.normalizeText(raw);
  });

  protected readonly remotePeers = computed<BankPresence[]>(() => {
    if (!this.presence || !this.presence.showCursors()) return [];
    const aid = this.anchorId();
    const fld = this.field();
    if (!aid || !fld) return [];
    const byAccount = new Map<string, BankPresence>();
    for (const peer of this.presence.peersForAnchor(aid, fld)) {
      const prev = byAccount.get(peer.accountId);
      if (!prev || peer.lastActiveAt > prev.lastActiveAt) {
        byAccount.set(peer.accountId, peer);
      }
    }
    return [...byAccount.values()];
  });

  protected readonly remoteRing = computed<string | null>(() => {
    const first = this.remotePeers()[0];
    return first ? collabColor(first.colorIndex).ring : null;
  });

  protected readonly remoteRanges = computed<RemoteRange[]>(() => {
    const peers = this.remotePeers();
    const activeIds = new Set(peers.map((p) => p.accountId));
    for (const key of this.lastResolvedRanges.keys()) {
      if (!activeIds.has(key)) this.lastResolvedRanges.delete(key);
    }
    if (peers.length === 0) return [];
    this.yTick();
    const text = this.currentText();
    const len = text.length;
    const yt = this.yText();
    const doc = yt?.doc ?? null;

    return peers.map((peer) => {
      const color = collabColor(peer.colorIndex);
      if (yt && doc && peer.selection) {
        const anchorRel = decodeRelPos(peer.selection.anchor);
        const headRel = decodeRelPos(peer.selection.head);
        const anchorAbs = anchorRel ? Y.createAbsolutePositionFromRelativePosition(anchorRel, doc) : null;
        const headAbs = headRel ? Y.createAbsolutePositionFromRelativePosition(headRel, doc) : null;
        if (anchorAbs && headAbs && anchorAbs.type === yt && headAbs.type === yt) {
          const a = Math.max(0, Math.min(len, anchorAbs.index));
          const h = Math.max(0, Math.min(len, headAbs.index));
          const resolved = { start: Math.min(a, h), end: Math.max(a, h), caret: h };
          this.lastResolvedRanges.set(peer.accountId, resolved);
          return {
            peer,
            color,
            ...resolved,
            hasSelection: true,
          };
        }
        // Remote presence arrives before the debounced Yjs text batch; hold the last
        // valid caret position instead of bouncing the cursor to the corner badge.
        const cached = this.lastResolvedRanges.get(peer.accountId);
        if (cached) {
          return {
            peer,
            color,
            start: Math.max(0, Math.min(len, cached.start)),
            end: Math.max(0, Math.min(len, cached.end)),
            caret: Math.max(0, Math.min(len, cached.caret)),
            hasSelection: true,
          };
        }
      }
      return {
        peer,
        color,
        start: len,
        end: len,
        caret: len,
        hasSelection: false,
      };
    });
  });

  protected readonly segments = computed<{ items: TextSegment[]; trailingCarets: CaretMarker[] }>(() => {
    const text = this.currentText();
    const ranges = this.remoteRanges().filter((r) => r.hasSelection);

    if (ranges.length === 0) {
      return {
        items: text ? [{ text, highlightBg: null, caretsBefore: [] }] : [],
        trailingCarets: [],
      };
    }

    const pointSet = new Set<number>([0, text.length]);
    for (const r of ranges) {
      pointSet.add(r.start);
      pointSet.add(r.end);
      pointSet.add(r.caret);
    }
    const points = [...pointSet].sort((a, b) => a - b);

    const caretsAt = (idx: number): CaretMarker[] =>
      ranges
        .filter((r) => r.caret === idx)
        .map((r) => ({
          accountId: r.peer.accountId,
          username: r.peer.username,
          color: r.color,
          typing: Boolean(r.peer.typing),
        }));

    const items: TextSegment[] = [];
    for (let i = 0; i < points.length - 1; i++) {
      const from = points[i];
      const to = points[i + 1];
      if (to <= from) continue;
      let highlightBg: string | null = null;
      for (const r of ranges) {
        if (r.start <= from && r.end >= to) {
          highlightBg = r.color.soft;
        }
      }
      items.push({
        text: text.slice(from, to),
        highlightBg,
        caretsBefore: caretsAt(from),
      });
    }

    return {
      items,
      trailingCarets: caretsAt(text.length),
    };
  });

  protected readonly unpositionedPeers = computed(() =>
    this.remoteRanges().filter((r) => !r.hasSelection),
  );

  constructor() {
    effect((onCleanup) => {
      const yt = this.yText();
      this.lastResolvedRanges.clear();
      if (!yt) return;

      this.yValue.set(this.normalizeText(yt.toString()));
      this.yTick.update((v) => v + 1);
      const observer = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
        const next = this.normalizeText(yt.toString());
        this.yValue.set(next);
        this.yTick.update((v) => v + 1);

        if (transaction.origin !== COLLAB_LOCAL_ORIGIN && this.editing()) {
          this.reconcileLocalInputAfterRemote(yt, next);
        }
      };

      yt.observe(observer);
      onCleanup(() => {
        yt.unobserve(observer);
      });
    });

    effect(() => {
      if (this.disabled() && this.editing()) {
        untracked(() => this.onBlur());
      }
    });

    effect((onCleanup) => {
      if (!this.editing()) return;
      const handler = () => {
        const el = this.inputEl()?.nativeElement;
        if (el && document.activeElement === el) {
          this.onSelectionChange();
        }
      };
      document.addEventListener('selectionchange', handler);
      onCleanup(() => document.removeEventListener('selectionchange', handler));
    });

    this.destroyRef.onDestroy(() => {
      clearTimeout(this.typingTimer);
      this.releasePresenceFocus();
    });
  }

  protected enterEdit(event?: MouseEvent): void {
    if (this.disabled() || this.editing()) return;
    const clickOffset = event ? this.resolveClickOffset(event) : null;
    if (!this.yText()) {
      this.offlineDraft.set(this.normalizeText(this.value()));
    }
    this.valueAtFocus = this.currentText();
    this.dirtyDuringFocus = false;
    this.lastPublishedKey = '';
    this.composing = false;
    this.pendingRemoteText = null;
    this.editing.set(true);
    this.cdr.detectChanges();

    const el = this.inputEl()?.nativeElement;
    if (el) {
      el.focus();
      const targetPos = clickOffset !== null
        ? Math.max(0, Math.min(el.value.length, clickOffset))
        : el.value.length;
      this.reconcilingSelection = true;
      try {
        el.setSelectionRange(targetPos, targetPos);
      } finally {
        this.reconcilingSelection = false;
      }
      this.autoResizeTextarea(el);
      this.captureAndPublishSelection(el, false);
    }
  }

  protected onCompositionStart(event: CompositionEvent): void {
    this.composing = true;
    const el = (event.target as HTMLInputElement | HTMLTextAreaElement | null) ?? this.inputEl()?.nativeElement;
    this.textAtCompositionStart = el ? this.normalizeText(el.value) : this.currentText();
  }

  protected onCompositionUpdate(): void {
    this.composing = true;
  }

  protected onCompositionEnd(event: CompositionEvent): void {
    this.composing = false;
    const el = (event.target as HTMLInputElement | HTMLTextAreaElement | null) ?? this.inputEl()?.nativeElement;
    if (!el || this.disabled()) {
      this.pendingRemoteText = null;
      return;
    }

    const next = this.normalizeText(el.value);
    const yt = this.yText();
    const cancelled = next === this.textAtCompositionStart;

    if (cancelled && this.pendingRemoteText !== null) {
      const remote = this.pendingRemoteText;
      this.pendingRemoteText = null;
      if (yt) {
        this.reconcileLocalInputAfterRemote(yt, remote);
      } else {
        el.value = remote;
        this.offlineDraft.set(remote);
      }
      this.autoResizeTextarea(el);
      this.syncMirrorScroll(el);
      this.captureAndPublishSelection(el, false);
      return;
    }

    this.pendingRemoteText = null;
    if (yt) {
      applyYTextDiff(yt, next, COLLAB_LOCAL_ORIGIN);
      this.yValue.set(this.normalizeText(yt.toString()));
    } else {
      this.offlineDraft.set(next);
    }

    if (!cancelled) {
      this.dirtyDuringFocus = true;
    }
    this.valueChange.emit(next);
    this.autoResizeTextarea(el);
    this.syncMirrorScroll(el);
    this.bumpTyping(el);
  }

  protected onInput(event: Event): void {
    if (this.disabled()) return;
    if (this.composing || (event instanceof InputEvent && event.isComposing)) {
      return;
    }
    const el = event.target as HTMLInputElement | HTMLTextAreaElement;
    const next = this.normalizeText(el.value);
    const yt = this.yText();

    if (yt) {
      applyYTextDiff(yt, next, COLLAB_LOCAL_ORIGIN);
      this.yValue.set(this.normalizeText(yt.toString()));
    } else {
      this.offlineDraft.set(next);
    }

    this.dirtyDuringFocus = true;
    this.valueChange.emit(next);
    this.autoResizeTextarea(el);
    this.syncMirrorScroll(el);
    this.bumpTyping(el);
  }

  protected onSelectionChange(): void {
    if (this.reconcilingSelection || this.composing) return;
    const el = this.inputEl()?.nativeElement;
    if (!el || !this.editing()) return;
    this.syncMirrorScroll(el);
    this.captureAndPublishSelection(el, this.isTyping);
  }

  protected onScroll(): void {
    const el = this.inputEl()?.nativeElement;
    if (el) this.syncMirrorScroll(el);
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.isComposing || this.composing || event.keyCode === 229) {
      return;
    }
    const lowerKey = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && lowerKey === 'z' && this.hosted) {
      event.preventDefault();
      if (event.shiftKey) {
        this.hosted.redo();
      } else {
        this.hosted.undo();
      }
      return;
    }
    if (!event.metaKey && event.ctrlKey && !event.shiftKey && lowerKey === 'y' && this.hosted) {
      event.preventDefault();
      this.hosted.redo();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.inputEl()?.nativeElement.blur();
      return;
    }
    if (event.key === 'Enter' && !this.multiline()) {
      event.preventDefault();
      this.inputEl()?.nativeElement.blur();
    }
  }

  protected onBlur(): void {
    if (!this.editing()) return;
    clearTimeout(this.typingTimer);
    this.isTyping = false;
    this.composing = false;
    this.pendingRemoteText = null;
    this.localAnchorRel = null;
    this.localHeadRel = null;

    const finalText = this.currentText();
    const shouldCommit = this.dirtyDuringFocus && finalText !== this.valueAtFocus;
    this.dirtyDuringFocus = false;
    this.editing.set(false);
    this.offlineDraft.set(null);
    this.releasePresenceFocus();

    if (shouldCommit) {
      this.committed.emit(finalText);
      const route = this.activityRoute();
      if (route && this.presence) {
        this.presence.emitActivity({
          kind: 'edit',
          summary: this.activitySummary() || 'đã chỉnh sửa nội dung',
          route,
          anchorId: this.anchorId() || undefined,
        });
      }
    }
  }

  private normalizeText(raw: string): string {
    const normalized = raw.replace(/\r\n?/g, '\n');
    return this.multiline() ? normalized : normalized.replace(/\n/g, '');
  }

  private bumpTyping(el: HTMLInputElement | HTMLTextAreaElement): void {
    this.isTyping = true;
    clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => {
      this.isTyping = false;
      const activeEl = this.inputEl()?.nativeElement;
      if (this.editing() && activeEl && !this.composing) {
        this.captureAndPublishSelection(activeEl, false);
      }
    }, TYPING_IDLE_MS);

    this.captureAndPublishSelection(el, true);
  }

  private reconcileLocalInputAfterRemote(yt: Y.Text, rawNext: string): void {
    const next = this.normalizeText(rawNext);
    if (this.composing) {
      this.pendingRemoteText = next;
      return;
    }

    const el = this.inputEl()?.nativeElement;
    if (!el) return;

    const doc = yt.doc;
    let nextStart = Math.min(el.selectionStart ?? next.length, next.length);
    let nextEnd = Math.min(el.selectionEnd ?? next.length, next.length);

    if (doc && this.localAnchorRel && this.localHeadRel) {
      const a = Y.createAbsolutePositionFromRelativePosition(this.localAnchorRel, doc);
      const h = Y.createAbsolutePositionFromRelativePosition(this.localHeadRel, doc);
      if (a && h && a.type === yt && h.type === yt) {
        const aIdx = Math.max(0, Math.min(next.length, a.index));
        const hIdx = Math.max(0, Math.min(next.length, h.index));
        nextStart = Math.min(aIdx, hIdx);
        nextEnd = Math.max(aIdx, hIdx);
      }
    }

    const valueChanged = el.value !== next;
    if (valueChanged) {
      el.value = next;
    }
    if (
      document.activeElement === el &&
      (valueChanged || el.selectionStart !== nextStart || el.selectionEnd !== nextEnd)
    ) {
      this.reconcilingSelection = true;
      try {
        el.setSelectionRange(nextStart, nextEnd, this.localDirection);
      } finally {
        this.reconcilingSelection = false;
      }
    }
    this.autoResizeTextarea(el);
    this.syncMirrorScroll(el);
  }

  private captureAndPublishSelection(
    el: HTMLInputElement | HTMLTextAreaElement,
    typing: boolean,
  ): void {
    const yt = this.yText();
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? start;
    const dir = el.selectionDirection === 'backward' ? 'backward' : 'forward';
    this.localDirection = dir;

    const anchorIdx = dir === 'backward' ? end : start;
    const headIdx = dir === 'backward' ? start : end;

    let selection: BankTextSelection | undefined;
    if (yt) {
      const len = yt.length;
      const clampedAnchor = Math.max(0, Math.min(len, anchorIdx));
      const clampedHead = Math.max(0, Math.min(len, headIdx));
      this.localAnchorRel = Y.createRelativePositionFromTypeIndex(yt, clampedAnchor, -1);
      this.localHeadRel = Y.createRelativePositionFromTypeIndex(yt, clampedHead, -1);
      selection = {
        anchor: encodeRelPos(this.localAnchorRel),
        head: encodeRelPos(this.localHeadRel),
      };
    }

    const aid = this.anchorId();
    const fld = this.field();
    if (!this.presence || !aid || !fld) return;

    const publishKey = `${aid}\0${fld}\0${typing ? 1 : 0}\0${selection?.anchor ?? ''}\0${selection?.head ?? ''}`;
    if (publishKey === this.lastPublishedKey) return;
    this.lastPublishedKey = publishKey;
    this.presence.setFocus(aid, fld, selection, typing);
  }

  private releasePresenceFocus(): void {
    this.lastPublishedKey = '';
    const aid = this.anchorId();
    const fld = this.field();
    if (this.presence && aid && fld) {
      this.presence.clearFocus(aid, fld);
    }
  }

  private resolveClickOffset(event: MouseEvent): number | null {
    const container = this.viewEl()?.nativeElement;
    if (!container || !this.currentText()) return null;

    let targetNode: Node | null = null;
    let targetOffset = 0;

    const doc = document as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };

    if (typeof doc.caretPositionFromPoint === 'function') {
      const pos = doc.caretPositionFromPoint(event.clientX, event.clientY);
      if (pos) {
        targetNode = pos.offsetNode;
        targetOffset = pos.offset;
      }
    } else if (typeof doc.caretRangeFromPoint === 'function') {
      const range = doc.caretRangeFromPoint(event.clientX, event.clientY);
      if (range) {
        targetNode = range.startContainer;
        targetOffset = range.startOffset;
      }
    }

    if (!targetNode || !container.contains(targetNode)) return null;

    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement;
        if (parent?.closest('[aria-hidden="true"]')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let total = 0;
    let current = walker.nextNode();
    while (current) {
      if (current === targetNode) {
        return total + Math.min(targetOffset, current.textContent?.length ?? 0);
      }
      total += current.textContent?.length ?? 0;
      current = walker.nextNode();
    }
    return null;
  }

  private autoResizeTextarea(el: HTMLInputElement | HTMLTextAreaElement): void {
    if (!(el instanceof HTMLTextAreaElement)) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(el.scrollHeight, 44)}px`;
  }

  private syncMirrorScroll(el: HTMLInputElement | HTMLTextAreaElement): void {
    const mirror = this.mirrorEl()?.nativeElement;
    if (!mirror) return;
    mirror.scrollTop = el.scrollTop;
    mirror.scrollLeft = el.scrollLeft;
  }
}
