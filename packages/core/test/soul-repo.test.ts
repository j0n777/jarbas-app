import { describe, expect, it } from 'vitest';
import { SoulRepo, Store } from '../src/index';

describe('SoulRepo', () => {
  it('stores the Alma cleaned and bounded; empty clears it', () => {
    const s = new SoulRepo(Store.open(':memory:'));
    expect(s.get()).toBe('');
    expect(s.set('  Fale como um mordomo.\u001b[2J ')).toBe('Fale como um mordomo.');
    expect(s.get()).toBe('Fale como um mordomo.');
    expect(s.set('a\nb')).toBe('a\nb'); // several lines are fine
    expect(() => s.set('x'.repeat(2001))).toThrow(/2\.000/);
    expect(s.get()).toBe('a\nb');
    expect(s.set('')).toBe('');
    expect(s.get()).toBe('');
  });
});
