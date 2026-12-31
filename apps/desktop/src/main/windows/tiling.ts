/**
 * Plan 3E: where the system mode's windows go (spec §2). Pure: a display's work area in, rectangles out. The
 * WindowManager applies them; the Electron facades never reach here.
 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The dock bar (spec §2: ~44 px at the top of its display). */
export const DOCK_HEIGHT = 44;
export const DOCK_MIN_WIDTH = 200;
/** Space between tiled windows, and between the dock and the first row. */
export const TILE_GAP = 8;

/**
 * 1 → centre; 2 → halves; 3–4 → 2×2; 5+ → 3 columns, as many rows as needed. On an upright display: up to 3 stacked, then
 * 2 columns (a terminal needs its width).
 */
export function gridFor(count: number, upright = false): { cols: number; rows: number } {
  if (count <= 1) return { cols: 1, rows: 1 };
  if (upright) return count <= 3 ? { cols: 1, rows: count } : { cols: 2, rows: Math.ceil(count / 2) };
  if (count === 2) return { cols: 2, rows: 1 };
  if (count <= 4) return { cols: 2, rows: 2 };
  return { cols: 3, rows: Math.ceil(count / 3) };
}

/** The area session windows may use: the work area minus the dock strip when the dock is on this display. */
export function sessionArea(workArea: Rect, dockOnThisDisplay: boolean): Rect {
  if (!dockOnThisDisplay) return { ...workArea };
  const top = DOCK_HEIGHT + TILE_GAP;
  return { x: workArea.x, y: workArea.y + top, w: workArea.w, h: Math.max(0, workArea.h - top) };
}

/** One rect per window, row by row. A single window is centred at 80% of the area. */
export function tileRects(area: Rect, count: number): Rect[] {
  if (count <= 0) return [];
  if (count === 1) {
    const w = Math.max(1, Math.floor(area.w * 0.8));
    const h = Math.max(1, Math.floor(area.h * 0.8));
    return [{ x: area.x + Math.floor((area.w - w) / 2), y: area.y + Math.floor((area.h - h) / 2), w, h }];
  }
  const { cols, rows } = gridFor(count, area.h > area.w);
  // A degenerate area (smaller than the gaps) still yields sizes Electron accepts; the cells may then overlap.
  const cellW = Math.max(1, Math.floor((area.w - TILE_GAP * (cols - 1)) / cols));
  const cellH = Math.max(1, Math.floor((area.h - TILE_GAP * (rows - 1)) / rows));
  const out: Rect[] = [];
  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    out.push({ x: area.x + col * (cellW + TILE_GAP), y: area.y + row * (cellH + TILE_GAP), w: cellW, h: cellH });
  }
  return out;
}

/** The dock: centred at the top of the work area, never wider or taller than it. */
export function dockBounds(workArea: Rect, width: number, height = DOCK_HEIGHT): Rect {
  const w = Math.min(Math.max(DOCK_MIN_WIDTH, Math.round(width)), workArea.w);
  const h = Math.min(Math.round(height), workArea.h);
  return { x: workArea.x + Math.floor((workArea.w - w) / 2), y: workArea.y, w, h };
}

/** Strict overlap (shared edges do not count). */
export function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** Shrinks `r` to fit `area`, then moves it inside. Sizes never fall below 1. */
export function clampToArea(r: Rect, area: Rect): Rect {
  const w = Math.max(1, Math.min(r.w, area.w));
  const h = Math.max(1, Math.min(r.h, area.h));
  const x = Math.min(Math.max(r.x, area.x), area.x + area.w - w);
  const y = Math.min(Math.max(r.y, area.y), area.y + area.h - h);
  return { x, y, w, h };
}
