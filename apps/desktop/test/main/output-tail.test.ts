import { describe, expect, it } from 'vitest';
import { MAX_TAILS, OutputTail, TAIL_UNITS } from '../../src/main/output-tail';

describe('OutputTail (main-side bounded output per session)', () => {
  it('keeps the text and the last seq per session', () => {
    const t = new OutputTail();
    t.append('a', 1, 'he');
    t.append('a', 2, 'llo');
    t.append('b', 3, 'x');
    expect(t.snapshot()).toEqual([
      { sessionId: 'a', seq: 2, text: 'hello' },
      { sessionId: 'b', seq: 3, text: 'x' },
    ]);
  });

  it('ignores replayed (already seen) seqs', () => {
    const t = new OutputTail();
    t.append('a', 5, 'x');
    t.append('a', 5, 'x');
    t.append('a', 4, 'old');
    expect(t.snapshot()).toEqual([{ sessionId: 'a', seq: 5, text: 'x' }]);
  });

  it('is bounded to 256 KiB per session (oldest dropped), without a lone low surrogate at the start', () => {
    expect(TAIL_UNITS).toBe(256 * 1024);
    const t = new OutputTail(10);
    t.append('a', 1, '0123456789');
    t.append('a', 2, 'ab');
    expect(t.snapshot()[0]!.text).toBe('23456789ab');
    const u = new OutputTail(3);
    u.append('a', 1, 'x😀y'); // x, hi, lo, y -> keep 3 units would start at lo
    const text = u.snapshot()[0]!.text;
    const first = text.charCodeAt(0);
    expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
    expect(text.endsWith('y')).toBe(true);
  });

  it('tracks at most MAX_TAILS sessions (least recently written dropped)', () => {
    const t = new OutputTail();
    for (let i = 0; i <= MAX_TAILS; i++) t.append(`s${i}`, i + 1, 'x');
    const ids = t.snapshot().map((s) => s.sessionId);
    expect(ids).toHaveLength(MAX_TAILS);
    expect(ids).not.toContain('s0');
  });

  it('clear forgets everything', () => {
    const t = new OutputTail();
    t.append('a', 1, 'x');
    t.clear();
    expect(t.snapshot()).toEqual([]);
  });
});
