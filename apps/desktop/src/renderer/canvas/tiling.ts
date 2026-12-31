/**
 * Automatic tiling ("mosaico", Hyprland/i3-like), pure: 1 window fills the area, 2 sit side by side, 3+ use a master
 * column on the left and a stack of equal heights on the right. In an upright area (taller than wide) everything is
 * stacked instead: the master on top at full width, the others under it. Minimum sizes win over the area (windows then
 * overflow it) so a tiny screen never produces negative or NaN sizes.
 */
import { MIN_H, MIN_W, type Windows } from './layout';
import type { Rect } from './viewport';

export type LayoutMode = 'mosaico' | 'livre';
export const DEFAULT_MODE: LayoutMode = 'mosaico';
export const TILE_GAP = 12;
export const MIN_RATIO = 0.25;
export const MAX_RATIO = 0.8;

const finite = (n: number, fallback: number) => (Number.isFinite(n) ? n : fallback);

/** The master's share of the width: 0.5 for two windows, 0.6 for three or more. */
export const defaultRatio = (count: number): number => (count <= 2 ? 0.5 : 0.6);

export function clampRatio(r: number, count = 3): number {
  return Number.isFinite(r) ? Math.min(MAX_RATIO, Math.max(MIN_RATIO, r)) : defaultRatio(count);
}

/** The usable width for the master + stack (area minus the outer gaps and the gap between the columns). */
const columnsWidth = (area: Rect, gap: number) => Math.max(0, finite(area.w, 0) - gap * 3);

/** The master ratio a master of width `masterW` stands for (inverse of the layout; clamped). */
export function ratioFromMasterWidth(masterW: number, area: Rect, gap = TILE_GAP): number {
  const total = columnsWidth(area, gap);
  return total > 0 ? clampRatio(masterW / total) : defaultRatio(3);
}

const upright = (area: Rect) => finite(area.h, 0) > finite(area.w, 0);

/** The master ratio after the master was resized: its width in a wide area, its height in an upright one. */
export function ratioFromMaster(size: { w: number; h: number }, area: Rect, gap = TILE_GAP): number {
  if (!upright(area)) return ratioFromMasterWidth(size.w, area, gap);
  return clampRatio(size.h / (finite(area.h, 0) - gap * 3));
}

/** The rect of every id (first id = master) inside `area`. `ratio` applies from two windows up. */
export function tileLayout(ids: readonly string[], area: Rect, ratio?: number, gap = TILE_GAP): Record<string, Rect> {
  const n = ids.length;
  const out: Record<string, Rect> = {};
  if (n === 0) return out;
  const x0 = finite(area.x, 0) + gap;
  const y0 = finite(area.y, 0) + gap;
  const h = Math.max(0, finite(area.h, 0) - gap * 2);
  if (n === 1) {
    out[ids[0]!] = { x: Math.round(x0), y: Math.round(y0), w: Math.max(MIN_W, Math.round(Math.max(0, finite(area.w, 0) - gap * 2))), h: Math.max(MIN_H, Math.round(h)) };
    return out;
  }
  if (upright(area)) return tileUpright(ids, x0, y0, Math.max(0, finite(area.w, 0) - gap * 2), h, ratio === undefined ? 0.5 : clampRatio(ratio, n), gap);
  const r = ratio === undefined ? defaultRatio(n) : clampRatio(ratio, n);
  const masterW = Math.max(MIN_W, Math.round(columnsWidth(area, gap) * r));
  const stackW = Math.max(MIN_W, Math.round(columnsWidth(area, gap) * (1 - r)));
  const stackX = x0 + masterW + gap;
  out[ids[0]!] = { x: Math.round(x0), y: Math.round(y0), w: masterW, h: Math.max(MIN_H, Math.round(h)) };
  // The stack splits into columns when its windows would not fit one column at MIN_H, as many as fit at MIN_W; only
  // past that do windows overflow the bottom.
  const k = n - 1;
  const fitRows = Math.max(1, Math.floor((h + gap) / (MIN_H + gap)));
  const fitCols = Math.max(1, Math.floor((stackW + gap) / (MIN_W + gap)));
  const perCol = Math.ceil(k / Math.min(fitCols, Math.ceil(k / fitRows)));
  const cols = Math.ceil(k / perCol);
  const colW = Math.max(MIN_W, Math.floor((stackW - gap * (cols - 1)) / cols));
  ids.slice(1).forEach((id, i) => {
    const c = Math.floor(i / perCol);
    const inCol = c < cols - 1 ? perCol : k - perCol * (cols - 1);
    const cellH = Math.max(MIN_H, Math.floor((h - gap * (inCol - 1)) / inCol));
    const row = i - c * perCol;
    out[id] = { x: Math.round(stackX + c * (colW + gap)), y: Math.round(y0 + row * (cellH + gap)), w: colW, h: cellH };
  });
  return out;
}

/** Two or more windows in an upright area: the master on top, the others in one column under it (more columns when they do not fit at MIN_H). */
function tileUpright(ids: readonly string[], x0: number, y0: number, w: number, h: number, r: number, gap: number): Record<string, Rect> {
  const masterH = Math.max(MIN_H, Math.round((h - gap) * r));
  const out: Record<string, Rect> = { [ids[0]!]: { x: Math.round(x0), y: Math.round(y0), w: Math.max(MIN_W, Math.round(w)), h: masterH } };
  const k = ids.length - 1;
  const restY = y0 + masterH + gap;
  const restH = Math.max(0, h - masterH - gap);
  const fitRows = Math.max(1, Math.floor((restH + gap) / (MIN_H + gap)));
  const fitCols = Math.max(1, Math.floor((w + gap) / (MIN_W + gap)));
  const cols = Math.min(fitCols, Math.ceil(k / fitRows));
  const rows = Math.ceil(k / cols);
  const cellH = Math.max(MIN_H, Math.floor((restH - gap * (rows - 1)) / rows));
  ids.slice(1).forEach((id, i) => {
    const row = Math.floor(i / cols);
    // a last row with fewer windows shares the whole width
    const inRow = row < rows - 1 ? cols : k - cols * (rows - 1);
    const cellW = Math.max(MIN_W, Math.floor((w - gap * (inRow - 1)) / inRow));
    out[id] = { x: Math.round(x0 + (i - row * cols) * (cellW + gap)), y: Math.round(restY + row * (cellH + gap)), w: cellW, h: cellH };
  });
  return out;
}

/**
 * Tiling order: `ids` as given (creation order), except that the shown windows of one task stay adjacent (they are
 * pulled next to the first of them), so a task's windows tile as a block.
 */
export function tileOrder(ids: readonly string[], taskGroups: readonly (readonly string[])[]): string[] {
  const placed = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (placed.has(id)) continue;
    const group = taskGroups.find((g) => g.includes(id));
    const members = group ? ids.filter((x) => group.includes(x) && !placed.has(x)) : [id];
    for (const m of members) {
      placed.add(m);
      out.push(m);
    }
  }
  return out;
}

/** `wins` with the windows in `order` moved/resized to their tiles; the same object when nothing changes. */
export function applyTiling(wins: Windows, order: readonly string[], area: Rect, ratio?: number, gap = TILE_GAP): Windows {
  const ids = order.filter((id) => wins[id] && !wins[id]!.minimized && !wins[id]!.maximized);
  const tiles = tileLayout(ids, area, ratio, gap);
  let out = wins;
  for (const id of ids) {
    const t = tiles[id]!;
    const w = wins[id]!;
    if (w.x === t.x && w.y === t.y && w.w === t.w && w.h === t.h) continue;
    if (out === wins) out = { ...wins };
    out[id] = { ...w, ...t };
  }
  return out;
}
