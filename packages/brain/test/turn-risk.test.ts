import { describe, expect, it } from 'vitest';
import { TurnRisk } from '../src';

describe('TurnRisk', () => {
  it('starts down, goes up, stays up when raised again, clears', () => {
    const r = new TurnRisk();
    expect(r.raised()).toBe(false);
    r.raise();
    expect(r.raised()).toBe(true);
    r.raise();
    expect(r.raised()).toBe(true);
    r.clear();
    expect(r.raised()).toBe(false);
  });
});
