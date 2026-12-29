import { describe, expect, it } from 'vitest';
import { emptyStateVisible } from '../../src/renderer/canvas/empty-state';

const base = { layoutReady: true, listed: true, sessions: 0, browser: false, reactor: 'idle' as const, pendingCards: 0 };

describe('emptyStateVisible ("Nenhuma sessão aberta" never shows behind the 3D core)', () => {
  it('idle, listed, no session, no browser, no card: shown', () => {
    expect(emptyStateVisible(base)).toBe(true);
  });
  it.each(['listening', 'thinking', 'speaking', 'error'] as const)('hidden while the core stage is up (%s)', (reactor) => {
    expect(emptyStateVisible({ ...base, reactor })).toBe(false);
  });
  it('hidden while a card waits for a click (the core is amber)', () => {
    expect(emptyStateVisible({ ...base, pendingCards: 1 })).toBe(false);
  });
  it('the old conditions still hold: layout ready, sessions listed, no session, no browser', () => {
    expect(emptyStateVisible({ ...base, layoutReady: false })).toBe(false);
    expect(emptyStateVisible({ ...base, listed: false })).toBe(false);
    expect(emptyStateVisible({ ...base, sessions: 1 })).toBe(false);
    expect(emptyStateVisible({ ...base, browser: true })).toBe(false);
  });
});
