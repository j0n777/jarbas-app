/**
 * Pan/zoom math for the canvas (pure; used by usePanZoom). A viewport maps world → screen as
 * `screen = world * zoom + (x, y)`.
 */
export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}
export interface Point {
  x: number;
  y: number;
}
export interface Size {
  w: number;
  h: number;
}
export interface Rect extends Point, Size {}
export interface Insets {
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
}

export const MIN_ZOOM = 0.4;
export const MAX_ZOOM = 2;
/** Pixels per wheel "line" (deltaMode 1) and per page (deltaMode 2). */
const LINE_PX = 33;
const PAGE_PX = 800;
/** Zoom speed per wheel pixel, and the most one event may change the zoom. */
const WHEEL_SPEED = 0.0015;
const MAX_STEP = 1.5;

export function clampZoom(z: number): number {
  if (!Number.isFinite(z)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

export const worldToScreen = (v: Viewport, p: Point): Point => ({ x: p.x * v.zoom + v.x, y: p.y * v.zoom + v.y });
export const screenToWorld = (v: Viewport, p: Point): Point => ({ x: (p.x - v.x) / v.zoom, y: (p.y - v.y) / v.zoom });

/** Zooms to `nextZoom` (clamped) keeping the world point under `at` (screen coordinates) in place. */
export function zoomAt(v: Viewport, nextZoom: number, at: Point): Viewport {
  const zoom = clampZoom(nextZoom);
  if (zoom === v.zoom) return v;
  const w = screenToWorld(v, at);
  return { x: at.x - w.x * zoom, y: at.y - w.y * zoom, zoom };
}

/** One press of the zoom buttons or keys: the next multiple of 10 % in that direction, within the limits. */
export function stepZoom(z: number, dir: 1 | -1): number {
  const tenths = Math.round(z * 1000) / 100;
  return clampZoom((dir > 0 ? Math.floor(tenths) + 1 : Math.ceil(tenths) - 1) / 10);
}

/** Multiplicative zoom factor for one wheel event (negative deltaY = zoom in). */
export function wheelZoomFactor(deltaY: number, deltaMode: number): number {
  if (!Number.isFinite(deltaY)) return 1;
  const px = deltaMode === 1 ? deltaY * LINE_PX : deltaMode === 2 ? deltaY * PAGE_PX : deltaY;
  const f = Math.exp(-px * WHEEL_SPEED);
  return Math.min(MAX_STEP, Math.max(1 / MAX_STEP, f));
}

export const panBy = (v: Viewport, dx: number, dy: number): Viewport => ({ x: v.x + dx, y: v.y + dy, zoom: v.zoom });

/** The part of the world currently on screen. */
export function visibleWorldRect(v: Viewport, screen: Size): Rect {
  const tl = screenToWorld(v, { x: 0, y: 0 });
  return { x: tl.x, y: tl.y, w: screen.w / v.zoom, h: screen.h / v.zoom };
}

/** "Ajustar tudo": a viewport showing every rect, centred in the screen minus insets, never zoomed past 1. */
export function fitRects(rects: readonly Rect[], screen: Size, padding = 48, insets: Insets = {}): Viewport {
  if (rects.length === 0) return { x: 0, y: 0, zoom: 1 };
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  const left = (insets.left ?? 0) + padding;
  const top = (insets.top ?? 0) + padding;
  const availW = Math.max(1, screen.w - left - (insets.right ?? 0) - padding);
  const availH = Math.max(1, screen.h - top - (insets.bottom ?? 0) - padding);
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const zoom = clampZoom(Math.min(1, availW / bw, availH / bh));
  const cx = left + availW / 2;
  const cy = top + availH / 2;
  return { x: cx - ((minX + maxX) / 2) * zoom, y: cy - ((minY + maxY) / 2) * zoom, zoom };
}

/**
 * Brings `rect` into view: the same viewport when it is already fully visible in the screen minus insets, else one
 * with the same zoom that centres it in that free area (used when the island focuses a window).
 */
export function revealRect(v: Viewport, rect: Rect, screen: Size, insets: Insets = {}): Viewport {
  const left = insets.left ?? 0;
  const top = insets.top ?? 0;
  const right = screen.w - (insets.right ?? 0);
  const bottom = screen.h - (insets.bottom ?? 0);
  const tl = worldToScreen(v, rect);
  const br = worldToScreen(v, { x: rect.x + rect.w, y: rect.y + rect.h });
  if (tl.x >= left && tl.y >= top && br.x <= right && br.y <= bottom) return v;
  const cx = (left + right) / 2;
  const cy = (top + bottom) / 2;
  return { x: cx - (rect.x + rect.w / 2) * v.zoom, y: cy - (rect.y + rect.h / 2) * v.zoom, zoom: v.zoom };
}
