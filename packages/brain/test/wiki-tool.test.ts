import type { AutonomyLevel } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import { type BrainAction, type BrainWikiPort, BrainPolicy, BRAIN_TOOLS, executeTool, type ToolDeps, type ToolResult, TurnTaint, WIKI_READ_MAX } from '../src/index';
import { fakeContext } from './fake-context';

const text = (r: ToolResult) => r.content.map((c) => c.text).join('');

function setup(wiki?: BrainWikiPort) {
  const { ctx } = fakeContext();
  const policy = new BrainPolicy(ctx);
  const turn = new TurnTaint();
  const requestConfirmation = vi.fn<ToolDeps['requestConfirmation']>(async () => true);
  const onGrant = vi.fn();
  const notify = vi.fn();
  const manager = { list: () => [], readSession: vi.fn(), spawn: vi.fn(), send: vi.fn(), stop: vi.fn() } as unknown as ToolDeps['manager'];
  const deps: ToolDeps = { policy, manager, notify, requestConfirmation, onGrant, turn, ...(wiki ? { wiki } : {}) };
  return { deps, policy, turn, requestConfirmation, onGrant, notify };
}

describe('jarbas_wiki — definition', () => {
  it('is a plain-object, strict, PT-BR tool', () => {
    const t = BRAIN_TOOLS.find((x) => x.name === 'jarbas_wiki')!;
    expect(t).toBeDefined();
    expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys((t.inputSchema as { properties: object }).properties).sort()).toEqual(['acao', 'consulta', 'id', 'secao']);
    expect(t.description).toMatch(/manual/);
  });
});

describe('jarbas_wiki — buscar', () => {
  it('lists the best pages with their path in the Menu, first the right one', async () => {
    const { deps, turn, requestConfirmation, onGrant } = setup();
    const r = await executeTool('jarbas_wiki', { acao: 'buscar', consulta: 'importar as sessões do claude code' }, deps);
    expect(r.isError).toBeUndefined();
    expect(r.refusal).toBeUndefined();
    const out = text(r);
    expect(out).toMatch(/^1\. sessoes-externas — Sessões externas — Menu → Trabalho → Sessões externas \(seção mais próxima: /);
    expect(out.split('\n').filter((l) => /^\d\. /.test(l)).length).toBeLessThanOrEqual(3);
    // trusted app content: not wrapped, no taint, nothing asked or granted
    expect(out).not.toContain('nao_confiavel');
    expect(turn.tainted()).toBe(false);
    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(onGrant).not.toHaveBeenCalled();
  });

  it('says so when nothing matches', async () => {
    const { deps } = setup();
    const r = await executeTool('jarbas_wiki', { acao: 'buscar', consulta: 'xyzzyplugh' }, deps);
    expect(r.isError).toBeUndefined();
    expect(text(r)).toMatch(/nenhuma página/);
  });
});

describe('jarbas_wiki — ler', () => {
  it('reads a page, or one section, within the cap', async () => {
    const { deps } = setup();
    const page = await executeTool('jarbas_wiki', { acao: 'ler', id: 'voz' }, deps);
    expect(page.isError).toBeUndefined();
    expect(text(page).length).toBeLessThanOrEqual(WIKI_READ_MAX);
    expect(text(page)).toContain('Menu → Voz e autonomia → Voz');
    const part = await executeTool('jarbas_wiki', { acao: 'ler', id: 'backup', secao: 'limites' }, deps);
    expect(text(part)).toContain('## Limites e segurança');
    expect(text(part)).not.toContain('## Como usar por voz');
  });

  it('fails clearly for an unknown page or section', async () => {
    const { deps, policy } = setup();
    const a = await executeTool('jarbas_wiki', { acao: 'ler', id: 'nada' }, deps);
    expect(a.isError).toBe(true);
    expect(a.refusal).toBeUndefined();
    expect(text(a)).toMatch(/página desconhecida/);
    const b = await executeTool('jarbas_wiki', { acao: 'ler', id: 'backup', secao: 'xyz' }, deps);
    expect(b.isError).toBe(true);
    expect(text(b)).toMatch(/seção desconhecida/);
    expect(policy.lockedOut()).toBe(false);
  });

  it('uses the port it is given', async () => {
    const wiki: BrainWikiPort = {
      search: vi.fn(() => [{ id: 'x', titulo: 'X', onde: 'Menu → X', secao: 'O que é' }]),
      read: vi.fn(() => ({ ok: true as const, id: 'x', texto: 'conteúdo', cortado: false })),
    };
    const { deps } = setup(wiki);
    expect(text(await executeTool('jarbas_wiki', { acao: 'buscar', consulta: 'algo' }, deps))).toContain('1. x — X — Menu → X');
    expect(text(await executeTool('jarbas_wiki', { acao: 'ler', id: 'x', secao: 'faq' }, deps))).toBe('conteúdo');
    expect(wiki.search).toHaveBeenCalledWith('algo', 3);
    expect(wiki.read).toHaveBeenCalledWith('x', 'faq');
  });
});

describe('jarbas_wiki — arguments', () => {
  it.each([
    [{}],
    [{ acao: 'buscar' }],
    [{ acao: 'buscar', consulta: '' }],
    [{ acao: 'buscar', consulta: 'x'.repeat(201) }],
    [{ acao: 'buscar', consulta: 'a', id: 'backup' }],
    [{ acao: 'buscar', consulta: 'a', secao: 'voz' }],
    [{ acao: 'ler' }],
    [{ acao: 'ler', id: '' }],
    [{ acao: 'ler', id: 'a'.repeat(65) }],
    [{ acao: 'ler', id: 'backup', consulta: 'a' }],
    [{ acao: 'ler', id: 'backup', secao: 'a'.repeat(81) }],
    [{ acao: 'apagar', id: 'backup' }],
    [{ acao: 'ler', id: 'backup', extra: 1 }],
    [{ acao: 'ler', id: 7 }],
    [null],
    [[]],
  ])('rejects %j as invalid_args', async (args) => {
    const { deps } = setup();
    const r = await executeTool('jarbas_wiki', args, deps);
    expect(r.isError).toBe(true);
    expect(r.refusal?.code).toBe('invalid_args');
  });

  it('accepts a query of exactly 200 characters', async () => {
    const { deps } = setup();
    const r = await executeTool('jarbas_wiki', { acao: 'buscar', consulta: 'backup '.repeat(28).slice(0, 200) }, deps);
    expect(r.refusal).toBeUndefined();
  });
});

describe('jarbas_wiki — policy', () => {
  const actions: BrainAction[] = [
    { type: 'jarbas_wiki', acao: 'buscar', consulta: 'backup' },
    { type: 'jarbas_wiki', acao: 'ler', id: 'backup' },
    { type: 'jarbas_wiki', acao: 'ler', id: 'backup', secao: 'faq' },
  ];
  it.each(['planejar', 'perguntar', 'automatico', 'autonomo_total'] as AutonomyLevel[])('allows it at "%s" without a grant or a confirmation', (level) => {
    const { policy } = setup();
    for (const a of actions) expect(policy.evaluate(a, level), `${level} ${a.type}`).toEqual({ kind: 'allow' });
  });

  it('counts against the rate limit like the other reads', () => {
    const { ctx } = fakeContext();
    const policy = new BrainPolicy(ctx, { maxActionsPerMinute: 2, maxRefusalsPerMinute: 100 });
    expect(policy.check(actions[0]!).kind).toBe('allow');
    expect(policy.check(actions[1]!).kind).toBe('allow');
    expect(policy.check(actions[0]!).kind).toBe('refuse');
  });
});
