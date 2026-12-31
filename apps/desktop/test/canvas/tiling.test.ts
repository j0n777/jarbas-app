import { describe, expect, it } from 'vitest';
import { MIN_H, MIN_W, type Windows } from '../../src/renderer/canvas/layout';
import { MAX_RATIO, MIN_RATIO, TILE_GAP, applyTiling, clampRatio, ratioFromMaster, ratioFromMasterWidth, tileLayout, tileOrder } from '../../src/renderer/canvas/tiling';

const area = { x: 0, y: 100, w: 1212, h: 800 };
const G = TILE_GAP;
const sane = (r: { x: number; y: number; w: number; h: number }) => [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w >= MIN_W && r.h >= MIN_H;
const overlap = (a: { x: number; y: number; w: number; h: number }, b: typeof a) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe('tileLayout', () => {
  it('is empty for no windows', () => expect(tileLayout([], area)).toEqual({}));

  it('one window fills the area minus the gap', () => {
    expect(tileLayout(['a'], area).a).toEqual({ x: G, y: 100 + G, w: 1212 - 2 * G, h: 800 - 2 * G });
  });

  it('two windows sit side by side 50/50 with a gap between', () => {
    const t = tileLayout(['a', 'b'], area);
    expect(t.a!.w).toBe(t.b!.w);
    expect(t.b!.x).toBe(t.a!.x + t.a!.w + G);
    expect(t.a!.h).toBe(800 - 2 * G);
    expect(t.b!.x + t.b!.w).toBe(1212 - G);
  });

  it('three windows: master 60% on the left, two stacked on the right', () => {
    const t = tileLayout(['a', 'b', 'c'], area);
    expect(t.a!.w).toBe(Math.round((1212 - 3 * G) * 0.6));
    expect(t.a!.h).toBe(800 - 2 * G);
    expect(t.b!.x).toBe(t.c!.x);
    expect(t.b!.h).toBe(t.c!.h);
    expect(t.c!.y).toBe(t.b!.y + t.b!.h + G);
    expect(t.c!.y + t.c!.h).toBeLessThanOrEqual(100 + 800 - G);
  });

  it('five windows: master + four equal cells, none overlapping', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const t = tileLayout(ids, area);
    const stack = ids.slice(1).map((i) => t[i]!);
    expect(new Set(stack.map((r) => r.h)).size).toBe(1);
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) expect(overlap(t[ids[i]!]!, t[ids[j]!]!)).toBe(false);
  });

  it('a stack that does not fit one column splits into columns inside the area (no overflow off the bottom)', () => {
    const a = { x: 0, y: 40, w: 1900, h: 960 };
    for (const n of [6, 7, 9]) {
      const ids = Array.from({ length: n }, (_, i) => `w${i}`);
      const t = tileLayout(ids, a);
      for (const id of ids) {
        expect(sane(t[id]!)).toBe(true);
        expect(t[id]!.y + t[id]!.h, `${n}:${id}`).toBeLessThanOrEqual(40 + 960 - G);
        expect(t[id]!.x + t[id]!.w, `${n}:${id}`).toBeLessThanOrEqual(1900 - G + 1);
      }
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) expect(overlap(t[ids[i]!]!, t[ids[j]!]!)).toBe(false);
    }
    const t = tileLayout(Array.from({ length: 7 }, (_, i) => `w${i}`), a);
    expect(new Set(['w1', 'w2', 'w3', 'w4', 'w5', 'w6'].map((id) => t[id]!.x)).size).toBe(2);
  });

  it('an upright area stacks: the master on top at full width, the others under it, all inside and disjoint', () => {
    const up = { x: 0, y: 64, w: 1050, h: 1440 };
    const two = tileLayout(['a', 'b'], up);
    expect(two.a!.w).toBe(1050 - 2 * G);
    expect(two.b!.w).toBe(two.a!.w);
    expect(two.b!.y).toBe(two.a!.y + two.a!.h + G);
    for (const n of [2, 3, 4, 5, 7]) {
      const ids = Array.from({ length: n }, (_, i) => `w${i}`);
      const t = tileLayout(ids, up);
      for (const id of ids) {
        expect(sane(t[id]!)).toBe(true);
        expect(t[id]!.y + t[id]!.h, `${n}:${id}`).toBeLessThanOrEqual(64 + 1440 - G + 1);
        expect(t[id]!.x + t[id]!.w, `${n}:${id}`).toBeLessThanOrEqual(1050 - G + 1);
      }
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) expect(overlap(t[ids[i]!]!, t[ids[j]!]!), `${n}:${i},${j}`).toBe(false);
    }
  });

  it('resizing the master sets the ratio by its height in an upright area and by its width in a wide one', () => {
    const up = { x: 0, y: 0, w: 1000, h: 1536 };
    const r = ratioFromMaster({ w: 976, h: 900 }, up);
    expect(r).toBeCloseTo(0.6, 2);
    expect(tileLayout(['a', 'b'], up, r).a!.h).toBeCloseTo(900, -1);
    expect(ratioFromMaster({ w: 700, h: 100 }, area)).toBe(ratioFromMasterWidth(700, area));
  });

  it('applies and clamps the ratio', () => {
    expect(tileLayout(['a', 'b', 'c'], area, 0.7).a!.w).toBe(Math.round((1212 - 3 * G) * 0.7));
    expect(tileLayout(['a', 'b', 'c'], area, 5).a!.w).toBe(Math.round((1212 - 3 * G) * MAX_RATIO));
    expect(tileLayout(['a', 'b'], { ...area, w: 2000 }, 0.01).a!.w).toBe(Math.round((2000 - 3 * G) * MIN_RATIO));
    expect(tileLayout(['a', 'b'], area, 0.01).a!.w).toBe(MIN_W); // minimum width wins over the clamped ratio
    expect(clampRatio(NaN, 3)).toBe(0.6);
    expect(clampRatio(NaN, 2)).toBe(0.5);
  });

  it('keeps the minimum sizes in a tiny area (may overflow, never NaN or negative)', () => {
    for (const n of [1, 2, 3, 5]) {
      const ids = Array.from({ length: n }, (_, i) => `w${i}`);
      for (const a of [{ x: 0, y: 0, w: 100, h: 100 }, { x: 0, y: 0, w: 0, h: 0 }, { x: NaN, y: 0, w: NaN, h: -50 }]) {
        const t = tileLayout(ids, a);
        for (const id of ids) expect(sane(t[id]!)).toBe(true);
      }
    }
    const t = tileLayout(['a', 'b', 'c', 'd'], { x: 0, y: 0, w: 1000, h: 300 });
    expect(t.b!.h).toBe(MIN_H);
    expect(t.d!.y).toBeGreaterThan(300); // overflows below the area
  });

  it('honours the insets through the area it is given', () => {
    const t = tileLayout(['a'], { x: 50, y: 64, w: 500, h: 600 });
    expect(t.a!.y).toBe(64 + G);
    expect(t.a!.x).toBe(50 + G);
  });

  it('ratioFromMasterWidth inverts the layout', () => {
    const t = tileLayout(['a', 'b', 'c'], area, 0.7);
    expect(ratioFromMasterWidth(t.a!.w, area)).toBeCloseTo(0.7, 2);
    expect(ratioFromMasterWidth(9999, area)).toBe(MAX_RATIO);
    expect(ratioFromMasterWidth(10, { x: 0, y: 0, w: 0, h: 0 })).toBe(0.6);
  });
});

describe('tileOrder', () => {
  it('keeps creation order without tasks', () => expect(tileOrder(['a', 'b', 'c'], [])).toEqual(['a', 'b', 'c']));
  it('pulls the windows of a task next to each other', () => expect(tileOrder(['a', 'b', 'c', 'd'], [['a', 'c']])).toEqual(['a', 'c', 'b', 'd']));
  it('ignores task members that are not tiled', () => expect(tileOrder(['a', 'b'], [['a', 'zzz']])).toEqual(['a', 'b']));
});

describe('applyTiling', () => {
  const win = (o: Partial<Windows[string]> = {}): Windows[string] => ({ x: 0, y: 0, w: 400, h: 300, z: 1, minimized: false, maximized: false, ...o });

  it('tiles only shown windows and leaves the others alone', () => {
    const wins: Windows = { a: win(), b: win({ minimized: true }), c: win({ maximized: true }), d: win() };
    const out = applyTiling(wins, ['a', 'b', 'c', 'd'], area);
    expect(out.b).toBe(wins.b);
    expect(out.c).toBe(wins.c);
    expect(out.a!.w).toBe(out.d!.w);
    expect(out.d!.x).toBeGreaterThan(out.a!.x);
  });

  it('returns the same object when already tiled', () => {
    const once = applyTiling({ a: win(), b: win() }, ['a', 'b'], area);
    expect(applyTiling(once, ['a', 'b'], area)).toBe(once);
  });

  it('snaps a dragged window back', () => {
    const once = applyTiling({ a: win(), b: win() }, ['a', 'b'], area);
    const dragged = { ...once, b: { ...once.b!, x: 5, y: 5 } };
    expect(applyTiling(dragged, ['a', 'b'], area).b).toEqual(once.b);
  });
});
