import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  Directive,
  ElementRef,
  TemplateRef,
  afterRenderEffect,
  contentChild,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

/** View-mode template for `<inline-edit>`. */
@Directive({ selector: 'ng-template[inlineView]' })
export class InlineViewDirective {
  readonly template = inject(TemplateRef);
}

/** Edit-mode template for `<inline-edit>`. */
@Directive({ selector: 'ng-template[inlineEdit]' })
export class InlineEditModeDirective {
  readonly template = inject(TemplateRef);
}

const FOCUSABLE_SELECTOR =
  '[inlineEditFocus], input:not([type="hidden"]), textarea, mat-select, select, [tabindex]:not([tabindex="-1"])';

/** Signal-based inline view/edit toggle with click/dblclick trigger and auto-focus. */
@Component({
  selector: 'inline-edit',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgTemplateOutlet],
  host: {
    '(click)': 'onTrigger("click")',
    '(dblclick)': 'onTrigger("dblclick")',
  },
  template: `
    @if (editing()) {
      @if (editTpl(); as tpl) {
        <ng-container [ngTemplateOutlet]="tpl.template" />
      }
    } @else {
      @if (viewTpl(); as tpl) {
        <ng-container [ngTemplateOutlet]="tpl.template" />
      }
    }
  `,
  styles: ':host { display: inline-block; }',
})
export class InlineEditComponent {
  readonly enabled = input(true);
  readonly openOn = input<'click' | 'dblclick'>('click');
  readonly modeChange = output<'view' | 'edit'>();
  readonly save = output<void>();
  readonly cancel = output<void>();

  protected readonly viewTpl = contentChild(InlineViewDirective);
  protected readonly editTpl = contentChild(InlineEditModeDirective);
  protected readonly editing = signal(false);
  private readonly host: HTMLElement = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  constructor() {
    afterRenderEffect((onCleanup) => {
      if (!this.editing()) return;
      this.host.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus();

      const onDocumentClick = (event: MouseEvent): void => {
        const node = event.target instanceof Element ? event.target : null;
        if (!node || this.host.contains(node) || node.closest('.cdk-overlay-container')) return;
        this.saveEdit();
      };
      document.addEventListener('click', onDocumentClick);
      onCleanup(() => document.removeEventListener('click', onDocumentClick));
    });
  }

  editMode(): boolean {
    return this.editing();
  }

  displayEditMode(): void {
    if (this.editing()) return;
    this.editing.set(true);
    this.modeChange.emit('edit');
  }

  saveEdit(): void {
    if (!this.editing()) return;
    this.editing.set(false);
    this.save.emit();
    this.modeChange.emit('view');
  }

  cancelEdit(): void {
    if (!this.editing()) return;
    this.editing.set(false);
    this.cancel.emit();
    this.modeChange.emit('view');
  }

  protected onTrigger(kind: 'click' | 'dblclick'): void {
    if (this.openOn() !== kind || !this.enabled() || this.editing()) return;
    this.displayEditMode();
  }
}
