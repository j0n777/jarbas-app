/**
 * Pure helpers of the Orb (the reactor that is also the panel): voice state → visual state, the one text line, the
 * spectrum's bar heights and the idle-collapse rule. No React, no DOM: everything here runs under vitest.
 */
import type { CaptionLine, ReactorState } from '../dock/model';
import { pendingCardRows } from '../pages/hud/model';
import type { UiState } from '../state/types';

/** The orb is a small idle dot until something happens; it expands while active and collapses again after this long. */
export const ORB_IDLE_MS = 4000;
/** Bars around the ring. Few and fat is cheaper to animate than many thin ones, and reads as a spectrum all the same. */
export const ORB_BARS = 40;

/** The tiny glyph that says the state (no label text): motion and colour carry the rest. */
export type OrbGlyph = 'none' | 'mic' | 'dots' | 'wave' | 'alert';

export interface OrbVisual {
  /** Expanded (reactor + spectrum + text) or the small idle orb. */
  expanded: boolean;
  glyph: OrbGlyph;
  /**
   * How the spectrum is driven: `live` — a mic level reached the renderer; `voice` — the mic is open but no level is
   * available (bars follow the transcript's activity); `reply` — Jarbas is speaking (a voice-shaped envelope, the
   * player's level is not exposed to the renderer); `off` — flat ring.
   */
  spectrum: 'live' | 'voice' | 'reply' | 'off';
}

const GLYPH: Record<ReactorState, OrbGlyph> = { idle: 'none', listening: 'mic', thinking: 'dots', speaking: 'wave', error: 'alert' };

/**
 * `active`: the orb is expanded right now (state ≠ idle, or an error that is still fresh); the presence hook adds the
 * 4 s grace on top of it. `hasLevel`: a mic level is arriving.
 */
export function orbVisual(state: ReactorState, o: { active: boolean; hasLevel?: boolean }): OrbVisual {
  const spectrum: OrbVisual['spectrum'] = state === 'listening' ? (o.hasLevel ? 'live' : 'voice') : state === 'speaking' ? 'reply' : 'off';
  return { expanded: o.active, glyph: GLYPH[state], spectrum };
}

/** Whether a card waits for a click (a Jarbas request or a Claude permission): the same condition that turns the HUD's core amber. */
export function orbConfirm(state: Pick<UiState, 'approvals' | 'permissionCards'>, now: number): boolean {
  return pendingCardRows(state, now).count > 0;
}

/** The small orb's look: amber while a card waits, except an error, which stays red (the HUD core's precedence). */
export function orbMiniState(state: ReactorState, confirm: boolean): ReactorState | 'confirm' {
  return state === 'error' ? 'error' : confirm ? 'confirm' : state;
}

/** What counts as "something is happening" for the orb (an error only while it is fresh, like the dock's stage). */
export function orbActive(state: ReactorState, errorFresh: boolean): boolean {
  return state === 'listening' || state === 'thinking' || state === 'speaking' || (state === 'error' && errorFresh);
}

/**
 * The one text area. While listening: the corrected part (`heard`) followed by the live provisional text
 * (`partialText`, else the `partial` the voice state carries today). While thinking: what the user said, dimmed. While
 * speaking: the reply. The state word itself ("pensando…") is never text: it is the glyph and the motion.
 */
export interface OrbText {
  kind: 'none' | 'user' | 'jarbas' | 'notice' | 'error';
  text: string;
  /** The provisional tail (grey italic), only for `user`. */
  partial?: string;
}

export function orbText(line: CaptionLine, state: ReactorState): OrbText {
  switch (line.who) {
    case 'none':
      return { kind: 'none', text: '' };
    case 'user': {
      // while the user is talking the line is live; while the brain thinks it is a quiet echo of what was heard
      const base: OrbText = { kind: 'user', text: line.text };
      return state === 'listening' && line.partial ? { ...base, partial: line.partial } : base;
    }
    case 'jarbas':
      return { kind: 'jarbas', text: line.text };
    case 'notice':
      return { kind: 'notice', text: line.text };
    case 'error':
      return { kind: 'error', text: line.text };
  }
}

/** The renderer-side voice fields the orb reads. `partialText` / `level` come from the voice team (optional). */
export interface OrbVoiceInput {
  heard?: string;
  partial?: string;
  partialText?: string;
  /** Mic level, 0 (silence) … 1 (loud), when the voice service forwards one. */
  level?: number;
}

/** `partialText` (the new live field) wins over today's `partial`; blank strings count as absent. */
export function livePartial(v: OrbVoiceInput): string | undefined {
  const t = v.partialText?.trim() ? v.partialText : v.partial?.trim() ? v.partial : undefined;
  return t;
}

/** dBFS → 0…1 for the bars: −60 dB (room noise) is 0, −10 dB (loud speech) is 1; the curve is mildly expanded. */
export function levelFromDb(db: number): number {
  if (!Number.isFinite(db)) return 0;
  const x = Math.min(1, Math.max(0, (db + 60) / 50));
  return Math.pow(x, 1.4);
}

/**
 * Bar heights (0…1) at time `t` (seconds). `energy` (0…1) is the loudness: the live level, or an impulse the caller
 * derives from the transcript growing. The shape is a few travelling sine waves so neighbours move together (a
 * spectrum, not noise), mirrored left-right so the ring looks symmetric like a voice print. Deterministic in (t, energy).
 */
export function spectrumBars(count: number, energy: number, t: number): number[] {
  const e = Math.min(1, Math.max(0, energy));
  const out: number[] = new Array(count);
  const half = count / 2;
  for (let i = 0; i < count; i++) {
    const k = i < half ? i : count - 1 - i; // mirrored
    const x = k / half; // 0 (top) … 1 (bottom)
    const wave = 0.5 + 0.5 * Math.sin(k * 0.9 + t * 7.3) * Math.cos(k * 0.35 - t * 4.1);
    const body = 1 - 0.55 * x; // lower bands (the "bass") carry more of the energy, like speech
    out[i] = Math.min(1, 0.06 + e * (0.25 + 0.75 * wave) * body);
  }
  return out;
}

/** Energy of the voice-shaped envelope while Jarbas speaks (no player level reaches the renderer). */
export function replyEnergy(t: number): number {
  return 0.42 + 0.3 * Math.sin(t * 5.1) * Math.sin(t * 1.7 + 1.3) + 0.12 * Math.sin(t * 11.3);
}

/**
 * Smooth the displayed energy toward the target: fast attack, slow release, so a syllable "punches" and then fades —
 * the thing that makes a spectrum feel alive. `dt` in seconds.
 */
export function followEnergy(current: number, target: number, dt: number): number {
  const rate = target > current ? 28 : 5.5; // per second
  const k = 1 - Math.exp(-rate * Math.max(0, dt));
  return current + (target - current) * k;
}

/**
 * The impulse the transcript's growth gives while no mic level is available: each time the text gets longer (a word
 * arrived) the energy jumps; otherwise it keeps what it had (the caller decays it with followEnergy).
 */
export function transcriptImpulse(prevLen: number, nextLen: number): number {
  if (nextLen <= prevLen) return 0;
  return Math.min(1, 0.55 + Math.min(12, nextLen - prevLen) * 0.04);
}
