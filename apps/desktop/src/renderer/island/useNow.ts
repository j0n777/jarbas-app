import { useEffect, useState } from 'react';

/** How often a time-dependent view (countdowns, expiries, feedback that has to go away) re-reads the clock. */
export const TICK_MS = 1000;

/**
 * The current time, re-read every TICK_MS only while `timed(now)` says something on screen depends on it (no idle
 * re-renders otherwise). Shared by the island and the Memórias dialog.
 */
export function useNow(timed: (now: number) => boolean, clock: () => number, nextTick?: (now: number) => number | undefined): number {
  const [now, setNow] = useState(clock);
  const ticking = timed(now);
  useEffect(() => {
    if (!ticking) return;
    setNow(clock());
    const t = setInterval(() => setNow(clock()), TICK_MS);
    return () => clearInterval(t);
  }, [ticking, clock]);
  // Nothing counts seconds yet: one timer to the moment `nextTick` names, never more than a minute away (a timer does not
  // advance while the machine sleeps).
  const next = ticking ? undefined : nextTick?.(now);
  useEffect(() => {
    if (next === undefined) return;
    const t = setTimeout(() => setNow(clock()), Math.min(Math.max(0, next - clock()), 60_000));
    return () => clearTimeout(t);
  }, [next, now, clock]);
  return now;
}
