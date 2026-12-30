import type { Rect } from './tiling';
import type { WindowLike } from './window-manager';

/*
 * Island mode ("recolhido"): every Jarbas window is put away and only a small pill stays at the top of the screen. The
 * pure parts: where the island window goes, and the bookkeeping that keeps a hidden window hidden until restored.
 */

/** The window's fixed width: it never changes, so growing and shrinking never moves the pill sideways. */
export const ISLAND_W = 460;
/** The window's height for every state but a tall card (the pill animates inside it). */
export const ISLAND_BASE_H = 120;
/** A card never takes more than this share of the display. */
const ISLAND_MAX_SHARE = 0.8;

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

/** The island window on this work area: at its top, centred on `center` (a share of the width, 0.5 by default). */
export function islandBounds(workArea: Rect, contentHeight: number, center = 0.5): Rect {
  const w = Math.min(ISLAND_W, workArea.w);
  const h = clamp(Math.ceil(contentHeight), ISLAND_BASE_H, Math.floor(workArea.h * ISLAND_MAX_SHARE));
  const x = clamp(Math.round(workArea.x + workArea.w * center - w / 2), workArea.x, workArea.x + workArea.w - w);
  return { x, y: workArea.y, w, h };
}

/** A horizontal drag of `dx` px: the new window (clamped to the display) and the center to remember. */
export function dragIsland(workArea: Rect, bounds: Rect, dx: number): { bounds: Rect; center: number } {
  const x = clamp(Math.round(bounds.x + dx), workArea.x, workArea.x + workArea.w - bounds.w);
  return { bounds: { ...bounds, x, y: workArea.y }, center: (x + bounds.w / 2 - workArea.x) / Math.max(1, workArea.w) };
}

export interface CollapseGate {
  collapsed(): boolean;
  /** The windows to bring back on restore: what was visible at the collapse, plus what asked to show since. */
  held: Set<WindowLike>;
}

/**
 * While collapsed nothing may put a window on screen or take the keyboard: a show is only remembered, a hide forgets it,
 * and the rest (focus, raise, flash, minimize, restore) is dropped. The methods are replaced on the object itself, so
 * its identity (the factory's native window map) is kept. Returns nothing: outside island mode the window is as before.
 */
export function gateWindow(w: WindowLike, gate: CollapseGate): void {
  const show = w.show.bind(w);
  const showInactive = w.showInactive.bind(w);
  const hide = w.hide.bind(w);
  const isVisible = w.isVisible.bind(w);
  const hold = (real: () => void) => () => {
    if (gate.collapsed()) gate.held.add(w);
    else real();
  };
  w.show = hold(show);
  w.showInactive = hold(showInactive);
  w.hide = () => {
    gate.held.delete(w);
    hide();
  };
  // a held window counts as visible: its owner neither shows it again nor forgets to hide it
  w.isVisible = () => isVisible() || gate.held.has(w);
  for (const name of ['focus', 'moveTop', 'minimize', 'restore'] as const) {
    const real = w[name].bind(w);
    w[name] = () => {
      if (!gate.collapsed()) real();
    };
  }
  const flash = w.flashFrame.bind(w);
  w.flashFrame = (on) => {
    if (!gate.collapsed() || !on) flash(on);
  };
}
