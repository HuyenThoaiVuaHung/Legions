export interface CollabColor {
  bg: string;
  fg: string;
  soft: string;
  ring: string;
}

/**
 * 10 visually distinct, high-contrast collaborator colors tuned for both
 * dark and light Material 3 surfaces.
 */
export const COLLAB_COLORS: readonly CollabColor[] = [
  { bg: '#e11d48', fg: '#ffffff', soft: 'rgba(225, 29, 72, 0.24)', ring: '#fb7185' },   // Rose (4.70:1)
  { bg: '#2563eb', fg: '#ffffff', soft: 'rgba(37, 99, 235, 0.26)', ring: '#60a5fa' },   // Blue (5.17:1)
  { bg: '#047857', fg: '#ffffff', soft: 'rgba(5, 150, 105, 0.24)', ring: '#34d399' },   // Emerald (5.48:1)
  { bg: '#b45309', fg: '#ffffff', soft: 'rgba(217, 119, 6, 0.24)', ring: '#fbbf24' },   // Amber (5.02:1)
  { bg: '#7c3aed', fg: '#ffffff', soft: 'rgba(124, 58, 237, 0.26)', ring: '#a78bfa' },  // Violet (5.70:1)
  { bg: '#0e7490', fg: '#ffffff', soft: 'rgba(8, 145, 178, 0.24)', ring: '#22d3ee' },   // Cyan (5.36:1)
  { bg: '#c026d3', fg: '#ffffff', soft: 'rgba(192, 38, 211, 0.24)', ring: '#e879f9' },  // Fuchsia (4.71:1)
  { bg: '#c2410c', fg: '#ffffff', soft: 'rgba(234, 88, 12, 0.24)', ring: '#fb923c' },   // Orange (5.18:1)
  { bg: '#0f766e', fg: '#ffffff', soft: 'rgba(13, 148, 136, 0.24)', ring: '#2dd4bf' },  // Teal (5.47:1)
  { bg: '#4f46e5', fg: '#ffffff', soft: 'rgba(79, 70, 229, 0.26)', ring: '#818cf8' },   // Indigo (6.29:1)
];

export function collabColor(colorIndex: number): CollabColor {
  const len = COLLAB_COLORS.length;
  const idx = ((Math.trunc(Number.isFinite(colorIndex) ? colorIndex : 0) % len) + len) % len;
  return COLLAB_COLORS[idx];
}

export function collabInitials(username: string): string {
  const clean = username.trim();
  if (!clean) return '?';
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    const a = Array.from(parts[0])[0] ?? '';
    const b = Array.from(parts[1])[0] ?? '';
    return (a + b).toLocaleUpperCase('vi-VN');
  }
  return Array.from(clean).slice(0, 2).join('').toLocaleUpperCase('vi-VN');
}

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new Ctor();
  }
  return sharedAudioCtx;
}

export function playCollabChime(kind: 'join' | 'change'): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    const now = ctx.currentTime;
    const notes = kind === 'join' ? [523.25, 659.25] : [587.33, 783.99];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = now + i * 0.085;
      const end = start + 0.16;

      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(0.045, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, end);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(end + 0.01);
    });
  } catch {
    // Ignore audio playback errors (autoplay policy, unsupported browsers).
  }
}
