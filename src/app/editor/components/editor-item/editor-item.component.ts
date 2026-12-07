import { ChangeDetectionStrategy, Component, input } from '@angular/core';

@Component({
  selector: 'editor-item',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './editor-item.component.html',
  styleUrl: './editor-item.component.scss',
})
export class EditorItemComponent {
  readonly title = input<string>('Placeholder');
  readonly description = input<string>('Lorem ipsum dolor si amet');
}