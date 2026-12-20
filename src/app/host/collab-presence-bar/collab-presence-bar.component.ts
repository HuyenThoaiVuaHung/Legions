import { ConnectedPosition, OverlayModule } from '@angular/cdk/overlay';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatDividerModule } from '@angular/material/divider';
import { MatIconModule } from '@angular/material/icon';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatTooltipModule } from '@angular/material/tooltip';
import { BankAccess, BankActivityEvent, BankPresence, CollabSection } from '../../core/contracts/bank';
import { collabColor, collabInitials } from '../collab-colors';
import { CollabPresenceService } from '../collab-presence.service';

const SECTION_LABELS: Readonly<Record<CollabSection, string>> = {
  general: 'Cài đặt chung',
  kd: 'Khởi động',
  vcnv: 'Vượt chướng ngại vật',
  tt: 'Tăng tốc',
  vd: 'Về đích',
  chp: 'Câu hỏi phụ',
};

const ACCESS_LABELS: Readonly<Record<BankAccess, string>> = {
  owner: 'Chủ sở hữu',
  editor: 'Chỉnh sửa',
  viewer: 'Chỉ xem',
};

@Component({
  selector: 'app-collab-presence-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    OverlayModule,
    MatButtonModule,
    MatDividerModule,
    MatIconModule,
    MatSlideToggleModule,
    MatTooltipModule,
  ],
  templateUrl: './collab-presence-bar.component.html',
  styleUrl: './collab-presence-bar.component.scss',
})
export class CollabPresenceBarComponent {
  protected readonly presence = inject(CollabPresenceService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly open = signal(false);
  protected readonly activeTab = signal<'peers' | 'activity'>('peers');
  private readonly now = signal(Date.now());

  protected readonly positions: ConnectedPosition[] = [
    { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 8 },
    { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 8 },
  ];

  /** Remote collaborators deduplicated by accountId (most recently active tab wins). */
  protected readonly uniquePeers = computed<BankPresence[]>(() => {
    const byAccount = new Map<string, BankPresence>();
    for (const peer of this.presence.remotePeers()) {
      const prev = byAccount.get(peer.accountId);
      if (
        !prev ||
        peer.lastActiveAt > prev.lastActiveAt ||
        (peer.lastActiveAt === prev.lastActiveAt && peer.tabId.localeCompare(prev.tabId) > 0)
      ) {
        byAccount.set(peer.accountId, peer);
      }
    }
    return [...byAccount.values()].sort(
      (a, b) => b.lastActiveAt - a.lastActiveAt || b.tabId.localeCompare(a.tabId),
    );
  });

  protected readonly visibleAvatars = computed(() => this.uniquePeers().slice(0, 4));
  protected readonly overflowCount = computed(() => Math.max(0, this.uniquePeers().length - 4));
  protected readonly activities = this.presence.activities;

  constructor() {
    const timer = setInterval(() => {
      this.now.set(Date.now());
    }, 15_000);
    this.destroyRef.onDestroy(() => clearInterval(timer));
  }

  protected togglePopover(tab?: 'peers' | 'activity'): void {
    if (tab && !this.open()) {
      this.activeTab.set(tab);
      this.now.set(Date.now());
    }
    this.open.update((v) => !v);
  }

  protected close(): void {
    this.open.set(false);
  }

  protected jumpToPeer(peer: BankPresence): void {
    this.presence.jumpTo({
      route: peer.route,
      subTab: peer.subTab,
      anchorId: peer.anchorId,
      colorIndex: peer.colorIndex,
    });
    this.close();
  }

  protected jumpToActivity(event: BankActivityEvent): void {
    this.presence.jumpTo({
      route: event.route,
      subTab: event.subTab,
      anchorId: event.anchorId,
      colorIndex: event.colorIndex,
    });
    this.close();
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

  protected accessLabel(access: BankAccess): string {
    return ACCESS_LABELS[access] ?? access;
  }

  protected relativeTime(ts: number): string {
    const diffSec = Math.max(0, Math.floor((this.now() - ts) / 1000));
    if (diffSec < 15) return 'Vừa xong';
    if (diffSec < 60) return `${diffSec} giây trước`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} phút trước`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour} giờ trước`;
    return `${Math.floor(diffHour / 24)} ngày trước`;
  }
}
