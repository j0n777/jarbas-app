import { describe, expect, it } from 'vitest';
import type { Clock } from '@jarbas/voice';
import {
  WAKE_BACKOFF_AFTER,
  WAKE_BACKOFF_BASE_MS,
  WAKE_BACKOFF_MAX_MS,
  WAKE_BACKOFF_RESET_MS,
  WAKE_REJECT_WINDOW_MS,
  WAKE_STRONG_SCORE,
  WAKE_WEAK_MAX_CLIP_MS,
  WakeCandidateGate,
  WakeRejectAggregator,
  type RejectCounts,
} from '../../src/main/voice/wake-gate';

class Clk implements Clock {
  t = 1_000_000;
  timers: { at: number; fn: () => void }[] = [];
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): () => void {
    const e = { at: this.t + ms, fn };
    this.timers.push(e);
    return () => void (this.timers = this.timers.filter((x) => x !== e));
  }
  advance(ms: number): void {
    this.t += ms;
    for (const e of this.timers.filter((x) => x.at <= this.t)) {
      this.timers = this.timers.filter((x) => x !== e);
      e.fn();
    }
  }
}

const SHORT = 1_600;
const refuse = (g: WakeCandidateGate, n: number) => {
  for (let i = 0; i < n; i++) g.result(false);
};

describe('WakeCandidateGate: which stage-1 candidates get a whisper check', () => {
  // the 27/11 audit: 6193 of 8047 refusals (77 %) were at stage-1 score <= 1 %, while 47 of 155 real wakes were too
  it('a strong score always passes, even long and during a backoff', () => {
    const clk = new Clk();
    const g = new WakeCandidateGate(() => clk.now());
    refuse(g, WAKE_BACKOFF_AFTER);
    expect(g.admit(WAKE_STRONG_SCORE, 7_000)).toEqual({ ok: true, weak: false });
    expect(g.admit(0.9, SHORT)).toEqual({ ok: true, weak: false });
  });

  it('a weak score (0 %, 1 %, 14 %) passes only for a short clip, flagged weak', () => {
    const g = new WakeCandidateGate(() => 0);
    for (const s of [0, 0.01, 0.14]) {
      expect(g.admit(s, SHORT)).toEqual({ ok: true, weak: true });
      expect(g.admit(s, WAKE_WEAK_MAX_CLIP_MS)).toEqual({ ok: true, weak: true });
      expect(g.admit(s, WAKE_WEAK_MAX_CLIP_MS + 1)).toEqual({ ok: false, reason: 'gated_weak' });
    }
    expect(g.admit(Number.NaN, SHORT)).toEqual({ ok: true, weak: true });
  });

  it('5 refusals pause the weak candidates 10 s; the next 5 pause 20 s, then 40, then 60 s at most', () => {
    const clk = new Clk();
    const g = new WakeCandidateGate(() => clk.now());
    refuse(g, WAKE_BACKOFF_AFTER - 1);
    expect(g.admit(0, SHORT).ok).toBe(true);
    g.result(false);
    expect(g.admit(0, SHORT)).toEqual({ ok: false, reason: 'gated_backoff' });
    clk.advance(WAKE_BACKOFF_BASE_MS - 1);
    expect(g.admit(0, SHORT).ok).toBe(false);
    clk.advance(1);
    expect(g.admit(0, SHORT).ok).toBe(true);
    // background speech goes on: the second run of refusals doubles the pause
    refuse(g, WAKE_BACKOFF_AFTER);
    clk.advance(2 * WAKE_BACKOFF_BASE_MS - 1);
    expect(g.admit(0, SHORT).ok).toBe(false);
    clk.advance(1);
    expect(g.admit(0, SHORT).ok).toBe(true);
    refuse(g, WAKE_BACKOFF_AFTER);
    clk.advance(4 * WAKE_BACKOFF_BASE_MS);
    expect(g.admit(0, SHORT).ok).toBe(true);
    refuse(g, WAKE_BACKOFF_AFTER);
    clk.advance(WAKE_BACKOFF_MAX_MS - 1);
    expect(g.admit(0, SHORT).ok).toBe(false);
    clk.advance(1);
    expect(g.admit(0, SHORT).ok).toBe(true);
  });

  it('a verified wake clears the streak and the pause; a quiet spell resets the level', () => {
    const clk = new Clk();
    const g = new WakeCandidateGate(() => clk.now());
    refuse(g, WAKE_BACKOFF_AFTER - 1);
    g.result(true);
    g.result(false);
    expect(g.admit(0, SHORT).ok).toBe(true); // the streak restarted: one refusal only
    refuse(g, WAKE_BACKOFF_AFTER);
    expect(g.admit(0, SHORT).ok).toBe(false);
    g.result(true);
    expect(g.admit(0, SHORT).ok).toBe(true);
    // level back to zero after WAKE_BACKOFF_RESET_MS without a refusal: the pause is 10 s again, not 20
    refuse(g, WAKE_BACKOFF_AFTER);
    clk.advance(WAKE_BACKOFF_BASE_MS);
    clk.advance(WAKE_BACKOFF_RESET_MS);
    refuse(g, WAKE_BACKOFF_AFTER);
    clk.advance(WAKE_BACKOFF_BASE_MS);
    expect(g.admit(0, SHORT).ok).toBe(true);
  });
});

describe('WakeRejectAggregator: one audit row per minute, counts only', () => {
  it('counts by reason in one window and emits once at the end of the minute', () => {
    const clk = new Clk();
    const rows: RejectCounts[] = [];
    const a = new WakeRejectAggregator(clk, (r) => rows.push(r));
    for (let i = 0; i < 1000; i++) a.add(i % 2 ? 'no_match' : 'gated_weak', i % 2 ? 490 : 0, i % 2 ? 0 : 1);
    a.add('busy', 0, 7);
    a.add('timeout', 1_200, 33);
    clk.advance(WAKE_REJECT_WINDOW_MS - 1);
    expect(rows).toEqual([]);
    clk.advance(1);
    expect(rows).toEqual([{ windowMs: WAKE_REJECT_WINDOW_MS, no_match: 500, gated_weak: 500, gated_backoff: 0, busy: 1, timeout: 1, error: 0, verifyMs: 500 * 490 + 1_200, maxScore: 33 }]);
    // the next refusal opens a new window
    a.add('error', 5, 0);
    clk.advance(WAKE_REJECT_WINDOW_MS);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ error: 1, no_match: 0 });
  });

  it('flush emits the open window early (service closing) and an empty one emits nothing', () => {
    const clk = new Clk();
    const rows: RejectCounts[] = [];
    const a = new WakeRejectAggregator(clk, (r) => rows.push(r));
    a.flush();
    expect(rows).toEqual([]);
    a.add('no_match', 100, 2);
    clk.advance(5_000);
    a.flush();
    expect(rows).toEqual([expect.objectContaining({ windowMs: 5_000, no_match: 1 })]);
    clk.advance(WAKE_REJECT_WINDOW_MS);
    expect(rows).toHaveLength(1);
  });
});
