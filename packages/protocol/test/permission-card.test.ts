import { describe, expect, it } from 'vitest';
import { ClientMessage, PermissionCard, ServerMessage } from '../src/index';

const okClient = (m: unknown) => ClientMessage.safeParse(m).success;
const okServer = (m: unknown) => ServerMessage.safeParse(m).success;

const card = {
  id: 'c1', number: 1, sessionId: 's1', tool: 'Bash', summary: 'pnpm test', style: 'balanced', createdAt: 1, expiresAt: 2,
};

describe('permission card messages', () => {
  it('parses a card and rejects extra fields, long summaries and a bad style', () => {
    expect(PermissionCard.safeParse(card).success).toBe(true);
    expect(PermissionCard.safeParse({ ...card, extra: 1 }).success).toBe(false);
    expect(PermissionCard.safeParse({ ...card, summary: 'x'.repeat(1001) }).success).toBe(false);
    expect(PermissionCard.safeParse({ ...card, style: 'yolo' }).success).toBe(false);
    expect(PermissionCard.safeParse({ ...card, number: 0 }).success).toBe(false);
    expect(
      PermissionCard.safeParse({ ...card, learn: { exact: { kind: 'command_exact', label: 'pnpm test' }, prefix: { kind: 'command_prefix', label: 'pnpm test …' } } }).success,
    ).toBe(true);
  });

  it('answer_permission_card carries only a decision from the closed set', () => {
    for (const decision of ['once', 'always_exact', 'always_prefix', 'deny']) {
      expect(okClient({ type: 'answer_permission_card', reqId: 'r', requestId: 'c1', decision }), decision).toBe(true);
    }
    expect(okClient({ type: 'answer_permission_card', reqId: 'r', requestId: 'c1', decision: 'always' })).toBe(false);
    // the client can not hand over the text of a rule
    expect(okClient({ type: 'answer_permission_card', reqId: 'r', requestId: 'c1', decision: 'once', rule: 'rm -rf /' })).toBe(false);
  });

  it('the other new client messages are strict', () => {
    expect(okClient({ type: 'list_permission_cards', reqId: 'r' })).toBe(true);
    expect(okClient({ type: 'list_permission_cards', reqId: 'r', x: 1 })).toBe(false);
    expect(okClient({ type: 'remove_learned_rule', reqId: 'r', projectRoot: '/p', ruleId: 'abc' })).toBe(true);
    expect(okClient({ type: 'remove_learned_rule', reqId: 'r', projectRoot: '/p', ruleId: '' })).toBe(false);
    expect(okClient({ type: 'remove_learned_rule', reqId: 'r', projectRoot: '/p', ruleId: 'x'.repeat(65) })).toBe(false);
    expect(okClient({ type: 'answer_rule_suggestion', reqId: 'r', suggestionId: 's', accept: true })).toBe(true);
    expect(okClient({ type: 'answer_rule_suggestion', reqId: 'r', suggestionId: 's', accept: 'yes' })).toBe(false);
    expect(okClient({ type: 'get_permission_style', reqId: 'r' })).toBe(true);
    expect(okClient({ type: 'set_permission_style', reqId: 'r', style: 'auto' })).toBe(true);
    expect(okClient({ type: 'set_permission_style', reqId: 'r', style: 'autonomo_total' })).toBe(false);
  });

  it('the new server pushes parse', () => {
    expect(okServer({ type: 'permission_card', card })).toBe(true);
    expect(okServer({ type: 'permission_card', card: { ...card, summary: 'x'.repeat(1001) } })).toBe(false);
    for (const outcome of ['allow', 'deny', 'timeout', 'cancelled']) expect(okServer({ type: 'permission_card_resolved', requestId: 'c1', outcome }), outcome).toBe(true);
    expect(okServer({ type: 'permission_card_resolved', requestId: 'c1', outcome: 'maybe' })).toBe(false);
    expect(
      okServer({ type: 'rule_suggestion', id: 's', projectRoot: '/p', count: 3, learn: { kind: 'command_exact', label: 'pnpm test' }, text: 'Deixar sempre liberado?' }),
    ).toBe(true);
  });
});
