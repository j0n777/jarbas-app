import { describe, expect, it } from 'vitest';
import type { MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';
import { initialState, reduce, reduceWithEffects } from '../../src/renderer/state/reducers';
import { Store } from '../../src/renderer/state/store';
import type { UiAction, UiState } from '../../src/renderer/state/types';

const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg }) as MainToRenderer;
const run = (actions: UiAction[], from: UiState = { ...initialState, conn: 'open' }) => actions.reduce(reduce, from);
const msg = (id: number, role: 'user' | 'jarbas', text: string, conversationId = 'c2') => ({ id, conversationId, ts: id * 1000, role, text });
const info = (id: string, over: Record<string, unknown> = {}) => ({ id, startedAt: 1, endedAt: null, endReason: null, summary: null, ...over });
const page = (messages: unknown[], conversations: unknown[], over: Record<string, unknown> = {}) =>
  ({ messages, conversations, current: info('c2'), hasMore: false, ...over }) as never;
const kinds = (s: UiState) => s.conversation.map((i) => `${i.kind}:${i.text}`);
const memory = (id: number, text: string, status = 'ativa') => ({
  id, category: 'fato', text, status, createdAt: 1, approvedAt: 1, supersededAt: null, supersededBy: null, sourceConversationId: null,
});
const usage = { chars: 1, maxChars: 20000, count: 1, maxCount: 100 };
const proposal = (id: number) => ({
  id, status: 'pendente', reason: 'motivo\u202e', createdAt: 1, expiresAt: 2, resolvedAt: null, sourceConversationId: 'c1', untrustedContext: false,
  operations: [{ tipo: 'substituir', id: 3, categoria: 'fato', texto: 'novo\u001b[2J', anterior: { categoria: 'fato', texto: 'velho' } }],
});

describe('history in the renderer state', () => {
  it('a (re)connection asks for the history, the memories and the proposals', () => {
    const { effects } = reduceWithEffects({ ...initialState, conn: 'connecting' }, { type: 'conn', state: 'open' });
    expect(effects.map((e) => e.type)).toEqual(expect.arrayContaining(['list_messages', 'list_memories', 'list_memory_proposals']));
  });

  it('a page becomes items, with a divider (summary) after each conversation that ended', () => {
    const s = run([
      {
        type: 'ui:history_loaded',
        page: page(
          [msg(1, 'user', 'a', 'c1'), msg(2, 'jarbas', 'b', 'c1'), msg(3, 'user', 'c', 'c2')],
          [info('c1', { endedAt: 5, endReason: 'daily', summary: 'Objetivo: x' }), info('c2')],
          { hasMore: true },
        ),
      },
    ]);
    expect(kinds(s)).toEqual(['user:a', 'jarbas:b', 'divider:Objetivo: x', 'user:c']);
    expect(s.history).toEqual({ loaded: true, hasMore: true, oldestId: 1, currentConversationId: 'c2' });
  });

  it('older pages go on top, without duplicates, with the boundary divider', () => {
    let s = run([{ type: 'ui:history_loaded', page: page([msg(3, 'user', 'c', 'c2')], [info('c2')], { hasMore: true }) }]);
    s = reduce(s, {
      type: 'ui:history_prepended',
      page: page([msg(1, 'user', 'a', 'c1'), msg(2, 'jarbas', 'b', 'c1'), msg(3, 'user', 'c', 'c2')], [info('c1', { endedAt: 5, summary: 'S' }), info('c2')]),
    });
    expect(kinds(s)).toEqual(['user:a', 'jarbas:b', 'divider:S', 'user:c']);
    expect(s.history).toMatchObject({ hasMore: false, oldestId: 1 });
  });

  it('a stale or out-of-order older page (nothing older than what is shown) is dropped', () => {
    const s0 = run([{ type: 'ui:history_loaded', page: page([msg(3, 'user', 'c', 'c2'), msg(4, 'jarbas', 'd', 'c2')], [info('c2')], { hasMore: true }) }]);
    const s = reduce(s0, { type: 'ui:history_prepended', page: page([msg(3, 'user', 'c', 'c2'), msg(5, 'user', 'e', 'c2')], [info('c2')]) });
    expect(s).toBe(s0);
    expect(reduce({ ...initialState, conn: 'open' }, { type: 'ui:history_prepended', page: page([msg(1, 'user', 'a', 'c1')], [info('c1')]) }).conversation).toEqual([]);
  });

  it('an older page never adds a second divider for a boundary already shown', () => {
    // The first page already shows the end of c1 (its divider); the older page overlaps it.
    const c1 = info('c1', { endedAt: 5, summary: 'S' });
    let s = run([{ type: 'ui:history_loaded', page: page([msg(2, 'jarbas', 'b', 'c1'), msg(3, 'user', 'c', 'c2')], [c1, info('c2')], { hasMore: true }) }]);
    expect(kinds(s)).toEqual(['jarbas:b', 'divider:S', 'user:c']);
    s = reduce(s, { type: 'ui:history_prepended', page: page([msg(1, 'user', 'a', 'c1'), msg(2, 'jarbas', 'b', 'c1'), msg(3, 'user', 'c', 'c2')], [c1, info('c2')]) });
    expect(kinds(s)).toEqual(['user:a', 'jarbas:b', 'divider:S', 'user:c']);
    expect(s.history).toMatchObject({ oldestId: 1, hasMore: false });
  });

  it('Review Focus 5: the optimistic line and the stored push are one bubble (stored text wins); same for the answer', () => {
    let s = run([
      { type: 'ui:user_say', text: 'oi sk-ant-api03-xxxxxxxxxxxxxxxxxxxx', at: 1, ref: 'say:1' },
      push({ type: 'conversation_update', change: { kind: 'message', message: msg(10, 'user', 'oi [REDACTED]') } }),
      push({ type: 'brain_message', text: 'olá', final: true }),
      push({ type: 'conversation_update', change: { kind: 'message', message: msg(11, 'jarbas', 'olá') } }),
    ]);
    expect(kinds(s)).toEqual(['user:oi [REDACTED]', 'jarbas:olá']);
    s = reduce(s, push({ type: 'conversation_update', change: { kind: 'message', message: msg(11, 'jarbas', 'olá') } }));
    expect(s.conversation).toHaveLength(2);
    s = reduce(s, push({ type: 'conversation_update', change: { kind: 'message', message: msg(12, 'user', 'do console') } }));
    expect(kinds(s).at(-1)).toBe('user:do console');
    expect(s.history.currentConversationId).toBe('c2');
  });

  it('lines answered locally (typed "confirmo N") or never sent never take a stored message', () => {
    const s = run([
      { type: 'ui:user_say', text: 'confirmo 2', at: 1, ref: 'say:1' },
      { type: 'ui:notice', text: 'proposta #2 aprovada', ref: 'say:1' },
      { type: 'ui:user_say', text: 'falhou', at: 2, ref: 'say:2' },
      { type: 'ui:user_say_failed', ref: 'say:2' },
      { type: 'ui:user_say', text: 'oi', at: 3, ref: 'say:3' },
      push({ type: 'conversation_update', change: { kind: 'message', message: msg(5, 'user', 'oi') } }),
    ]);
    expect(kinds(s)).toEqual(['user:confirmo 2', 'system:proposta #2 aprovada', 'user:falhou', 'user:oi']);
    const ids = s.conversation.map((i) => (i.kind === 'user' ? (i.messageId ?? null) : null));
    expect(ids).toEqual([null, null, null, 5]);
  });

  it('a rotation adds a divider; a deletion reloads the history from the daemon', () => {
    const s = run([push({ type: 'conversation_update', change: { kind: 'rotated', closed: info('c2', { endedAt: 9, endReason: 'manual', summary: 'Resumo' }) } })]);
    expect(kinds(s)).toEqual(['divider:Resumo']);
    expect(s.history.currentConversationId).toBeUndefined();
    for (const change of [{ kind: 'deleted', conversationId: 'c2' }, { kind: 'cleared' }]) {
      expect(reduceWithEffects(s, push({ type: 'conversation_update', change })).effects).toEqual([{ type: 'list_messages' }]);
    }
  });

  it('a rotation pushed before the stored triggering line puts the divider above the optimistic line (one bubble)', () => {
    const s = run([
      { type: 'ui:user_say', text: 'nova', at: 1, ref: 'say:1' },
      push({ type: 'conversation_update', change: { kind: 'rotated', closed: info('c1', { endedAt: 9, endReason: 'daily', summary: 'Resumo' }) } }),
      push({ type: 'conversation_update', change: { kind: 'message', message: msg(20, 'user', 'nova', 'c3') } }),
    ]);
    expect(kinds(s)).toEqual(['divider:Resumo', 'user:nova']);
    expect(s.conversation[1]).toMatchObject({ kind: 'user', messageId: 20, conversationId: 'c3' });
    expect(s.history.currentConversationId).toBe('c3');
  });

  it('a rotation goes after confirmed, failed and local lines (only the trailing unconfirmed run moves below it)', () => {
    const s = run([
      { type: 'ui:user_say', text: 'confirmo 2', at: 1, ref: 'say:1' },
      { type: 'ui:notice', text: 'ok', ref: 'say:1' },
      { type: 'ui:user_say', text: 'x', at: 2, ref: 'say:2' },
      { type: 'ui:user_say_failed', ref: 'say:2' },
      push({ type: 'conversation_update', change: { kind: 'rotated', closed: info('c1', { endedAt: 9, summary: 'R' }) } }),
    ]);
    expect(kinds(s)).toEqual(['user:confirmo 2', 'system:ok', 'user:x', 'divider:R']);
  });

  it('real daemon flow: the closing turn status lines come before the rotation; the divider still goes above the user line', () => {
    const s = run([
      push({ type: 'conversation_update', change: { kind: 'message', message: msg(1, 'user', 'antes', 'c1') } }),
      push({ type: 'conversation_update', change: { kind: 'message', message: msg(2, 'jarbas', 'ok', 'c1') } }),
      { type: 'ui:user_say', text: 'nova', at: 3, ref: 'say:1' },
      push({ type: 'brain_status', status: 'thinking', detail: 'organizando a memória…' }),
      push({ type: 'brain_status', status: 'idle' }),
      push({ type: 'conversation_update', change: { kind: 'rotated', closed: info('c1', { endedAt: 9, endReason: 'daily', summary: 'Resumo' }) } }),
      push({ type: 'conversation_update', change: { kind: 'message', message: msg(20, 'user', 'nova', 'c3') } }),
    ]);
    expect(kinds(s)).toEqual(['user:antes', 'jarbas:ok', 'divider:Resumo', 'user:nova', 'system:organizando a memória…']);
    expect(s.conversation.filter((i) => i.kind === 'user')).toHaveLength(2);
    expect(s.conversation[3]).toMatchObject({ kind: 'user', messageId: 20, conversationId: 'c3' });
  });

  it('stored text is sanitized (no escapes, no bidi)', () => {
    const s = run([push({ type: 'conversation_update', change: { kind: 'message', message: msg(1, 'jarbas', 'a\u001b[31mb\u202ec') } })]);
    expect(kinds(s)).toEqual(['jarbas:abc']);
  });
});

describe('memories and proposals in the renderer state', () => {
  it('keeps only the active memories, sanitized, and the usage', () => {
    const s = run([push({ type: 'memory_update', list: { memories: [memory(1, 'a\u202e'), memory(2, 'b', 'substituida')], usage } })]);
    expect(s.memories.map((m) => m.text)).toEqual(['a']);
    expect(s.memoryUsage.count).toBe(1);
  });

  it('pending proposals (sanitized, deduplicated) and their resolution feedback', () => {
    let s = run([push({ type: 'memory_proposal', proposal: proposal(7) }), push({ type: 'memory_proposal', proposal: proposal(7) })]);
    expect(s.proposals).toHaveLength(1);
    expect(s.proposals[0]!.reason).toBe('motivo');
    expect(s.proposals[0]!.operations[0]).toMatchObject({ texto: 'novo', anterior: { texto: 'velho' } });
    s = reduce(s, { type: 'ui:at', at: 5000, action: push({ type: 'memory_proposal_resolved', id: 7, status: 'aprovada', by: 'user' }) });
    expect(s.proposals).toEqual([]);
    expect(s.proposalResolutions).toEqual([expect.objectContaining({ outcome: 'aprovada', at: 5000 })]);
  });

  it('Review Focus 5: after a reconnection the proposals and the memories come from the daemon again', () => {
    let s = run([push({ type: 'memory_proposal', proposal: proposal(7) })]);
    s = reduce(s, { type: 'ui:proposals_loaded', proposals: [proposal(8)] as never });
    expect(s.proposals.map((p) => p.id)).toEqual([8]);
    s = reduce(s, { type: 'ui:memories_loaded', list: { memories: [memory(4, 'x')], usage } as never });
    expect(s.memories.map((m) => m.id)).toEqual([4]);
  });

  it('the store turns the re-list answers into state', () => {
    const sent: RendererToMainInput[] = [];
    const store = new Store((m) => void sent.push(m));
    store.handle({ type: 'conn', state: 'open' });
    const idOf = (type: string) => {
      const m = sent.find((x) => x.type === 'request' && x.req.type === type);
      if (!m || m.type !== 'request') throw new Error(`no ${type} request`);
      return m.id;
    };
    store.handle({ type: 'response', id: idOf('list_messages'), ok: true, result: page([msg(1, 'user', 'oi')], [info('c2')]) });
    store.handle({ type: 'response', id: idOf('list_memories'), ok: true, result: { memories: [memory(1, 'a')], usage } });
    store.handle({ type: 'response', id: idOf('list_memory_proposals'), ok: true, result: [proposal(7)] });
    const s = store.getState();
    expect(kinds(s)).toEqual(['user:oi']);
    expect(s.memories).toHaveLength(1);
    expect(s.proposals).toHaveLength(1);
  });
});
