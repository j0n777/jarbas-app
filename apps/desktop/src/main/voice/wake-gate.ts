import type { Clock } from '@jarbas/voice';

/**
 * Lote B (voz): what decides which stage-1 candidates are worth a whisper run, and how the refusals are audited.
 *
 * Real use, 27/11 (the audit): 8047 `voice_wake_reject` in ~8 h (7655 no_match), each ~490 ms of whisper; 5191 of them at stage-1
 * score 0 % and 1002 at 1 % (77 % at <= 1 %). Of the 155 accepted word wakes, 47 had a score <= 1 % (the default model
 * is trained on synthetic voices: a real "Jarbas" often scores 0), so a hard score floor would break ~30 % of real wakes.
 * Hence a ladder, not a floor:
 *  - a STRONG candidate (score >= WAKE_STRONG_SCORE) always gets its check;
 *  - a WEAK one only when the clip is short (a lone "Jarbas" / "ei Jarbas": background speech is long), only outside a
 *    backoff, and its check must hear the plain word (matchesWakeWord `exact`) — and is never a one-breath command.
 */
export const WAKE_STRONG_SCORE = 0.15;
/** A weak candidate's clip: 3 s = the lead (~0.7 s) + a wake word with a short request. Longer is speech, not a call. */
export const WAKE_WEAK_MAX_CLIP_MS = 3_000;
/** Consecutive refused checks that start a pause for weak candidates; each next run of that many doubles it. */
export const WAKE_BACKOFF_AFTER = 5;
export const WAKE_BACKOFF_BASE_MS = 10_000;
export const WAKE_BACKOFF_MAX_MS = 60_000;
/** Quiet this long (no refusal) and the backoff level goes back to zero. */
export const WAKE_BACKOFF_RESET_MS = 120_000;
/** The audit row of the refusals: one per window. */
export const WAKE_REJECT_WINDOW_MS = 60_000;

export type GateVerdict = { ok: true; weak: boolean } | { ok: false; reason: 'gated_weak' | 'gated_backoff' };

export class WakeCandidateGate {
  readonly #now: () => number;
  #streak = 0;
  #level = 0;
  #pausedUntil = 0;
  #lastRefusalAt = Number.NEGATIVE_INFINITY;

  constructor(now: () => number) {
    this.#now = now;
  }

  /** `score` 0..1 (stage 1's best over the segment), `clipMs` the candidate's audio. */
  admit(score: number, clipMs: number): GateVerdict {
    if (Number.isFinite(score) && score >= WAKE_STRONG_SCORE) return { ok: true, weak: false };
    if (clipMs > WAKE_WEAK_MAX_CLIP_MS) return { ok: false, reason: 'gated_weak' };
    if (this.#now() < this.#pausedUntil) return { ok: false, reason: 'gated_backoff' };
    return { ok: true, weak: true };
  }

  /** The outcome of a check that ran: a refusal counts toward the pause, a pass clears everything. */
  result(ok: boolean): void {
    const t = this.#now();
    if (ok) {
      this.#streak = 0;
      this.#level = 0;
      this.#pausedUntil = 0;
      return;
    }
    if (t - this.#lastRefusalAt > WAKE_BACKOFF_RESET_MS) this.#level = 0;
    this.#lastRefusalAt = t;
    if (++this.#streak < WAKE_BACKOFF_AFTER) return;
    this.#streak = 0;
    this.#pausedUntil = t + Math.min(WAKE_BACKOFF_MAX_MS, WAKE_BACKOFF_BASE_MS * 2 ** this.#level);
    this.#level++;
  }
}

export interface RejectCounts {
  windowMs: number;
  no_match: number;
  timeout: number;
  error: number;
  busy: number;
  gated_weak: number;
  gated_backoff: number;
  verifyMs: number;
  maxScore: number;
}
export type RejectReason = 'no_match' | 'timeout' | 'error' | 'busy' | 'gated_weak' | 'gated_backoff';

/** Counts the refusals and emits ONE row per window (the first refusal opens it): reasons, total check time, best score. Never text. */
export class WakeRejectAggregator {
  #open: { at: number; c: RejectCounts; cancel: () => void } | undefined;

  constructor(
    private readonly clock: Clock,
    private readonly emit: (row: RejectCounts) => void,
    private readonly windowMs = WAKE_REJECT_WINDOW_MS,
  ) {}

  add(reason: RejectReason, verifyMs: number, scorePct: number): void {
    if (!this.#open) {
      const c: RejectCounts = { windowMs: 0, no_match: 0, timeout: 0, error: 0, busy: 0, gated_weak: 0, gated_backoff: 0, verifyMs: 0, maxScore: 0 };
      this.#open = { at: this.clock.now(), c, cancel: this.clock.setTimeout(() => this.flush(), this.windowMs) };
    }
    const c = this.#open.c;
    c[reason]++;
    c.verifyMs += Math.max(0, Math.round(verifyMs));
    c.maxScore = Math.max(c.maxScore, Math.min(100, Math.max(0, Math.round(scorePct))));
  }

  /** Emits what is counted (a window closing, or the service closing). */
  flush(): void {
    const o = this.#open;
    if (!o) return;
    this.#open = undefined;
    o.cancel();
    this.emit({ ...o.c, windowMs: Math.min(3_600_000, Math.max(0, Math.round(this.clock.now() - o.at))) });
  }
}
