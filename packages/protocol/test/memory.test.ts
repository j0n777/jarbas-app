import { describe, expect, it } from 'vitest';
import { ClientMessage, ConversationChange, MemoryProposal, ProposalOp, ServerMessage } from '../src/index';

const ok = (m: unknown) => ClientMessage.safeParse(m).success;
const memory = {
  id: 3, category: 'preferencia', text: 'Prefere respostas curtas.', status: 'ativa',
  createdAt: 1, approvedAt: 2, supersededAt: null, supersededBy: null, sourceConversationId: null,
};
const proposal = {
  id: 7, status: 'pendente', reason: 'o usuário pediu', createdAt: 1, expiresAt: 2, resolvedAt: null, sourceConversationId: 'c1', untrustedContext: true,
  operations: [
    { tipo: 'adicionar', categoria: 'fato', texto: 'Usa Windows.' },
    { tipo: 'substituir', id: 3, categoria: 'preferencia', texto: 'Prefere respostas bem curtas.', anterior: { categoria: 'preferencia', texto: 'Prefere respostas curtas.' } },
    { tipo: 'remover', id: 4, anterior: { categoria: 'pessoa', texto: 'Ana é a sócia.' } },
  ],
};

describe('protocol v5 — conversations and memory', () => {
  it('a proposal always says whether its conversation read untrusted content (ASI06 provenance)', () => {
    expect(MemoryProposal.parse(proposal).untrustedContext).toBe(true);
    const { untrustedContext: _, ...without } = proposal;
    expect(MemoryProposal.safeParse(without).success).toBe(false);
    expect(MemoryProposal.safeParse({ ...proposal, untrustedContext: 'sim' }).success).toBe(false);
  });

  it('bounds list_messages (default 50, at most 100, positive before)', () => {
    expect(ClientMessage.parse({ type: 'list_messages', reqId: 'r' })).toMatchObject({ limit: 50 });
    expect(ok({ type: 'list_messages', reqId: 'r', before: 7, limit: 100 })).toBe(true);
    expect(ok({ type: 'list_messages', reqId: 'r', limit: 101 })).toBe(false);
    expect(ok({ type: 'list_messages', reqId: 'r', before: 0 })).toBe(false);
    expect(ok({ type: 'list_messages', reqId: 'r', before: 1.5 })).toBe(false);
  });

  it('bounds search_messages (non-empty query ≤ 200, limit ≤ 20)', () => {
    expect(ClientMessage.parse({ type: 'search_messages', reqId: 'r', query: 'avião' })).toMatchObject({ limit: 20 });
    expect(ok({ type: 'search_messages', reqId: 'r', query: 'x', limit: 21 })).toBe(false);
    expect(ok({ type: 'search_messages', reqId: 'r', query: '' })).toBe(false);
    expect(ok({ type: 'search_messages', reqId: 'r', query: 'x'.repeat(201) })).toBe(false);
    expect(ok({ type: 'search_messages', reqId: 'r', query: 'x', since: 1, until: 2 })).toBe(true);
  });

  it('accepts the memory, proposal and soul messages within their bounds', () => {
    expect(ok({ type: 'add_memory', reqId: 'r', category: 'fato', text: 'Usa Windows.' })).toBe(true);
    expect(ok({ type: 'add_memory', reqId: 'r', category: 'segredo', text: 'x' })).toBe(false);
    expect(ok({ type: 'add_memory', reqId: 'r', category: 'fato', text: 'x'.repeat(1001) })).toBe(false);
    expect(ok({ type: 'update_memory', reqId: 'r', id: 3, text: 'y' })).toBe(true);
    expect(ok({ type: 'update_memory', reqId: 'r', id: 0, text: 'y' })).toBe(false);
    expect(ok({ type: 'delete_memory', reqId: 'r', id: 3 })).toBe(true);
    expect(ok({ type: 'resolve_memory_proposal', reqId: 'r', id: 7, approve: true })).toBe(true);
    expect(ok({ type: 'resolve_memory_proposal', reqId: 'r', id: 7 })).toBe(false);
    expect(ok({ type: 'set_soul', reqId: 'r', text: 'x'.repeat(2000) })).toBe(true);
    expect(ok({ type: 'set_soul', reqId: 'r', text: 'x'.repeat(2001) })).toBe(false);
    expect(ok({ type: 'set_soul', reqId: 'r', text: '' })).toBe(true);
    for (const type of ['delete_all_history', 'new_conversation', 'list_memory_proposals', 'get_soul', 'list_memories']) {
      expect(ok({ type, reqId: 'r' }), type).toBe(true);
    }
    expect(ok({ type: 'delete_conversation', reqId: 'r', id: 'c1' })).toBe(true);
    expect(ok({ type: 'delete_conversation', reqId: 'r', id: '' })).toBe(false);
  });

  it('replace and remove operations always carry the previous text (old → new view)', () => {
    expect(MemoryProposal.safeParse(proposal).success).toBe(true);
    expect(ProposalOp.safeParse({ tipo: 'remover', id: 4 }).success).toBe(false);
    expect(ProposalOp.safeParse({ tipo: 'substituir', id: 4, categoria: 'fato', texto: 'x' }).success).toBe(false);
    expect(ProposalOp.safeParse({ tipo: 'adicionar', categoria: 'fato', texto: 'x'.repeat(201) }).success).toBe(false);
  });

  it('memory_proposal_resolved refuses an unknown or missing "by"', () => {
    const push = (by: unknown) => ServerMessage.safeParse({ type: 'memory_proposal_resolved', id: 7, status: 'aprovada', by }).success;
    for (const by of ['user', 'timeout', 'stale']) expect(push(by), by).toBe(true);
    for (const by of ['brain', 'voz', '', 'User', 1, null, undefined]) expect(push(by), String(by)).toBe(false);
  });

  it('a proposal has 1 to 10 operations: 0 and 11 are refused, in the record and in the push', () => {
    const withOps = (n: number) => ({ ...proposal, operations: Array.from({ length: n }, () => proposal.operations[0]) });
    for (const [n, valid] of [[0, false], [1, true], [10, true], [11, false]] as const) {
      expect(MemoryProposal.safeParse(withOps(n)).success, String(n)).toBe(valid);
      expect(ServerMessage.safeParse({ type: 'memory_proposal', proposal: withOps(n) }).success, String(n)).toBe(valid);
    }
  });

  it('validates the new pushes', () => {
    const push = (m: unknown) => ServerMessage.safeParse(m).success;
    expect(push({ type: 'memory_update', list: { memories: [memory], usage: { chars: 25, maxChars: 20000, count: 1, maxCount: 100 } } })).toBe(true);
    expect(push({ type: 'memory_proposal', proposal })).toBe(true);
    expect(push({ type: 'memory_proposal_resolved', id: 7, status: 'aprovada', by: 'user' })).toBe(true);
    expect(push({ type: 'memory_proposal_resolved', id: 7, status: 'pendente', by: 'user' })).toBe(false);
    const message = { id: 1, conversationId: 'c1', ts: 5, role: 'user', text: 'oi' };
    const info = { id: 'c1', startedAt: 1, endedAt: 9, endReason: 'manual', summary: 'Objetivo: x' };
    for (const change of [{ kind: 'message', message }, { kind: 'rotated', closed: info }, { kind: 'deleted', conversationId: 'c1' }, { kind: 'cleared' }]) {
      expect(ConversationChange.safeParse(change).success, change.kind).toBe(true);
      expect(push({ type: 'conversation_update', change }), change.kind).toBe(true);
    }
    expect(push({ type: 'conversation_update', change: { kind: 'message', message: { ...message, role: 'system' } } })).toBe(false);
  });
});
