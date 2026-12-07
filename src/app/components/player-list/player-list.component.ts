import { Component, input, ChangeDetectionStrategy } from '@angular/core';
import { MatChip } from '@angular/material/chips';
import { Player } from '../../core/contracts/game';

@Component({
  selector: 'player-list',
  templateUrl: './player-list.component.html',
  styleUrl: './player-list.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatChip],
})
export class PlayerListComponent {
  /** 0-based index of the player currently taking their turn, -1 for none. */
  readonly turnIndex = input(-1);
  /** 0-based index of the player to visually highlight, -1 for none. */
  readonly highlightIndex = input(-1);
  /** Optional 0-based index of the logged-in player's own seat. */
  readonly selfIndex = input<number | null>(null);
  /** Layout direction: vertical column (default) or compact single-row bar. */
  readonly layout = input<'vertical' | 'horizontal'>('vertical');
  readonly players = input<Player[]>([]);
}
