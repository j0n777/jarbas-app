import type { BrainRequest } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { seedPendingCards } from '../../src/main/vision/pending-seed';

const req = { id: 'a', action: 'spawn_session', summary: 's', createdAt: 1, expiresAt: 2, number: 3 } as BrainRequest;

describe('seedPendingCards (fail closed)', () => {
  it('turns the three lists into pushes', () => {
    expect(seedPendingCards([req], [], [])).toEqual([{ type: 'brain_request', request: req }]);
  });

  it('any list that does not parse throws: the card list is never marked known from a partial answer', () => {
    expect(() => seedPendingCards([req], 'nope', [])).toThrow();
    expect(() => seedPendingCards([{ nonsense: true }], [], [])).toThrow();
    expect(() => seedPendingCards([], [], undefined)).toThrow();
  });
});
