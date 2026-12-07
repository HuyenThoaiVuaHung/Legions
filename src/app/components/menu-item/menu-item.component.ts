import { CommonModule } from '@angular/common';
import { ChangeDetectionStrategy, Component, input } from '@angular/core';

@Component({
  selector: 'menu-item',
  templateUrl: './menu-item.component.html',
  imports: [CommonModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './menu-item.component.scss',
})
export class MenuItemComponent {
  readonly description = input('');
  readonly title = input('');
  readonly orientation = input<'vertical' | 'horizontal'>('horizontal');
}
