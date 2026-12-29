import { describe, expect, it } from 'vitest';
import {
  MAX_ZOOM,
  MIN_ZOOM,
  clampZoom,
  fitRects,
  panBy,
  screenToWorld,
  visibleWorldRect,
  wheelZoomFactor,
  worldToScreen,
  zoomAt,
} from '../../src/renderer/canvas/viewport';

const close = (a: number, b: number) => expect(a).toBeCloseTo(b, 6);

describe('viewport math', () => {
  it('clamps zoom to 0.4–2 and repairs non-finite values', () => {
    expect(MIN_ZOOM).toBe(0.4);
    expect(MAX_ZOOM).toBe(2);
    expect(clampZoom(0.1)).toBe(0.4);
    expect(clampZoom(9)).toBe(2);
    expect(clampZoom(1.3)).toBe(1.3);
    expect(clampZoom(Number.NaN)).toBe(1);
  });

  it('converts between screen and world coordinates', () => {
    const v = { x: 100, y: 50, zoom: 2 };
    expect(worldToScreen(v, { x: 10, y: 20 })).toEqual({ x: 120, y: 90 });
    expect(screenToWorld(v, { x: 120, y: 90 })).toEqual({ x: 10, y: 20 });
  });

  it('zoomAt keeps the world point under the cursor fixed', () => {
    const v = { x: 30, y: -40, zoom: 1 };
    const cursor = { x: 400, y: 300 };
    const before = screenToWorld(v, cursor);
    const z = zoomAt(v, 1.7, cursor);
    expect(z.zoom).toBe(1.7);
    const after = screenToWorld(z, cursor);
    close(after.x, before.x);
    close(after.y, before.y);
  });

  it('zoomAt clamps and still keeps the cursor point fixed', () => {
    const v = { x: 0, y: 0, zoom: 1.5 };
    const cursor = { x: 200, y: 100 };
    const before = screenToWorld(v, cursor);
    const z = zoomAt(v, 10, cursor);
    expect(z.zoom).toBe(2);
    const after = screenToWorld(z, cursor);
    close(after.x, before.x);
    close(after.y, before.y);
    expect(zoomAt({ x: 0, y: 0, zoom: 0.4 }, 0.1, cursor)).toEqual({ x: 0, y: 0, zoom: 0.4 });
  });

  it('wheel zoom: scrolling up zooms in, down zooms out, line mode scaled', () => {
    expect(wheelZoomFactor(-100, 0)).toBeGreaterThan(1);
    expect(wheelZoomFactor(100, 0)).toBeLessThan(1);
    close(wheelZoomFactor(100, 0) * wheelZoomFactor(-100, 0), 1);
    expect(wheelZoomFactor(3, 1)).toBeCloseTo(wheelZoomFactor(3 * 33, 0), 6);
    // a huge delta is capped so one notch cannot jump across the whole range
    expect(wheelZoomFactor(-100_000, 0)).toBeLessThanOrEqual(1.5);
    expect(wheelZoomFactor(Number.NaN, 0)).toBe(1);
  });

  it('panBy moves in screen pixels', () => {
    expect(panBy({ x: 1, y: 2, zoom: 1.5 }, 10, -5)).toEqual({ x: 11, y: -3, zoom: 1.5 });
  });

  it('visibleWorldRect is the screen in world units', () => {
    expect(visibleWorldRect({ x: -100, y: -50, zoom: 2 }, { w: 800, h: 600 })).toEqual({ x: 50, y: 25, w: 400, h: 300 });
  });

  it('fitRects shows every rect, centred, zoom clamped', () => {
    const screen = { w: 1000, h: 800 };
    const rects = [
      { x: 0, y: 0, w: 400, h: 300 },
      { x: 1200, y: 900, w: 400, h: 300 },
    ];
    const v = fitRects(rects, screen, 40);
    // bounding box 1600×1200 into (1000-80)×(800-80) → zoom = min(920/1600, 720/1200) = 0.575 → clamped? no (≥0.4)
    close(v.zoom, 0.575);
    const tl = worldToScreen(v, { x: 0, y: 0 });
    const br = worldToScreen(v, { x: 1600, y: 1200 });
    close((tl.x + br.x) / 2, 500);
    close((tl.y + br.y) / 2, 400);
    expect(tl.y).toBeGreaterThanOrEqual(40 - 1e-6);
  });

  it('fitRects never zooms past 1 for a single small window, nor below the minimum', () => {
    const screen = { w: 1000, h: 800 };
    expect(fitRects([{ x: 0, y: 0, w: 100, h: 100 }], screen).zoom).toBe(1);
    expect(fitRects([{ x: 0, y: 0, w: 100_000, h: 100 }], screen).zoom).toBe(0.4);
    expect(fitRects([], screen)).toEqual({ x: 0, y: 0, zoom: 1 });
  });

  it('fitRects honours top/bottom insets (room for the island and the dock)', () => {
    const v = fitRects([{ x: 0, y: 0, w: 500, h: 500 }], { w: 1000, h: 800 }, 0, { top: 100, bottom: 100 });
    const tl = worldToScreen(v, { x: 0, y: 0 });
    const br = worldToScreen(v, { x: 500, y: 500 });
    close((tl.y + br.y) / 2, 400);
    expect(tl.y).toBeGreaterThanOrEqual(100 - 1e-6);
    expect(br.y).toBeLessThanOrEqual(700 + 1e-6);
  });
});
