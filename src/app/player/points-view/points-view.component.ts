import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { Player } from '../../core/contracts/game';
import { AssetService } from '../../core/services/asset.service';
import { SessionService } from '../../core/services/session.service';

export interface PodiumEntry {
  player: Player;
  rank: number;
  isLeader: boolean;
  stepHeightPct: number;
  gapLabel: string;
  imageUrl: string | null;
}

@Component({
  selector: 'app-points-view',
  templateUrl: './points-view.component.html',
  styleUrl: './points-view.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [],
})
export class PointsViewComponent {
  protected readonly session = inject(SessionService);
  protected readonly assets = inject(AssetService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly entered = signal(false);
  protected readonly displayScores = signal<Record<number, number>>({});

  private readonly animFrames = new Map<number, number>();
  private readonly currentShown = new Map<number, number>();
  private hasAnimatedOnce = false;

  protected readonly matchName = computed(() => this.session.match()?.matchName?.trim() ?? '');

  protected readonly podiumEntries = computed<PodiumEntry[]>(() => {
    const players = this.session.match()?.players ?? [];
    if (players.length === 0) return [];

    const sorted = [...players].sort((a, b) => b.score - a.score || a.id - b.id);
    const rankById = new Map<number, number>();
    let lastScore: number | null = null;
    let currentRank = 0;
    for (let i = 0; i < sorted.length; i++) {
      if (lastScore === null || sorted[i].score < lastScore) {
        currentRank = i + 1;
        lastScore = sorted[i].score;
      }
      rankById.set(sorted[i].id, currentRank);
    }

    const scores = players.map((p) => p.score);
    const maxScore = Math.max(...scores);
    const minScore = Math.min(...scores);
    const span = maxScore - minScore;
    const allZero = maxScore === 0 && minScore === 0;
    const allTied = maxScore === minScore;

    const bySeat: PodiumEntry[] = players.map((player) => {
      const rank = rankById.get(player.id) ?? 1;
      const isLeader = !allZero && !allTied && player.score === maxScore;
      const ratio =
        allZero || allTied
          ? 0
          : maxScore > 0
            ? Math.max(0, player.score) / maxScore
            : span > 0
              ? (player.score - minScore) / span
              : 0;
      const stepHeightPct = allZero || allTied ? 36 : Math.round(28 + ratio * 48);

      return {
        player,
        rank,
        isLeader,
        stepHeightPct,
        gapLabel: '',
        imageUrl: this.assets.playerImage(player.id - 1),
      };
    });

    const ranked = [...bySeat].sort((a, b) => a.rank - b.rank || a.player.id - b.player.id);
    const leaders = ranked.filter((entry) => entry.isLeader);
    const runnerUp = ranked.find((entry) => !entry.isLeader);
    const leadMargin = leaders.length === 1 && runnerUp ? leaders[0].player.score - runnerUp.player.score : 0;

    for (const entry of bySeat) {
      if (allZero) {
        entry.gapLabel = '';
      } else if (allTied) {
        entry.gapLabel = 'Bằng điểm';
      } else if (entry.isLeader) {
        entry.gapLabel = leaders.length > 1 ? 'Đồng hạng 1' : `+${leadMargin}`;
      } else {
        entry.gapLabel = `-${maxScore - entry.player.score}`;
      }
    }

    if (allZero || allTied || ranked.length < 3) {
      return bySeat;
    }

    // Classic Olympic podium order: #2 left, #1 elevated peak, then #3, #4...
    return [ranked[1], ranked[0], ...ranked.slice(2)];
  });

  protected readonly allZero = computed(() => {
    const players = this.session.match()?.players ?? [];
    return players.length > 0 && players.every((p) => p.score === 0);
  });

  constructor() {
    afterNextRender(() => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => this.entered.set(true));
      });
    });

    effect(() => {
      const players = this.session.match()?.players ?? [];
      if (players.length === 0) return;

      const reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const duration = this.hasAnimatedOnce ? 540 : 820;

      for (const player of players) {
        const from = this.hasAnimatedOnce ? (this.currentShown.get(player.id) ?? player.score) : 0;
        const to = player.score;

        if (reducedMotion || from === to) {
          this.cancelFrame(player.id);
          this.setShownScore(player.id, to);
          continue;
        }

        this.animateScore(player.id, from, to, duration);
      }

      this.hasAnimatedOnce = true;
    });

    this.destroyRef.onDestroy(() => {
      for (const frameId of this.animFrames.values()) {
        cancelAnimationFrame(frameId);
      }
      this.animFrames.clear();
    });
  }

  protected shownScore(player: Player): number {
    return this.displayScores()[player.id] ?? player.score;
  }

  protected formatOrder(num: number): string {
    return num < 10 ? `0${num}` : `${num}`;
  }

  private cancelFrame(playerId: number): void {
    const existing = this.animFrames.get(playerId);
    if (existing !== undefined) {
      cancelAnimationFrame(existing);
      this.animFrames.delete(playerId);
    }
  }

  private setShownScore(playerId: number, value: number): void {
    this.currentShown.set(playerId, value);
    this.displayScores.update((prev) => (prev[playerId] === value ? prev : { ...prev, [playerId]: value }));
  }

  private animateScore(playerId: number, from: number, to: number, durationMs: number): void {
    this.cancelFrame(playerId);
    const start = performance.now();
    const diff = to - from;

    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      const current = Math.round(from + diff * eased);
      this.setShownScore(playerId, current);

      if (t < 1) {
        this.animFrames.set(playerId, requestAnimationFrame(tick));
      } else {
        this.setShownScore(playerId, to);
        this.animFrames.delete(playerId);
      }
    };

    this.animFrames.set(playerId, requestAnimationFrame(tick));
  }
}
