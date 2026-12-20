import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { MatIcon } from '@angular/material/icon';
import { MatProgressBar } from '@angular/material/progress-bar';
import { MatTooltip } from '@angular/material/tooltip';
import { SessionService } from '../../core/services/session.service';

interface SeatChip {
  index: number;
  label: string;
  connected: boolean;
  ready: boolean;
  failed: boolean;
  percent: number;
  tooltip: string;
}

function formatMb(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  return mb < 0.1 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${mb.toFixed(1)} MB`;
}

@Component({
  selector: 'app-preload-strip',
  templateUrl: './preload-strip.component.html',
  styleUrl: './preload-strip.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatIcon, MatProgressBar, MatTooltip],
})
export class PreloadStripComponent {
  private readonly session = inject(SessionService);

  protected readonly summary = this.session.preloadSummary;

  protected readonly visible = computed(() => {
    const s = this.summary();
    return !!s && (s.packaging || s.totalAssets > 0);
  });

  protected readonly seats = computed<SeatChip[]>(() => {
    const s = this.summary();
    if (!s) return [];
    const players = this.session.match()?.players ?? [];
    return s.players.map((seat) => {
      const name = players[seat.playerIndex]?.name?.trim() || `Thí sinh ${seat.playerIndex + 1}`;
      const percent =
        seat.ready
          ? 100
          : seat.totalBytes > 0
            ? Math.min(99, Math.round((seat.loadedBytes / seat.totalBytes) * 100))
            : seat.totalAssets > 0
              ? Math.min(99, Math.round((seat.loadedAssets / seat.totalAssets) * 100))
              : 0;
      const tooltip = !seat.connected
        ? `${name}: Chưa kết nối`
        : seat.failedAssets > 0
          ? `${name}: Lỗi ${seat.failedAssets} tệp (${seat.loadedAssets}/${seat.totalAssets})`
          : `${name}: ${seat.loadedAssets}/${seat.totalAssets} tệp (${formatMb(seat.loadedBytes)} / ${formatMb(seat.totalBytes)})`;
      return {
        index: seat.playerIndex,
        label: `TS${seat.playerIndex + 1}`,
        connected: seat.connected,
        ready: seat.ready,
        failed: seat.failedAssets > 0,
        percent,
        tooltip,
      };
    });
  });

  protected readonly connectedCount = computed(
    () => this.seats().filter((s) => s.connected).length,
  );

  protected readonly readyCount = computed(
    () => this.seats().filter((s) => s.connected && s.ready).length,
  );

  protected readonly allConnectedReady = computed(() => {
    const s = this.summary();
    if (!s || s.packaging) return false;
    const connected = this.connectedCount();
    const viewersOk = s.viewersTotal === 0 || s.viewersReady >= s.viewersTotal;
    return connected > 0 && this.readyCount() === connected && viewersOk;
  });

  protected readonly totalSizeLabel = computed(() => formatMb(this.summary()?.totalBytes ?? 0));
}
