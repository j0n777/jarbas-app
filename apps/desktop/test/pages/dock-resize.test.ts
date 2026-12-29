import { describe, expect, it } from 'vitest';
import { DOCK_BAR_H, DOCK_H, DOCK_W, dockContentSize, dockResizeOf } from '../../src/renderer/pages/dock/resize';

describe('dockResizeOf (what the dock page tells main about its content size)', () => {
  it('rounds and clamps into the schema bounds', () => {
    expect(dockResizeOf({ width: 731.6, height: 44.2 })).toEqual({ type: 'dock_resize', width: 732, height: 44 });
    expect(dockResizeOf({ width: 10, height: 10 })).toEqual({ type: 'dock_resize', width: DOCK_W.min, height: DOCK_H.min });
    expect(dockResizeOf({ width: 9000, height: 5000 })).toEqual({ type: 'dock_resize', width: DOCK_W.max, height: DOCK_H.max });
    expect(dockResizeOf({ width: Number.NaN, height: Number.POSITIVE_INFINITY })).toEqual({ type: 'dock_resize', width: DOCK_W.min, height: DOCK_H.max });
  });
});

describe('dockContentSize (the intrinsic size, never the viewport-locked one)', () => {
  it('a bar squeezed by a narrow window reports its full width (its overflowing content), never the window\'s', () => {
    // window 420 px wide: the bar is clipped at 420 but its content is 610 px wide
    expect(dockContentSize({ bar: { offsetWidth: 420, scrollWidth: 610 }, menu: null, cards: null })).toEqual({ width: 610, height: DOCK_BAR_H });
  });

  it('nothing hidden → the bar width; the height is the bar plus the cards\' full scroll height (not the clipped one)', () => {
    expect(dockContentSize({ bar: { offsetWidth: 1300, scrollWidth: 1300 }, menu: null, cards: { offsetHeight: 1201, clientHeight: 1200, scrollHeight: 1200 } })).toEqual({ width: 1300, height: DOCK_BAR_H + 1201 });
    expect(dockResizeOf(dockContentSize({ bar: { offsetWidth: 1300, scrollWidth: 1300 }, menu: null, cards: { offsetHeight: 1201, clientHeight: 1200, scrollHeight: 1200 } }))).toEqual({ type: 'dock_resize', width: 1300, height: DOCK_H.max });
  });

  it('the cards count with their border box (the 1px bottom border included), so the cap never leaves a stray scrollbar', () => {
    // everything fits: border-box 121 = 120 content + 1 border
    expect(dockContentSize({ bar: { offsetWidth: 800, scrollWidth: 800 }, menu: null, cards: { offsetHeight: 121, clientHeight: 120, scrollHeight: 120 } })).toEqual({ width: 800, height: DOCK_BAR_H + 121 });
    // capped by max-height: the full content (400) plus the border (200 - 199)
    expect(dockContentSize({ bar: { offsetWidth: 800, scrollWidth: 800 }, menu: null, cards: { offsetHeight: 200, clientHeight: 199, scrollHeight: 400 } })).toEqual({ width: 800, height: DOCK_BAR_H + 401 });
  });

  it('an open Menu (it drops below the bar, in the flow) counts with its full height, before the cards', () => {
    expect(dockContentSize({ bar: { offsetWidth: 600, scrollWidth: 600 }, menu: { offsetHeight: 330 }, cards: null })).toEqual({ width: 600, height: DOCK_BAR_H + 330 });
    expect(dockContentSize({ bar: { offsetWidth: 600, scrollWidth: 600 }, menu: { offsetHeight: 330 }, cards: { offsetHeight: 121, clientHeight: 120, scrollHeight: 120 } })).toEqual({ width: 600, height: DOCK_BAR_H + 330 + 121 });
  });

  it('with the menu closed and no cards only the bar counts', () => {
    expect(dockContentSize({ bar: { offsetWidth: 500, scrollWidth: 500 }, menu: null, cards: null })).toEqual({ width: 500, height: DOCK_BAR_H });
  });
});
