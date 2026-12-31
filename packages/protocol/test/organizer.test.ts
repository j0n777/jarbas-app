import { describe, expect, it } from 'vitest';
import { ClientMessage, Emoji } from '../src';

describe('session board contract', () => {
  it('Emoji takes exactly one emoji: ZWJ, skin tone, flags and keycaps', () => {
    for (const ok of ['🛒', '👩‍💻', '👍🏽', '🏳️‍🌈', '🇧🇷', '1️⃣', '#️⃣', '⭐', '🛠️']) expect(Emoji.safeParse(ok).success, ok).toBe(true);
    for (const bad of ['', 'a', '1', '#', 'ab', '🛒🛒', '🛒 ', 'a️', 'a⃣', 'é', '🛒\u202e', ':)']) expect(Emoji.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it('board messages are strict and bounded', () => {
    const ref = { source: 'claude', id: 'abc' };
    expect(ClientMessage.safeParse({ type: 'board_items_set', reqId: '1', refs: [ref], groupId: null, name: null, emoji: null }).success).toBe(true);
    for (const bad of [
      { type: 'board_items_set', reqId: '1', refs: [] },
      { type: 'board_items_set', reqId: '1', refs: [{ source: 'outro', id: 'a' }] },
      { type: 'board_items_set', reqId: '1', refs: [{ source: 'claude', id: '../x' }] },
      { type: 'board_group_create', reqId: '1', name: '  ', emoji: '📁' },
      { type: 'board_group_create', reqId: '1', name: 'x', emoji: 'x' },
      { type: 'board_propose', reqId: '1', mode: 'outro' },
      { type: 'board_undo', reqId: '1', extra: 1 },
    ]) expect(ClientMessage.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});
