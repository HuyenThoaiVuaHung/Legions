import { computed, DestroyRef, Directive, effect, ElementRef, inject, input } from '@angular/core';
import { collabColor } from './collab-colors';
import { CollabPresenceService } from './collab-presence.service';

@Directive({
  selector: '[collabAnchor]',
  host: {
    '[class.collab-anchor-active]': 'isActive()',
    '[style.--collab-ring-color]': 'ringColor()',
  },
})
export class CollabAnchorDirective {
  private readonly presence = inject(CollabPresenceService, { optional: true });
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);

  readonly collabAnchor = input.required<string>();
  readonly collabField = input<string | undefined>(undefined);
  readonly collabHighlight = input<boolean>(true);

  private readonly activePeers = computed(() => {
    if (!this.collabHighlight() || !this.presence || !this.presence.showCursors()) return [];
    const anchorId = this.collabAnchor();
    if (!anchorId) return [];
    return this.presence.peersForAnchor(anchorId, this.collabField());
  });

  protected readonly isActive = computed(() => this.activePeers().length > 0);

  protected readonly ringColor = computed(() => {
    const first = this.activePeers()[0];
    return first ? collabColor(first.colorIndex).ring : null;
  });

  constructor() {
    effect((onCleanup) => {
      const anchorId = this.collabAnchor();
      if (!this.presence || !anchorId) return;
      const unregister = this.presence.registerAnchor(anchorId, this.el.nativeElement);
      onCleanup(unregister);
    });

    this.destroyRef.onDestroy(() => {
      this.el.nativeElement.classList.remove('collab-anchor-active');
      this.el.nativeElement.style.removeProperty('--collab-ring-color');
    });
  }
}
