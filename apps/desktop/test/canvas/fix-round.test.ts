import { describe, expect, it } from 'vitest';
import { CASCADE_STEP, cascadePosition } from '../../src/renderer/canvas/layout';
import { createInputSender } from '../../src/renderer/canvas/input';
import { effectiveScale, unscaleClient } from '../../src/renderer/canvas/mouse';

describe('input sender (send_keys)', () => {
  it('sends pieces in order, one at a time', async () => {
    const sent: string[] = [];
    const s = createInputSender(async (d) => void sent.push(d), () => {}, 4);
    s.push('abcdefghij');
    s.push('k');
    await s.idle();
    expect(sent).toEqual(['abcd', 'efgh', 'ij', 'k']);
  });

  it('stops a paste at the first failed piece and reports the error once', async () => {
    const sent: string[] = [];
    const errors: string[] = [];
    let n = 0;
    const s = createInputSender(
      async (d) => {
        n++;
        if (n === 2) throw new Error('sessão não encontrada');
        sent.push(d);
      },
      (m) => errors.push(m),
      2,
    );
    s.push('aabbccdd');
    await s.idle();
    expect(sent).toEqual(['aa']);
    expect(errors).toEqual(['sessão não encontrada']);
    // later input is still sent
    s.push('z');
    await s.idle();
    expect(sent).toEqual(['aa', 'z']);
  });
});

describe('mouse coordinates under CSS scale', () => {
  it('maps a client coordinate into the unscaled element space', () => {
    expect(unscaleClient(110, 100, 0.5)).toBe(120);
    expect(unscaleClient(100 + 67, 100, 0.67)).toBeCloseTo(200, 6);
    expect(unscaleClient(150, 100, 1)).toBe(150);
  });

  it('effective scale is rendered width over layout width (1 when unknown)', () => {
    expect(effectiveScale(335, 500)).toBeCloseTo(0.67, 6);
    expect(effectiveScale(500, 0)).toBe(1);
  });
});

describe('cascade wraps inside the visible area', () => {
  it('keeps every new window inside the bounds', () => {
    const size = { w: 400, h: 200 };
    const bounds = { x: 0, y: 64, w: 1400, h: 740 };
    const placed: { x: number; y: number; w: number; h: number }[] = [];
    for (let i = 0; i < 40; i++) {
      const p = cascadePosition(placed, { x: 700, y: 434 }, size, bounds);
      expect(p.x).toBeGreaterThanOrEqual(bounds.x);
      expect(p.y).toBeGreaterThanOrEqual(bounds.y);
      expect(p.x + size.w).toBeLessThanOrEqual(bounds.x + bounds.w);
      expect(p.y + size.h).toBeLessThanOrEqual(bounds.y + bounds.h);
      placed.push({ ...p, ...size });
    }
  });

  it('without bounds it behaves as before', () => {
    const size = { w: 400, h: 200 };
    const first = cascadePosition([], { x: 1000, y: 500 }, size);
    expect(cascadePosition([{ ...first, ...size }], { x: 1000, y: 500 }, size)).toEqual({ x: first.x + CASCADE_STEP, y: first.y + CASCADE_STEP });
  });
});
