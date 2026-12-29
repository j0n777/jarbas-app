import { useSyncExternalStore } from 'react';
import type { Effects3D, JarbasApi, MainToRenderer } from '../../shared/ipc';
import type { CoreQuality } from './core3d-params';
import { useReducedMotion } from './hooks';

/**
 * "Efeitos 3D" as the orb sees it. The saved value comes from main's `appearance` message (main re-sends it whenever a
 * page loads), kept in one module-level store so the orb — mounted in the dock, the canvas stage and later the HUD —
 * needs no wiring: it follows the message wherever `window.jarbas` exists, and is `ligado` where it does not.
 */
export const DEFAULT_EFFECTS3D: Effects3D = 'ligado';

/** The mode that really applies: the system's "reduce motion" turns `ligado` into `leve` (`desligado` stays off). */
export function effectiveEffects3d(saved: Effects3D, reducedMotion: boolean): Effects3D {
  return reducedMotion && saved === 'ligado' ? 'leve' : saved;
}

/** `ligado` → full quality, `leve` → light; `desligado` has no 3D at all. */
export function qualityOf(mode: Exclude<Effects3D, 'desligado'>): CoreQuality {
  return mode === 'ligado' ? 'full' : 'light';
}

let saved: Effects3D = DEFAULT_EFFECTS3D;
const subs = new Set<() => void>();

/** Applies a main → renderer message (exported for tests; `attachEffects3d` feeds it). */
export function onEffects3dMessage(msg: MainToRenderer): void {
  if (msg.type !== 'appearance' || msg.effects3d === undefined || msg.effects3d === saved) return;
  saved = msg.effects3d;
  for (const cb of subs) cb();
}

/** Follows `api`'s appearance messages (idempotent per api). Returns the unsubscribe. */
export function attachEffects3d(api: Pick<JarbasApi, 'on'>): () => void {
  return api.on(onEffects3dMessage);
}

/** Test hook: back to the default. */
export function resetEffects3d(): void {
  saved = DEFAULT_EFFECTS3D;
  for (const cb of subs) cb();
}

if (typeof window !== 'undefined' && window.jarbas) attachEffects3d(window.jarbas);

/** The saved mode (not yet adjusted for reduced motion). */
export function useSavedEffects3d(): Effects3D {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    () => saved,
    () => DEFAULT_EFFECTS3D,
  );
}

/** What the orb applies right now. */
export function useEffects3d(): Effects3D {
  const reduced = useReducedMotion();
  return effectiveEffects3d(useSavedEffects3d(), reduced);
}
