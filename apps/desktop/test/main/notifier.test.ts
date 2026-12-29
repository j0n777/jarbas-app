import type { ServerMessage } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { createNotifier } from '../../src/main/notifier';

const session = (id: string, title: string): ServerMessage => ({
  type: 'session_update',
  session: { id, title, kind: 'pty', preset: 'claude', projectRoot: 'C:\\p', nodeId: 'n', role: 'worker', status: 'running', createdAt: 1, updatedAt: 1 },
});
const ev = (sessionId: string, event: Extract<ServerMessage, { type: 'event' }>['stored']['event']): ServerMessage => ({
  type: 'event',
  stored: { seq: 1, sessionId, ts: 1, event },
});

function setup(focused: boolean) {
  const shown: Array<{ title: string; body: string }> = [];
  const n = createNotifier({ isFocused: () => focused, show: (title, body) => void shown.push({ title, body }) });
  return { n, shown };
}

describe('notifier', () => {
  it('notifies pending approvals, brain confirmations, done and error when unfocused', () => {
    const { n, shown } = setup(false);
    n(session('s1', 'Minha tarefa'));
    n(ev('s1', { type: 'permission_request', request: { id: 'r', tool: 'Bash', input: {}, summary: 'rm -rf x' } }));
    n({ type: 'brain_request', request: { id: 'b', action: 'spawn_session', summary: 'abrir sessão', createdAt: 1, expiresAt: 2 } });
    n(ev('s1', { type: 'done', summary: 'pronto' }));
    n(ev('s2', { type: 'error', message: 'falhou' }));
    n(ev('s1', { type: 'output', stream: 'stdout', text: 'noise' }));
    n({ type: 'brain_status', status: 'idle' });
    expect(shown.map((s) => s.title)).toEqual(['Aprovação pendente', 'Jarbas pede confirmação', 'Sessão concluída', 'Erro na sessão']);
    expect(shown[0]!.body).toContain('Minha tarefa');
    expect(shown[3]!.body).toContain('falhou');
  });

  it('stays quiet while the window is focused', () => {
    const { n, shown } = setup(true);
    n(ev('s1', { type: 'done' }));
    expect(shown).toEqual([]);
  });

  it('sanitises agent-controlled text', () => {
    const { n, shown } = setup(false);
    n(session('s1', 'a\u001b[31mred\u202e\nline'));
    n(ev('s1', { type: 'error', message: `x\u0007${'y'.repeat(500)}` }));
    const body = shown[0]!.body;
    expect(body).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(body.length).toBeLessThanOrEqual(260);
  });

  it('a memory proposal is notified while the window is not focused (reason sanitized)', () => {
    const shown: [string, string][] = [];
    const notify = createNotifier({ isFocused: () => false, show: (t, b) => void shown.push([t, b]) });
    notify({
      type: 'memory_proposal',
      proposal: { id: 7, status: 'pendente', reason: 'guardar\u001b[2J preferência', createdAt: 1, expiresAt: 2, resolvedAt: null, sourceConversationId: null, untrustedContext: false, operations: [{ tipo: 'adicionar', categoria: 'fato', texto: 'x' }] },
    });
    expect(shown).toEqual([['Jarbas propõe uma memória', 'guardar preferência']]);
  });
});
