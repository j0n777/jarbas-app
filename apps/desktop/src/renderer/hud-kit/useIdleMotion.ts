import { type RefObject, useEffect } from 'react';

/** One step of the rings at rest. */
export const TURN_MS = 500;
/** A glint crosses the rim this often, and takes this long. */
export const GLINT_EVERY_MS = 20_000;
export const GLINT_MS = 1_200;

/**
 * The capsule's life at rest, driven by two slow timers instead of endless CSS animations: an animation that never ends
 * makes the renderer produce every frame of the display, even one that only changes a few times a second.
 */
export function useIdleMotion(root: RefObject<HTMLElement | null>, on: boolean, turnMs = TURN_MS): void {
  useEffect(() => {
    const el = root.current;
    if (!on || !el) return;
    let turn = 0;
    const spin = setInterval(() => {
      turn += 1;
      for (const r of el.querySelectorAll<SVGElement>('.ip-reactor')) r.style.setProperty('--turn', String(turn));
    }, turnMs);
    let off: ReturnType<typeof setTimeout> | undefined;
    const glint = setInterval(() => {
      el.setAttribute('data-glint', '');
      off = setTimeout(() => el.removeAttribute('data-glint'), GLINT_MS);
    }, GLINT_EVERY_MS);
    return () => {
      clearInterval(spin);
      clearInterval(glint);
      clearTimeout(off);
      el.removeAttribute('data-glint');
    };
  }, [root, on, turnMs]);
}
