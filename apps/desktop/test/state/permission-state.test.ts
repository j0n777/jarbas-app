import { describe, expect, it } from 'vitest';
import type { MainToRenderer } from '../../src/shared/ipc';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import { RESOLUTION_KEEP_MS, type UiAction, type UiState } from '../../src/renderer/state/types';

const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg } as MainToRenderer);
const at = (t: number, action: UiAction): UiAction => ({ type: 'ui:at', at: t, action });
const card = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  number: 7,
  sessionId: 's1',
  tool: 'Bash',
  summary: 'pnpm test',
  style: 'balanced',
  createdAt: 1000,
  expiresAt: 91_000,
  ...over,
});

describe('permission cards in the UI state', () => {
  it('permission_card inserts once; the same id again changes nothing', () => {
    let s: UiState = reduce(initialState, push({ type: 'permission_card', card: card() }));
    expect(s.permissionCards.map((c) => c.id)).toEqual(['c1']);
    const again = reduce(s, push({ type: 'permission_card', card: card({ summary: 'other' }) }));
    expect(again).toBe(s);
    s = reduce(s, push({ type: 'permission_card', card: card({ id: 'c2', number: 8 }) }));
    expect(s.permissionCards.map((c) => c.id)).toEqual(['c1', 'c2']);
  });

  it('keeps the summary exactly (invisible characters are shown by the card, not hidden here) but sanitizes title and labels', () => {
    const s = reduce(
      initialState,
      push({
        type: 'permission_card',
        card: card({
          summary: 'pnpm test\u202e\u200b',
          title: 'sessão\u001b[31m\u202eX',
          learn: { exact: { kind: 'command_exact', label: 'a\u202eb' }, prefix: { kind: 'command_prefix', label: 'c\u0007d (com argumentos simples)' } },
        }),
      }),
    );
    const c = s.permissionCards[0]!;
    expect(c.summary).toBe('pnpm test\u202e\u200b');
    expect(c.title).not.toMatch(/[\u001b\u202e]/);
    expect(c.learn?.exact.label).not.toMatch(/\u202e/);
    expect(c.learn?.prefix?.label).not.toMatch(/\u0007/);
  });

  it('permission_card_resolved removes the card and keeps the outcome for the feedback, dropped after 60 s', () => {
    let s = reduce(initialState, at(5000, push({ type: 'permission_card', card: card() })));
    s = reduce(s, at(6000, push({ type: 'permission_card_resolved', requestId: 'c1', outcome: 'allow' })));
    expect(s.permissionCards).toEqual([]);
    expect(s.permissionResolutions).toMatchObject([{ requestId: 'c1', outcome: 'allow', at: 6000 }]);
    // an unknown id changes nothing
    expect(reduce(s, push({ type: 'permission_card_resolved', requestId: 'zz', outcome: 'deny' }))).toBe(s);
    s = reduce(s, at(6000 + RESOLUTION_KEEP_MS + 1, push({ type: 'permission_card', card: card({ id: 'c2' }) })));
    s = reduce(s, at(6000 + RESOLUTION_KEEP_MS + 2, push({ type: 'permission_card_resolved', requestId: 'c2', outcome: 'timeout' })));
    expect(s.permissionResolutions.map((r) => r.requestId)).toEqual(['c2']);
  });

  it('the loaded list replaces the cards (re-list after a reconnection)', () => {
    let s = reduce(initialState, push({ type: 'permission_card', card: card() }));
    s = reduce(s, { type: 'ui:permission_cards_loaded', cards: [card({ id: 'c9' })] as never });
    expect(s.permissionCards.map((c) => c.id)).toEqual(['c9']);
    s = reduce(s, { type: 'ui:permission_cards_loaded', cards: [] });
    expect(s.permissionCards).toEqual([]);
  });

  it('rule_suggestion is listed (text sanitized) and leaves on ui:rule_suggestion_done', () => {
    const sug = { type: 'rule_suggestion', id: 'g1', projectRoot: 'C:\p', count: 3, learn: { kind: 'command_exact', label: 'pnpm test' }, text: 'Você já liberou "pnpm test\u202e" 3 vezes.' };
    let s = reduce(initialState, push(sug));
    expect(s.ruleSuggestions).toMatchObject([{ id: 'g1', count: 3 }]);
    expect(s.ruleSuggestions[0]!.text).not.toMatch(/\u202e/);
    expect(reduce(s, push(sug))).toBe(s);
    s = reduce(s, { type: 'ui:rule_suggestion_done', id: 'g1' });
    expect(s.ruleSuggestions).toEqual([]);
  });
});
