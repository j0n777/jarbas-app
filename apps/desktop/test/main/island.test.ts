import { describe, expect, it } from 'vitest';
import { ISLAND_BASE_H, ISLAND_W, dragIsland, islandBounds } from '../../src/main/windows/island';
import { CONTROLS_ROW_H, ISLAND_SIZE, islandView } from '../../src/renderer/pages/island/model';

const WA = { x: 1920, y: 40, w: 1280, h: 700 };

describe('island window bounds', () => {
  it('top centre of the work area, at a fixed width; taller only for a card, never past 80% of the display', () => {
    expect(islandBounds(WA, 1)).toEqual({ x: 1920 + (1280 - ISLAND_W) / 2, y: 40, w: ISLAND_W, h: ISLAND_BASE_H });
    expect(islandBounds(WA, 300.2).h).toBe(301);
    expect(islandBounds(WA, 5000).h).toBe(560);
  });

  it('the remembered position and a drag stay inside the display; only x moves', () => {
    expect(islandBounds(WA, 1, 0).x).toBe(1920);
    expect(islandBounds(WA, 1, 1).x).toBe(1920 + 1280 - ISLAND_W);
    const start = islandBounds(WA, 1);
    const moved = dragIsland(WA, start, 100);
    expect(moved.bounds).toEqual({ ...start, x: start.x + 100 });
    expect(islandBounds(WA, 1, moved.center).x).toBe(start.x + 100);
    expect(dragIsland(WA, start, 9999).bounds.x).toBe(1920 + 1280 - ISLAND_W);
  });
});

describe('island state model', () => {
  const none = { attention: false, routine: undefined, active: false, hover: false };
  it('rest is the small pill; activity, a routine and a card grow it, the card winning', () => {
    expect(islandView(none)).toEqual({ mode: 'rest', controls: false, ...ISLAND_SIZE.rest });
    expect(islandView({ ...none, active: true })).toEqual({ mode: 'active', controls: false, ...ISLAND_SIZE.active });
    expect(islandView({ ...none, active: true, routine: 'bom dia' }).mode).toBe('routine');
    expect(islandView({ attention: true, routine: 'x', active: true, hover: true })).toEqual({ mode: 'attention', controls: false, width: 440, height: undefined });
  });

  it('hover or focus shows the controls, as a second row under a caption or a routine', () => {
    expect(islandView({ ...none, hover: true })).toEqual({ mode: 'controls', controls: true, ...ISLAND_SIZE.controls });
    expect(islandView({ ...none, active: true, hover: true })).toEqual({ mode: 'active', controls: true, width: 420, height: 64 + CONTROLS_ROW_H });
    expect(islandView({ ...none, routine: 'x', hover: true }).height).toBe(44 + CONTROLS_ROW_H);
  });
});
