import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { BankPresence, CollabSection } from '../../core/contracts/bank';
import { collabColor, collabInitials } from '../collab-colors';
import { CollabPresenceService } from '../collab-presence.service';

const MAX_VISIBLE_AVATARS = 4;

const SECTION_LABELS: Readonly<Record<CollabSection, string>> = {
  general: 'Cài đặt chung',
  kd: 'Khởi động',
  vcnv: 'Vượt chướng ngại vật',
  tt: 'Tăng tốc',
  vd: 'Về đích',
  chp: 'Câu hỏi phụ',
};

@Component({
  selector: 'app-collab-presence-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    MatButtonModule,
    MatIconModule,
    MatMenuModule,
    MatTooltipModule,
  ],
  templateUrl: './collab-presence-bar.component.html',
  styleUrl: './collab-presence-bar.component.scss',
})
export class CollabPresenceBarComponent {
  protected readonly presence = inject(CollabPresenceService);
  private readonly snackBar = inject(MatSnackBar);

  protected readonly uniquePeers = this.presence.uniqueRemotePeers;
  protected readonly visibleAvatars = computed(() => this.uniquePeers().slice(0, MAX_VISIBLE_AVATARS));
  protected readonly overflowCount = computed(() => Math.max(0, this.uniquePeers().length - MAX_VISIBLE_AVATARS));

  protected followPeer(peer: BankPresence): void {
    if (!this.presence.followPeer(peer)) {
      this.snackBar.open(`Không thể theo dõi ${peer.username} vì họ đang theo dõi bạn.`, 'Đóng', { duration: 3000 });
    }
  }

  protected peerTooltip(peer: BankPresence): string {
    const where = peer.typing
      ? `Đang nhập tại ${this.sectionLabel(peer.route)}`
      : this.sectionLabel(peer.route);
    const suffix = this.presence.followingAccountId() === peer.accountId
      ? ' · Bấm để dừng theo dõi'
      : this.presence.wouldCycleIfFollowing(peer)
        ? ' · Đang theo dõi bạn'
        : ' · Bấm để theo dõi';
    return `${peer.username} (${where})${suffix}`;
  }

  protected colorOf(colorIndex: number) {
    return collabColor(colorIndex);
  }

  protected initialsOf(username: string): string {
    return collabInitials(username);
  }

  protected sectionLabel(route: CollabSection): string {
    return SECTION_LABELS[route] ?? route;
  }
}
