import { describe, expect, it } from 'vitest';
import { DOCK_HEIGHT, TILE_GAP, type Rect, clampToArea, dockBounds, gridFor, overlaps, sessionArea, tileRects } from '../../src/main/windows/tiling';

const WA: Rect = { x: 0, y: 0, w: 1920, h: 1040 };
const inside = (r: Rect, a: Rect) => r.x >= a.x && r.y >= a.y && r.x + r.w <= a.x + a.w && r.y + r.h <= a.y + a.h;

describe('gridFor (spec §2: 1 → centre; 2 → halves; 3–4 → 2×2; 5+ → 3×n)', () => {
  it.each([
    [1, { cols: 1, rows: 1 }],
    [2, { cols: 2, rows: 1 }],
    [3, { cols: 2, rows: 2 }],
    [4, { cols: 2, rows: 2 }],
    [5, { cols: 3, rows: 2 }],
    [6, { cols: 3, rows: 2 }],
    [7, { cols: 3, rows: 3 }],
    [12, { cols: 3, rows: 4 }],
  ])('%d windows → %o', (n, grid) => expect(gridFor(n)).toEqual(grid));
});

describe('tileRects', () => {
  it('one window: centred, 80% of the area', () => {
    const [r] = tileRects(WA, 1);
    expect(r).toEqual({ x: 192, y: 104, w: 1536, h: 832 });
  });

  it('two windows: left and right halves with the gap, inside the area, not overlapping', () => {
    const rs = tileRects(WA, 2);
    expect(rs).toHaveLength(2);
    expect(rs[0]!.x).toBe(0);
    expect(rs[1]!.x).toBe(rs[0]!.w + TILE_GAP);
    expect(rs[0]!.w).toBe(rs[1]!.w);
    expect(rs[0]!.h).toBe(WA.h);
    expect(overlaps(rs[0]!, rs[1]!)).toBe(false);
    for (const r of rs) expect(inside(r, WA)).toBe(true);
  });

  it('three and five windows: a 2×2 and a 3×2 grid, row by row, every cell inside and disjoint', () => {
    for (const n of [3, 5]) {
      const rs = tileRects(WA, n);
      expect(rs).toHaveLength(n);
      const { cols } = gridFor(n);
      expect(rs[1]!.y).toBe(rs[0]!.y);
      expect(rs[cols]!.y).toBeGreaterThan(rs[0]!.y);
      for (let i = 0; i < n; i++) {
        expect(inside(rs[i]!, WA)).toBe(true);
        for (let j = i + 1; j < n; j++) expect(overlaps(rs[i]!, rs[j]!)).toBe(false);
      }
    }
  });

  it('an upright display: up to three stacked at full width, then two columns, every cell inside and disjoint', () => {
    const up: Rect = { x: 1920, y: -354, w: 1050, h: 1650 };
    for (const [n, cols] of [[2, 1], [3, 1], [4, 2], [5, 2], [7, 2]] as const) {
      const rs = tileRects(up, n);
      expect(rs).toHaveLength(n);
      expect(new Set(rs.map((r) => r.x)).size).toBe(cols);
      for (let i = 0; i < n; i++) {
        expect(inside(rs[i]!, up)).toBe(true);
        for (let j = i + 1; j < n; j++) expect(overlaps(rs[i]!, rs[j]!)).toBe(false);
      }
    }
  });

  it('zero windows → no rects; an area with an origin keeps it', () => {
    expect(tileRects(WA, 0)).toEqual([]);
    const rs = tileRects({ x: 1920, y: 100, w: 1000, h: 800 }, 2);
    expect(rs[0]!.x).toBe(1920);
    expect(rs[0]!.y).toBe(100);
  });

  it('a degenerate area never yields a size below 1', () => {
    for (const r of tileRects({ x: 0, y: 0, w: 10, h: 4 }, 5)) {
      expect(r.w).toBeGreaterThanOrEqual(1);
      expect(r.h).toBeGreaterThanOrEqual(1);
    }
    const [one] = tileRects({ x: 0, y: 0, w: 0, h: 0 }, 1);
    expect(one!.w).toBeGreaterThanOrEqual(1);
    expect(one!.h).toBeGreaterThanOrEqual(1);
    const c = clampToArea({ x: 0, y: 0, w: 0, h: -5 }, WA);
    expect(c.w).toBeGreaterThanOrEqual(1);
    expect(c.h).toBeGreaterThanOrEqual(1);
  });
});

describe('sessionArea and dockBounds', () => {
  it('the dock strip is reserved only on the display that holds the dock', () => {
    expect(sessionArea(WA, true)).toEqual({ x: 0, y: DOCK_HEIGHT + TILE_GAP, w: 1920, h: 1040 - DOCK_HEIGHT - TILE_GAP });
    expect(sessionArea(WA, false)).toEqual(WA);
  });

  it('the dock sits centred at the top of the work area; its width never exceeds the work area', () => {
    expect(dockBounds(WA, 720)).toEqual({ x: 600, y: 0, w: 720, h: DOCK_HEIGHT });
    expect(dockBounds({ x: -1280, y: 20, w: 1280, h: 700 }, 3000, 60)).toEqual({ x: -1280, y: 20, w: 1280, h: 60 });
  });

  it('the dock height never exceeds the work area', () => {
    expect(dockBounds({ x: 0, y: 0, w: 1366, h: 728 }, 720, 900).h).toBe(728);
  });
});

describe('overlaps and clampToArea', () => {
  it('overlaps is strict (touching edges do not overlap)', () => {
    expect(overlaps({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 })).toBe(false);
    expect(overlaps({ x: 0, y: 0, w: 10, h: 10 }, { x: 9, y: 9, w: 10, h: 10 })).toBe(true);
    expect(overlaps({ x: 0, y: 0, w: 10, h: 10 }, { x: -5, y: -5, w: 30, h: 30 })).toBe(true);
  });

  it('clampToArea shrinks what is too big and moves what sticks out', () => {
    expect(clampToArea({ x: 1800, y: 900, w: 400, h: 300 }, WA)).toEqual({ x: 1520, y: 740, w: 400, h: 300 });
    expect(clampToArea({ x: -100, y: -50, w: 3000, h: 2000 }, WA)).toEqual({ x: 0, y: 0, w: 1920, h: 1040 });
    expect(clampToArea({ x: 10, y: 10, w: 100, h: 100 }, WA)).toEqual({ x: 10, y: 10, w: 100, h: 100 });
  });
});
