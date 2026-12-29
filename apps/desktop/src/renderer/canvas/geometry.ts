import type { ExportWindow } from '@jarbas/protocol';
import { BROWSER_WIN_ID } from './browser-id';
import type { Windows } from './layout';

const MAX = 1000;
const COORD = 1_000_000;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The canvas owns the window geometry; the Tarefas dialog reads it for the exported Jarbas.canvas. */
export interface WindowGeometry {
  set(read: () => Windows): void;
  /** Shown (not minimized) windows, within the protocol's bounds. */
  get(): ExportWindow[];
}

export function createWindowGeometry(): WindowGeometry {
  let read: () => Windows = () => ({});
  return {
    set: (fn) => {
      read = fn;
    },
    get: () =>
      Object.entries(read())
        // the browser pane is not a session: the exported Jarbas.canvas only has session windows
        .filter(([id, w]) => !w.minimized && id !== BROWSER_WIN_ID && id.length > 0 && id.length <= 200)
        .slice(0, MAX)
        .map(([sessionId, w]) => ({
          sessionId,
          x: clamp(w.x, -COORD, COORD),
          y: clamp(w.y, -COORD, COORD),
          w: clamp(w.w, 50, 10_000),
          h: clamp(w.h, 50, 10_000),
        })),
  };
}
