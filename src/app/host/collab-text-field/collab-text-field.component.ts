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
  viewChild,
} from '@angular/core';
import * as Y from 'yjs';
import { BankPresence, BankTextSelection, CollabSection } from '../../core/contracts/bank';
import { CollabColor, collabColor } from '../collab-colors';
import { CollabPresenceService } from '../collab-presence.service';
import { applyYTextDiff, decodeRelPos, encodeRelPos } from '../hosted-editor-session';

interface CaretMarker {
  tabId: string;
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

const LOCAL_FIELD_ORIGIN = Symbol('collab-text-field-local');
const TYPING_IDLE_MS = 1200;

@Component({
  selector: 'app-collab-text-field',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './collab-text-field.component.html',
  styleUrl: './collab-text-field.component.scss',
})
export class CollabTextFieldComponent {
  protected readonly presence = inject(CollabPresenceService, { optional: true });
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

  protected readonly editing = signal(false);
  protected readonly yValue = signal('');
  private readonly yTick = signal(0);
  private readonly offlineDraft = signal<string | null>(null);

  private localAnchorRel: Y.RelativePosition | null = null;
  private localHeadRel: Y.RelativePosition | null = null;
  private localDirection: 'forward' | 'backward' | 'none' = 'none';
  private typingTimer?: ReturnType<typeof setTimeout>;
  private isTyping = false;
  private valueAtFocus = '';

  protected readonly currentText = computed(() => {
    if (this.yText()) return this.yValue();
    const draft = this.offlineDraft();
    return draft !== null ? draft : this.value();
  });

  protected readonly remotePeers = computed<BankPresence[]>(() => {
    if (!this.presence || !this.presence.showCursors()) return [];
    const aid = this.anchorId();
    const fld = this.field();
    if (!aid || !fld) return [];
    return this.presence.peersForAnchor(aid, fld);
  });

  protected readonly remoteRing = computed<string | null>(() => {
    const first = this.remotePeers()[0];
    return first ? collabColor(first.colorIndex).ring : null;
  });

  protected readonly remoteRanges = computed<RemoteRange[]>(() => {
    const peers = this.remotePeers();
    if (peers.length === 0) return [];
    // Re-evaluate when Y.Text updates arrive so relative positions stay aligned.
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
          return {
            peer,
            color,
            start: Math.min(a, h),
            end: Math.max(a, h),
            caret: h,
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
          tabId: r.peer.tabId,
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
      if (!yt) return;

      this.yValue.set(yt.toString());
      this.yTick.update((v) => v + 1);
      const observer = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
        const next = yt.toString();
        this.yValue.set(next);
        this.yTick.update((v) => v + 1);

        if (transaction.origin !== LOCAL_FIELD_ORIGIN && this.editing()) {
          this.reconcileLocalInputAfterRemote(yt, next);
        }
      };

      yt.observe(observer);
      onCleanup(() => {
        yt.unobserve(observer);
      });
    });

    this.destroyRef.onDestroy(() => {
      clearTimeout(this.typingTimer);
      this.releasePresenceFocus();
    });
  }

  protected enterEdit(): void {
    if (this.disabled() || this.editing()) return;
    if (!this.yText()) {
      this.offlineDraft.set(this.value());
    }
    this.valueAtFocus = this.currentText();
    this.editing.set(true);
    this.cdr.detectChanges();

    const el = this.inputEl()?.nativeElement;
    if (el) {
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
      this.autoResizeTextarea(el);
      this.captureAndPublishSelection(el, false);
    }
  }

  protected onInput(event: Event): void {
    const el = event.target as HTMLInputElement | HTMLTextAreaElement;
    const next = el.value;
    const yt = this.yText();

    if (yt) {
      applyYTextDiff(yt, next, LOCAL_FIELD_ORIGIN);
      this.yValue.set(yt.toString());
    } else {
      this.offlineDraft.set(next);
    }

    this.valueChange.emit(next);
    this.autoResizeTextarea(el);
    this.syncMirrorScroll(el);

    this.isTyping = true;
    clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => {
      this.isTyping = false;
      const activeEl = this.inputEl()?.nativeElement;
      if (this.editing() && activeEl) {
        this.captureAndPublishSelection(activeEl, false);
      }
    }, TYPING_IDLE_MS);

    this.captureAndPublishSelection(el, true);
  }

  protected onSelectionChange(): void {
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
    this.localAnchorRel = null;
    this.localHeadRel = null;

    const finalText = this.currentText();
    this.editing.set(false);
    this.offlineDraft.set(null);
    this.releasePresenceFocus();

    if (finalText !== this.valueAtFocus) {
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

  private reconcileLocalInputAfterRemote(yt: Y.Text, next: string): void {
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

    if (el.value !== next) {
      el.value = next;
    }
    if (document.activeElement === el) {
      el.setSelectionRange(nextStart, nextEnd, this.localDirection);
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
      this.localAnchorRel = Y.createRelativePositionFromTypeIndex(yt, clampedAnchor);
      this.localHeadRel = Y.createRelativePositionFromTypeIndex(yt, clampedHead);
      selection = {
        anchor: encodeRelPos(this.localAnchorRel),
        head: encodeRelPos(this.localHeadRel),
      };
    }

    const aid = this.anchorId();
    const fld = this.field();
    if (this.presence && aid && fld) {
      this.presence.setFocus(aid, fld, selection, typing);
    }
  }

  private releasePresenceFocus(): void {
    const aid = this.anchorId();
    const fld = this.field();
    if (this.presence && aid && fld) {
      this.presence.clearFocus(aid, fld);
    }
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
