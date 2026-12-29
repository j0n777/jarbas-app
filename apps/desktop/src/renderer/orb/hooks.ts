import { type RefObject, useEffect, useRef, useState } from 'react';
import { ORB_BARS, ORB_IDLE_MS, type OrbVisual, followEnergy, replyEnergy, spectrumBars, transcriptImpulse } from './model';

/** Expanded while `active`, and for `idleMs` after it stops (one timeout, no polling); collapsed to the small orb after. */
export function useOrbPresence(active: boolean, idleMs = ORB_IDLE_MS): boolean {
  const [expanded, setExpanded] = useState(active);
  useEffect(() => {
    if (active) {
      setExpanded(true);
      return;
    }
    const t = setTimeout(() => setExpanded(false), idleMs);
    return () => clearTimeout(t);
  }, [active, idleMs]);
  return expanded || active;
}

const reducedQuery = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : undefined);

/** `prefers-reduced-motion: reduce`, re-read when the setting changes. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => reducedQuery()?.matches ?? false);
  useEffect(() => {
    const m = reducedQuery();
    if (!m) return;
    const on = () => setReduced(m.matches);
    m.addEventListener?.('change', on);
    return () => m.removeEventListener?.('change', on);
  }, []);
  return reduced;
}

export interface SpectrumInput {
  mode: OrbVisual['spectrum'];
  /** 0…1 mic level when one is arriving. */
  level: number | undefined;
  /** Length of the live transcript (the impulse source while no level is available). */
  textLength: number;
}

/** Frames are written at most this often (a spectrum does not need 60 Hz). */
const MIN_FRAME_S = 1 / 40;

/**
 * Drives the spectrum bars of one ring: a single rAF loop writing `transform: scaleY()` (compositor-only, no layout).
 * The loop exists only while the mode is not `off`, the page is visible and motion is allowed; otherwise nothing is
 * scheduled at all — an idle or hidden orb costs zero frames.
 */
export function useSpectrum(bars: RefObject<(SVGRectElement | null)[]>, input: SpectrumInput, reduced: boolean): void {
  const inputRef = useRef(input);
  inputRef.current = input;
  const last = useRef({ len: input.textLength, impulse: 0 });

  // a longer transcript is a word that arrived: kick the energy (used only while no real mic level is available)
  useEffect(() => {
    const l = last.current;
    const kick = transcriptImpulse(l.len, input.textLength);
    if (kick > 0) l.impulse = Math.max(l.impulse, kick);
    l.len = input.textLength;
  }, [input.textLength]);

  const mode = input.mode;
  useEffect(() => {
    const write = (heights: readonly number[]) => {
      const els = bars.current;
      for (let i = 0; i < ORB_BARS; i++) {
        const el = els[i];
        if (el) el.style.transform = `scaleY(${heights[i]!.toFixed(3)})`;
      }
    };
    if (mode === 'off' || reduced) {
      // a still ring: faint when nothing is happening, a little taller when the mic is open or Jarbas speaks
      write(new Array<number>(ORB_BARS).fill(mode === 'off' ? 0.06 : 0.22));
      return;
    }
    let raf = 0;
    let prev = performance.now();
    let energy = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const dt = (now - prev) / 1000;
      if (dt < MIN_FRAME_S) return;
      prev = now;
      const { mode: m, level } = inputRef.current;
      const l = last.current;
      let target: number;
      if (m === 'live' && level !== undefined) target = level;
      else if (m === 'reply') target = replyEnergy(now / 1000);
      else {
        // no mic level: a low breath so it visibly listens, plus the words' impulses decaying
        l.impulse *= Math.exp(-dt * 3.2);
        target = 0.16 + 0.1 * Math.sin(now / 420) + l.impulse * 0.8;
      }
      energy = followEnergy(energy, Math.max(0, target), dt);
      write(spectrumBars(ORB_BARS, energy, now / 1000));
    };
    const start = () => {
      if (raf || document.visibilityState === 'hidden') return;
      prev = performance.now();
      raf = requestAnimationFrame(tick);
    };
    const stop = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };
    const onVisibility = () => (document.visibilityState === 'hidden' ? stop() : start());
    document.addEventListener('visibilitychange', onVisibility);
    start();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
  }, [mode, reduced, bars]);
}
