/**
 * Window layout logic (pure): sizes, cascade placement, z-order, reconciliation with the daemon's sessions and the
 * conversion to/from the persisted `Layout` (main's layout.json).
 */
import type { Layout, WindowLayout } from '../../shared/ipc';
import { type Point, type Rect, type Size, type Viewport, clampZoom } from './viewport';

export interface WinState extends Rect {
  z: number;
  minimized: boolean;
  maximized: boolean;
}
export type Windows = Record<string, WinState>;

export const MIN_W = 320;
export const MIN_H = 180;
export const MAX_SIDE = 10_000;
export const DEFAULT_W = 720;
export const DEFAULT_H = 420;
/** Dot grid spacing (the canvas background uses the same value). */
export const GRID = 18;
export const CASCADE_STEP = 28;
const COORD = 1_000_000;
const MAX_Z = 1_000_000;
const MAX_PERSISTED = 1000;
/** Two windows whose corners are closer than this count as "on top of each other" for the cascade. */
const OVERLAP = 8;
const MAX_CASCADE = 64;

const bound = (v: number, min: number, max: number, fallback: number) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);

export function clampRect(r: Rect): Rect {
  return {
    x: bound(r.x, -COORD, COORD, 0),
    y: bound(r.y, -COORD, COORD, 0),
    w: Number.isFinite(r.w) ? bound(r.w, MIN_W, MAX_SIDE, DEFAULT_W) : DEFAULT_W,
    h: Number.isFinite(r.h) ? bound(r.h, MIN_H, MAX_SIDE, DEFAULT_H) : DEFAULT_H,
  };
}

export const snap = (v: number, grid = GRID): number => Math.round(v / grid) * grid || 0;

/** Bottom-right corner drag by (dw, dh), respecting the minimum size. */
export function resizeFrom(r: Rect, dw: number, dh: number): Rect {
  return { x: r.x, y: r.y, w: Math.min(MAX_SIDE, Math.max(MIN_W, r.w + dw)), h: Math.min(MAX_SIDE, Math.max(MIN_H, r.h + dh)) };
}

/**
 * A window the user drags or resizes never ends under the bottom bar. `area` is the visible canvas minus the island/dock
 * insets (world units); a window panned fully below it is left alone (the canvas is endless).
 */
export function keepAboveDock(r: Rect, area: Rect, how: 'move' | 'resize'): Rect {
  const bottom = area.y + area.h;
  if (r.y >= bottom) return r;
  if (how === 'resize') return { ...r, h: Math.max(MIN_H, Math.min(r.h, Math.floor(bottom - r.y))) };
  return { ...r, y: Math.min(r.y, Math.max(area.y, Math.floor(bottom - r.h))) };
}

/**
 * Where a new window goes: centred on `center` (world), shifted diagonally while it would cover another window.
 * With `bounds` (the visible area minus the island/dock insets, in world units) the cascade wraps back to the
 * top-left of the bounds, one step further right per wrap, instead of running off-screen.
 */
export function cascadePosition(existing: readonly Rect[], center: Point, size: Size, bounds?: Rect): Point {
  let x = snap(center.x - size.w / 2);
  let y = snap(center.y - size.h / 2);
  const fits = (px: number, py: number) => !bounds || (px + size.w <= bounds.x + bounds.w && py + size.h <= bounds.y + bounds.h);
  const top = bounds ? Math.ceil(bounds.y / GRID) * GRID : 0;
  const left = bounds ? Math.ceil(bounds.x / GRID) * GRID : 0;
  let wraps = 0;
  if (bounds && !fits(x, y)) {
    // even the centred spot does not fit (window larger than the view): use the top-left of the bounds
    x = left;
    y = top;
  }
  if (bounds) {
    x = Math.max(x, left);
    y = Math.max(y, top);
  }
  for (let i = 0; i < MAX_CASCADE; i++) {
    if (!existing.some((r) => Math.abs(r.x - x) < OVERLAP && Math.abs(r.y - y) < OVERLAP)) break;
    let nx = x + CASCADE_STEP;
    let ny = y + CASCADE_STEP;
    if (bounds && !fits(nx, ny)) {
      wraps++;
      nx = left + wraps * CASCADE_STEP;
      ny = top;
      if (!fits(nx, ny)) {
        wraps = 0;
        nx = left;
      }
    }
    x = nx;
    y = ny;
  }
  if (bounds && !fits(x, y)) {
    x = Math.max(left, Math.min(x, bounds.x + bounds.w - size.w));
    y = Math.max(top, Math.min(y, bounds.y + bounds.h - size.h));
  }
  return { x, y };
}

export const topZ = (wins: Windows): number => Object.values(wins).reduce((m, w) => Math.max(m, w.z), 0);

/** Raises `id` above every other window (renumbering z when it would pass the persisted bound). */
export function bringToFront(wins: Windows, id: string): Windows {
  const w = wins[id];
  if (!w) return wins;
  const top = topZ(wins);
  if (w.z === top && Object.values(wins).filter((o) => o.z === top).length === 1) return wins;
  if (top + 1 <= MAX_Z) return { ...wins, [id]: { ...w, z: top + 1 } };
  const order = Object.entries(wins)
    .filter(([k]) => k !== id)
    .sort((a, b) => a[1].z - b[1].z);
  const out: Windows = {};
  order.forEach(([k, v], i) => {
    out[k] = v.z === i + 1 ? v : { ...v, z: i + 1 };
  });
  out[id] = { ...w, z: order.length + 1 };
  return out;
}

/**
 * Windows for exactly `sessionIds` (in that order): known ones are kept as they are, new ones are cascaded around
 * `center` and stacked on top. Returns the same object when nothing changed.
 */
export function reconcileWindows(
  wins: Windows,
  sessionIds: readonly string[],
  center: Point,
  size: Size = { w: DEFAULT_W, h: DEFAULT_H },
  bounds?: Rect,
): Windows {
  const wanted = new Set(sessionIds);
  let changed = Object.keys(wins).some((k) => !wanted.has(k));
  const out: Windows = {};
  for (const id of sessionIds) if (wins[id]) out[id] = wins[id];
  let z = topZ(out);
  for (const id of sessionIds) {
    if (out[id]) continue;
    changed = true;
    const placed = Object.values(out).filter((w) => !w.minimized && !w.maximized);
    // a short screen gets a shorter window, not one that runs under the bottom bar
    const h = bounds ? Math.min(size.h, Math.max(MIN_H, Math.floor(bounds.h / GRID - 1) * GRID)) : size.h;
    const p = cascadePosition(placed, center, { w: size.w, h }, bounds);
    out[id] = { ...p, w: size.w, h, z: ++z, minimized: false, maximized: false };
  }
  return changed ? out : wins;
}

export function toLayout(wins: Windows, v: Viewport, extra: { mode?: 'mosaico' | 'livre'; ratio?: number; closed?: readonly string[] } = {}): Layout {
  const closed = extra.closed ?? [];
  const entries = Object.entries(wins)
    .sort((a, b) => b[1].z - a[1].z)
    .slice(0, MAX_PERSISTED);
  const windows: Record<string, WindowLayout> = {};
  for (const [id, w] of entries) {
    if (id.length === 0 || id.length > 128) continue;
    const r = clampRect(w);
    windows[id] = { ...r, z: Math.min(MAX_Z, Math.max(0, Math.round(w.z) || 0)), minimized: w.minimized, maximized: w.maximized };
  }
  return {
    version: 1,
    zoom: clampZoom(v.zoom),
    pan: { x: bound(v.x, -COORD, COORD, 0), y: bound(v.y, -COORD, COORD, 0) },
    windows,
    ...(extra.mode !== undefined ? { mode: extra.mode } : {}),
    ...(extra.ratio !== undefined && Number.isFinite(extra.ratio) ? { ratio: Math.min(0.8, Math.max(0.25, extra.ratio)) } : {}),
    ...(closed.length > 0 ? { closed: closed.filter((id) => id.length > 0 && id.length <= 128).slice(-MAX_PERSISTED) } : {}),
  };
}

export function fromLayout(layout: Layout): { windows: Windows; viewport: Viewport; closed: string[]; mode?: 'mosaico' | 'livre'; ratio?: number } {
  const windows: Windows = {};
  for (const [id, w] of Object.entries(layout.windows)) {
    windows[id] = { ...clampRect(w), z: w.z ?? 0, minimized: w.minimized ?? false, maximized: w.maximized ?? false };
  }
  return {
    windows,
    viewport: { x: layout.pan.x, y: layout.pan.y, zoom: clampZoom(layout.zoom) },
    closed: [...(layout.closed ?? [])],
    ...(layout.mode !== undefined ? { mode: layout.mode } : {}),
    ...(layout.ratio !== undefined ? { ratio: layout.ratio } : {}),
  };
}

/** The window after/before `current` in `order` (wrapping); the first (next) or last (prev) when `current` is not in it. */
export function cycleTarget(order: readonly string[], current: string | undefined, dir: 1 | -1): string | undefined {
  const n = order.length;
  if (n === 0) return undefined;
  const i = current === undefined ? -1 : order.indexOf(current);
  if (i < 0) return dir === 1 ? order[0] : order[n - 1];
  return order[(i + dir + n) % n];
}

const intersects = (a: Rect, b: Rect) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/**
 * Whether the user can see any window in `view` (the visible world rect): a maximized window always counts, a minimized
 * one never. False with windows placed outside it (a restored layout after the screen or the zoom changed).
 */
export function anyWindowVisible(wins: Windows, view: Rect): boolean {
  return Object.values(wins).some((w) => !w.minimized && (w.maximized || intersects(w, view)));
}
