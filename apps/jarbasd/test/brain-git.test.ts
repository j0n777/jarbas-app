import type { ServerMessage, SessionInfo } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createBrainGitPort } from '../src/brain-git';
import { isControlOnlyPush } from '../src/server';

const session = { id: 's1', title: 'T', role: 'worker' } as SessionInfo;

function world(over: { view?: (id: string, file?: string) => Promise<{ ok: true; text: string } | { ok: false; reason: string }> } = {}) {
  const sent: ServerMessage[] = [];
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const brainView = vi.fn(over.view ?? (async () => ({ ok: true as const, text: 'ramo: x\n- a.ts | modificado | +1 -0' })));
  const port = createBrainGitPort({
    review: { brainView },
    sessions: { get: (id) => (id === 's1' ? session : undefined) },
    broadcast: (m) => sent.push(m),
    audit: (actor, action, detail) => audits.push({ actor, action, detail }),
  });
  return { port, sent, audits, brainView };
}

describe('the brain\'s git port (daemon side)', () => {
  it('view asks the review service for exactly the session and file; the audit has the id and whether it worked, never a name or a diff', async () => {
    const { port, brainView, audits } = world();
    const r = await port.view({ sessionId: 's1', arquivo: 'src/secret-plan.ts' });
    expect(r).toEqual({ ok: true, text: 'ramo: x\n- a.ts | modificado | +1 -0' });
    expect(brainView).toHaveBeenCalledWith('s1', 'src/secret-plan.ts');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor: 'brain', action: 'brain_git_view', detail: { sessionId: 's1', ok: true, diff: true } });
    expect(JSON.stringify(audits)).not.toMatch(/secret-plan|modificado/);
  });

  it('view without a file passes no file; a refusal keeps its reason and is audited as not ok', async () => {
    const { port, brainView, audits } = world({ view: async () => ({ ok: false, reason: 'esta pasta não é um repositório git' }) });
    expect(await port.view({ sessionId: 's1' })).toEqual({ ok: false, reason: 'esta pasta não é um repositório git' });
    expect(brainView).toHaveBeenCalledWith('s1', undefined);
    expect(audits[0]).toMatchObject({ detail: { ok: false, diff: false } });
  });

  it('propose broadcasts one git_proposal with the session id and the message, and nothing else; the audit has the size only', async () => {
    const { port, sent, audits } = world();
    expect(await port.propose({ sessionId: 's1', mensagem: 'feat: add the thing' })).toEqual({ ok: true });
    expect(sent).toEqual([{ type: 'git_proposal', sessionId: 's1', message: 'feat: add the thing' }]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor: 'brain', action: 'brain_git_propose', detail: { sessionId: 's1', chars: 19 } });
    expect(JSON.stringify(audits)).not.toContain('the thing');
  });

  it('propose for a session that is gone is refused and sends nothing', async () => {
    const { port, sent } = world();
    expect(await port.propose({ sessionId: 'nope', mensagem: 'x' })).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
  });

  it('the port offers no commit, push or pull request', () => {
    expect(Object.keys(world().port).sort()).toEqual(['propose', 'view']);
  });

  it('git_proposal is a control-only push: a read client never gets it', () => {
    expect(isControlOnlyPush('git_proposal')).toBe(true);
  });
});
