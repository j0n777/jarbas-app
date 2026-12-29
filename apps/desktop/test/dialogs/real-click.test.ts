import type { MouseEvent } from 'react';
import { describe, expect, it } from 'vitest';
import { isRealClick } from '../../src/renderer/real-click';

const click = (detail: number, isTrusted: boolean) => ({ detail, nativeEvent: { isTrusted } }) as unknown as MouseEvent;

describe('isRealClick (shared destructive-confirm predicate)', () => {
  it('only a single click counts: not a keyboard "click" (detail 0) nor a double-click (detail 2)', () => {
    expect(isRealClick(click(1, true), true)).toBe(true);
    expect(isRealClick(click(0, true), true)).toBe(false);
    expect(isRealClick(click(2, true), true)).toBe(false);
    expect(isRealClick(click(0, true), false)).toBe(false);
    expect(isRealClick(click(2, false), false)).toBe(false);
  });

  it('with trustedOnly, a synthetic event is refused; without it, it is accepted', () => {
    expect(isRealClick(click(1, false), true)).toBe(false);
    expect(isRealClick(click(1, false), false)).toBe(true);
  });
});
