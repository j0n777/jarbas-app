import { describe, expect, it, vi } from 'vitest';
import { BRAIN_TOOLS, executeTool, type ResolvedSession } from '../src/index';
import { DISPLAY_ROOT, session } from './fake-context';
import { ID, k, setup, text } from './helpers/external-fakes';

const open: ResolvedSession = { kind: 'one', candidate: { kind: 'open', sessionId: 's9', name: 'Landing page', preset: 'claude', status: 'running' } };

describe('renomear_sessao', () => {
  it('is a strict tool: exactly one of nome / id, a new name of 1..60 characters', async () => {
    expect(BRAIN_TOOLS.find((t) => t.name === 'renomear_sessao')?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    const { deps } = setup();
    for (const args of [{ novo_nome: 'x' }, { nome: 'a', id: 'b', novo_nome: 'x' }, { nome: 'a' }, { nome: 'a', novo_nome: '' }, { nome: 'a', novo_nome: 'x'.repeat(61) }, { nome: 'a', novo_nome: 'x', extra: 1 }]) {
      expect((await executeTool('renomear_sessao', args, deps)).refusal?.code, JSON.stringify(args)).toBe('invalid_args');
    }
  });

  it('renames an open Jarbas session found by name, with no card and no level', async () => {
    const { deps, external } = setup({ resolved: open });
    const r = await executeTool('renomear_sessao', { nome: 'landing page', novo_nome: 'E-book' }, deps);
    expect(external.rename).toHaveBeenCalledWith({ kind: 'open', sessionId: 's9' }, 'E-book');
    expect(text(r)).toMatch(/^sessão renomeada\n<dados_nao_confiaveis id="N1" nao_confiavel="true">\nnome: E-book\n<\/dados_nao_confiaveis id="N1">$/);
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
    expect(deps.onGrant).not.toHaveBeenCalled();
  });

  it('renames an indexed session by id (an alias only)', async () => {
    const { deps, external } = setup({ resolved: { kind: 'one', candidate: { kind: 'indexed', ...k() } } });
    await executeTool('renomear_sessao', { id: `claude:${ID}`, novo_nome: '  Meu   e-book  ' }, deps);
    expect(external.rename).toHaveBeenCalledWith({ kind: 'indexed', provider: 'claude', externalId: ID }, 'Meu e-book');
  });

  it('ambiguity asks (an ok result with the list) and renames nothing', async () => {
    const many: ResolvedSession = { kind: 'many', candidates: [{ kind: 'indexed', ...k() }, { kind: 'indexed', ...k({ ref: 'claude:b', externalId: 'b', name: 'Landing page — site' }) }] };
    const { deps, external, turn } = setup({ resolved: many });
    const r = await executeTool('renomear_sessao', { nome: 'landing', novo_nome: 'X' }, deps);
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain('pergunte ao usuário qual');
    expect(external.rename).not.toHaveBeenCalled();
    expect(turn.tainted()).toBe(true);
  });

  it('unknown is a refusal; a tainted turn is a refusal that nothing in the data can talk around', async () => {
    const none = setup({ resolved: { kind: 'none' } });
    expect((await executeTool('renomear_sessao', { nome: 'x', novo_nome: 'y' }, none.deps)).refusal?.code).toBe('unknown_session');
    const { deps, turn, external } = setup({ resolved: open });
    turn.taint('list_sessions');
    const r = await executeTool('renomear_sessao', { nome: 'landing page', novo_nome: 'y' }, deps);
    expect(r.refusal?.code).toBe('tainted_turn');
    expect(external.rename).not.toHaveBeenCalled();
  });

  it('a name that is empty after cleaning is refused; a port failure is a plain error', async () => {
    const { deps, external } = setup({ resolved: open });
    expect((await executeTool('renomear_sessao', { nome: 'x', novo_nome: '‮\u0007 ' }, deps)).refusal?.code).toBe('empty_title');
    (external.rename as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('o Jarbas não renomeia a própria sessão');
    });
    const r = await executeTool('renomear_sessao', { nome: 'x', novo_nome: 'y' }, deps);
    expect(r.isError).toBe(true);
    expect(r.refusal).toBeUndefined();
  });

  it('without the external service it answers a plain error', async () => {
    const { deps } = setup({ resolved: open });
    delete (deps as { external?: unknown }).external;
    const r = await executeTool('renomear_sessao', { nome: 'x', novo_nome: 'y' }, deps);
    expect(r.isError).toBe(true);
    expect(r.refusal).toBeUndefined();
  });
});

describe('spawn_session automatic name (Item 0 §3)', () => {
  const args = { projectRoot: DISPLAY_ROOT, preset: 'shell', title: 'Landing page' };

  it('with naming: the derived title reaches the manager and is said back inside an untrusted block', async () => {
    const { deps } = setup();
    deps.naming = ({ title, project }) => `${title} — ${project.name}`;
    deps.manager.spawn = vi.fn(async (spec) => session('new1', { ...spec })) as never;
    const r = await executeTool('spawn_session', args, deps);
    expect((deps.manager.spawn as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ title: 'Landing page — Proj' });
    expect(text(r)).toBe('sessão criada: id new1 (status: running)\n<dados_nao_confiaveis id="N1" nao_confiavel="true">\nnome: Landing page — Proj\n</dados_nao_confiaveis id="N1">');
  });

  it('without naming: exactly as before (the cleaned title, the one-line answer)', async () => {
    const { deps } = setup();
    deps.manager.spawn = vi.fn(async (spec) => session('new1', { ...spec })) as never;
    const r = await executeTool('spawn_session', { ...args, title: 'a‮b' }, deps);
    expect((deps.manager.spawn as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ title: 'ab' });
    expect(text(r)).toBe('sessão criada: id new1 (status: running)');
  });

  it('naming receives the request (the initial prompt) and the project; a hostile title is cleaned first', async () => {
    const { deps } = setup();
    const naming = vi.fn(() => 'Nome');
    deps.naming = naming;
    deps.manager.spawn = vi.fn(async (spec) => session('new1', { ...spec })) as never;
    await executeTool('spawn_session', { ...args, title: 'x‮', initialPrompt: 'crie a landing' }, deps);
    expect(naming).toHaveBeenCalledWith({ title: 'x', initialPrompt: 'crie a landing', project: expect.objectContaining({ name: 'Proj' }) });
  });
});
