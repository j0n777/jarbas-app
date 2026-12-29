import { describe, expect, it } from 'vitest';
import { Layout } from '../../src/shared/ipc';
import { CASCADE_STEP, DEFAULT_H, DEFAULT_W, GRID, MIN_H, MIN_W, type WinState, bringToFront, cascadePosition, anyWindowVisible, clampRect, cycleTarget, fromLayout, reconcileWindows, resizeFrom, snap, toLayout, keepAboveDock } from '../../src/renderer/canvas/layout';

const win = (over: Partial<WinState> = {}): WinState => ({ x: 0, y: 0, w: DEFAULT_W, h: DEFAULT_H, z: 1, minimized: false, maximized: false, ...over });

describe('layout: clamp and snap', () => {
  it('enforces the minimum window size 320×180', () => {
    expect(MIN_W).toBe(320);
    expect(MIN_H).toBe(180);
    expect(clampRect({ x: 5, y: 6, w: 10, h: 10 })).toEqual({ x: 5, y: 6, w: 320, h: 180 });
  });

  it('bounds coordinates and sizes and repairs NaN/Infinity', () => {
    const r = clampRect({ x: Number.NaN, y: 5e9, w: Number.POSITIVE_INFINITY, h: 50_000 });
    expect(r.x).toBe(0);
    expect(r.y).toBe(1_000_000);
    expect(r.w).toBe(DEFAULT_W);
    expect(r.h).toBe(10_000);
  });

  it('snaps to the dot grid', () => {
    expect(GRID).toBe(18);
    expect(snap(0)).toBe(0);
    expect(snap(8)).toBe(0);
    expect(snap(10)).toBe(18);
    expect(snap(-10)).toBe(-18);
    expect(snap(37)).toBe(36);
  });

  it('resizeFrom grows from the corner and never goes below the minimum', () => {
    expect(resizeFrom({ x: 0, y: 0, w: 400, h: 300 }, 50, 20)).toEqual({ x: 0, y: 0, w: 450, h: 320 });
    expect(resizeFrom({ x: 0, y: 0, w: 400, h: 300 }, -1000, -1000)).toEqual({ x: 0, y: 0, w: 320, h: 180 });
  });
});

describe('layout: cascade', () => {
  it('places the first window centred on the visible area (snapped)', () => {
    const p = cascadePosition([], { x: 1000, y: 500 }, { w: 400, h: 200 });
    expect(p).toEqual({ x: snap(800), y: snap(400) });
  });

  it('offsets each new window that would land on top of another', () => {
    const size = { w: 400, h: 200 };
    const first = cascadePosition([], { x: 1000, y: 500 }, size);
    const second = cascadePosition([{ ...first, ...size }], { x: 1000, y: 500 }, size);
    expect(second).toEqual({ x: first.x + CASCADE_STEP, y: first.y + CASCADE_STEP });
    const third = cascadePosition([{ ...first, ...size }, { ...second, ...size }], { x: 1000, y: 500 }, size);
    expect(third).toEqual({ x: first.x + 2 * CASCADE_STEP, y: first.y + 2 * CASCADE_STEP });
  });

  it('gives up after a bounded number of steps (no infinite loop with many windows)', () => {
    const size = { w: 400, h: 200 };
    const all = Array.from({ length: 200 }, (_, i) => ({ x: snap(800) + i * CASCADE_STEP, y: snap(400) + i * CASCADE_STEP, ...size }));
    const p = cascadePosition(all, { x: 1000, y: 500 }, size);
    expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
  });
});

describe('layout: z-order', () => {
  it('bringToFront raises the window above all others', () => {
    const wins = { a: win({ z: 1 }), b: win({ z: 2 }), c: win({ z: 3 }) };
    const next = bringToFront(wins, 'a');
    expect(next.a!.z).toBe(4);
    expect(next.b).toBe(wins.b);
  });

  it('is a no-op when the window is already on top or unknown', () => {
    const wins = { a: win({ z: 1 }), b: win({ z: 2 }) };
    expect(bringToFront(wins, 'b')).toBe(wins);
    expect(bringToFront(wins, 'zz')).toBe(wins);
  });

  it('renumbers z when it would exceed the persisted bound, keeping the order', () => {
    const wins = { a: win({ z: 999_999 }), b: win({ z: 1_000_000 }), c: win({ z: 5 }) };
    const next = bringToFront(wins, 'c');
    expect(next.c!.z).toBeGreaterThan(next.b!.z);
    expect(next.b!.z).toBeGreaterThan(next.a!.z);
    expect(Math.max(...Object.values(next).map((w) => w.z))).toBeLessThanOrEqual(1_000_000);
  });
});

describe('layout: reconcile with sessions', () => {
  it('adds a cascaded window for each new session and keeps known ones', () => {
    const wins = { a: win({ x: 7, y: 7, z: 3 }) };
    const next = reconcileWindows(wins, ['a', 'b', 'c'], { x: 1000, y: 500 });
    expect(next.a).toBe(wins.a);
    expect(next.b).toBeDefined();
    expect(next.c).toBeDefined();
    expect(next.c!.x).toBe(next.b!.x + CASCADE_STEP);
    // new windows go on top, the newest highest
    expect(next.b!.z).toBeGreaterThan(3);
    expect(next.c!.z).toBeGreaterThan(next.b!.z);
  });

  it('drops windows of sessions that no longer exist', () => {
    const wins = { a: win(), gone: win() };
    expect(Object.keys(reconcileWindows(wins, ['a'], { x: 0, y: 0 }))).toEqual(['a']);
  });

  it('returns the same object when nothing changed', () => {
    const wins = { a: win() };
    expect(reconcileWindows(wins, ['a'], { x: 0, y: 0 })).toBe(wins);
  });
});

describe('layout: persistence', () => {
  it('round-trips through the persisted Layout schema', () => {
    const wins = { s1: win({ x: 10, y: 20, w: 500, h: 300, z: 2, minimized: true }), s2: win({ maximized: true, z: 1 }) };
    const layout = toLayout(wins, { x: 15, y: -30, zoom: 1.25 });
    expect(Layout.safeParse(layout).success).toBe(true);
    expect(layout.pan).toEqual({ x: 15, y: -30 });
    expect(layout.zoom).toBe(1.25);
    const back = fromLayout(layout);
    expect(back.viewport).toEqual({ x: 15, y: -30, zoom: 1.25 });
    expect(back.windows).toEqual(wins);
  });

  it('fromLayout repairs old/odd entries (small sizes, zoom outside 0.4–2, missing flags)', () => {
    const back = fromLayout({ version: 1, zoom: 3.5, pan: { x: 0, y: 0 }, windows: { a: { x: 1, y: 2, w: 60, h: 60 } } });
    expect(back.viewport.zoom).toBe(2);
    expect(back.windows.a).toEqual({ x: 1, y: 2, w: MIN_W, h: MIN_H, z: 0, minimized: false, maximized: false });
  });

  it('closed sessions survive a restart (the daemon keeps listing finished sessions)', () => {
    const layout = toLayout({}, { x: 0, y: 0, zoom: 1 }, { closed: ['old-1', 'old-2'] });
    expect(Layout.safeParse(layout).success).toBe(true);
    expect(fromLayout(layout).closed).toEqual(['old-1', 'old-2']);
    // older layout files have no list
    expect(fromLayout({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }).closed).toEqual([]);
    // the newest 1000 are kept (schema bound)
    const many = Array.from({ length: 1005 }, (_, i) => `s${i}`);
    const big = toLayout({}, { x: 0, y: 0, zoom: 1 }, { closed: many });
    expect(big.closed).toHaveLength(1000);
    expect(big.closed?.[0]).toBe('s5');
    expect(Layout.safeParse(big).success).toBe(true);
  });

  it('toLayout keeps at most 1000 windows (the schema bound), the top-most ones', () => {
    const wins: Record<string, WinState> = {};
    for (let i = 0; i < 1005; i++) wins[`s${i}`] = win({ z: i });
    const layout = toLayout(wins, { x: 0, y: 0, zoom: 1 });
    expect(Object.keys(layout.windows)).toHaveLength(1000);
    expect(layout.windows.s0).toBeUndefined();
    expect(Layout.safeParse(layout).success).toBe(true);
  });
});

describe('layout: cycling and stray windows (Lote F)', () => {
  it('cycleTarget walks the order both ways and wraps', () => {
    const order = ['a', 'b', 'c'];
    expect(cycleTarget(order, 'a', 1)).toBe('b');
    expect(cycleTarget(order, 'c', 1)).toBe('a');
    expect(cycleTarget(order, 'a', -1)).toBe('c');
    expect(cycleTarget(order, 'b', -1)).toBe('a');
  });

  it('cycleTarget with nothing focused (or an unknown id) starts at the first / last; empty order gives undefined', () => {
    expect(cycleTarget(['a', 'b'], undefined, 1)).toBe('a');
    expect(cycleTarget(['a', 'b'], undefined, -1)).toBe('b');
    expect(cycleTarget(['a', 'b'], 'gone', 1)).toBe('a');
    expect(cycleTarget([], 'a', 1)).toBeUndefined();
    expect(cycleTarget(['a'], 'a', 1)).toBe('a');
  });

  it('anyWindowVisible: a window inside the view counts; far away, minimized or none do not; a maximized one always does', () => {
    const view = { x: 0, y: 0, w: 1000, h: 600 };
    expect(anyWindowVisible({ a: win({ x: 100, y: 100 }) }, view)).toBe(true);
    expect(anyWindowVisible({ a: win({ x: 5000, y: 100 }) }, view)).toBe(false);
    expect(anyWindowVisible({ a: win({ x: 100, y: 100, minimized: true }) }, view)).toBe(false);
    expect(anyWindowVisible({ a: win({ x: 5000, y: 5000, maximized: true }) }, view)).toBe(true);
    expect(anyWindowVisible({}, view)).toBe(false);
    expect(anyWindowVisible({ a: win({ x: 5000 }), b: win({ x: 200, y: 10 }) }, view)).toBe(true);
  });
});

describe('keepAboveDock (livre mode: nothing the user places ends under the bottom bar)', () => {
  const area = { x: 0, y: 64, w: 1280, h: 560 };
  it('moves a window dropped too low back up, and cuts a resize at the bar', () => {
    expect(keepAboveDock({ x: 10, y: 500, w: 400, h: 300 }, area, 'move')).toEqual({ x: 10, y: 324, w: 400, h: 300 });
    expect(keepAboveDock({ x: 10, y: 100, w: 400, h: 900 }, area, 'resize')).toEqual({ x: 10, y: 100, w: 400, h: 524 });
  });
  it('a window taller than the screen stops at the top; one panned fully below is left alone', () => {
    expect(keepAboveDock({ x: 0, y: 300, w: 400, h: 800 }, area, 'move').y).toBe(64);
    expect(keepAboveDock({ x: 0, y: 900, w: 400, h: 300 }, area, 'move').y).toBe(900);
  });
  it('a new window on a short screen is made shorter', () => {
    const w = reconcileWindows({}, ['a'], { x: 640, y: 200 }, undefined, { x: 0, y: 64, w: 1280, h: 300 }).a!;
    expect(w.y + w.h).toBeLessThanOrEqual(364);
  });
});
