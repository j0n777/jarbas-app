import type { Grounder } from '@jarbas/brain';
import { describe, expect, it, vi } from 'vitest';
import { Store } from '@jarbas/core';
import { DayCounter } from '../src/day-counter';
import { GROUNDING_DAILY_CALLS, GROUNDING_JEV_STATE_MAX, MemoryGrounder, type MemoryGrounderOptions } from '../src/memory-grounder';

const item = (texto: string) => ({ kind: 'adicionar' as const, categoria: 'preferencia', texto });
const input = (n = 1) => ({ items: Array.from({ length: n }, (_, i) => item(`Memória número ${i + 1}.`)), userMessages: ['prefiro respostas curtas'], untrustedRead: false });
const jevBody = (answers: Record<string, { choice: string; confidence: number }>, cost?: number) =>
  JSON.stringify({
    answers: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, { type: 'choice', choice: v.choice, confidence: v.confidence, probabilities: { [v.choice]: v.confidence } }])),
    ...(cost !== undefined ? { usage: { cost } } : {}),
  });
const jevFetch = (body: string, status = 200) => vi.fn(async () => new Response(body, { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

function make(over: Partial<MemoryGrounderOptions> = {}) {
  const audits: [string, string, Record<string, unknown>][] = [];
  const spent: number[] = [];
  const g = new MemoryGrounder({
    keys: { get: () => undefined },
    claude: () => undefined,
    workDir: () => 'x',
    audit: (a, action, detail) => audits.push([a, action, detail]),
    log: () => {},
    ...over,
  });
  return { g, audits, spent };
}
const router = (over: { enabled?: boolean; capReached?: boolean } = {}) => {
  const spent: number[] = [];
  return { spent, store: { config: () => ({ enabled: over.enabled ?? true }) as never, capReached: () => over.capReached ?? false, add: (usd: number | undefined) => void spent.push(usd ?? 0) } };
};

describe('MemoryGrounder: the claude -p backend', () => {
  it('maps one verdict per item and batches several items into ONE call', async () => {
    const ground = vi.fn<Grounder>(async () => '{"apoio":["sim","nao","incerto"]}');
    const { g } = make({ claude: () => ground });
    const r = await g.check(input(3));
    expect(r).toEqual({ ok: true, verdicts: ['sim', 'nao', 'incerto'], backend: 'claude' });
    expect(ground).toHaveBeenCalledTimes(1);
    const excerpt = ground.mock.calls[0]![0];
    expect(excerpt).toContain('3. ADICIONAR');
    expect(excerpt).toContain('prefiro respostas curtas');
  });

  it('no checker at all: sem_verificador', async () => {
    expect(await make().g.check(input())).toEqual({ ok: false, code: 'sem_verificador' });
  });

  it('a throwing checker, a hung one and a garbled answer are failures, never a verdict', async () => {
    expect(await make({ claude: () => async () => Promise.reject(new Error('x')) }).g.check(input())).toEqual({ ok: false, code: 'verificador_falhou' });
    expect(await make({ claude: () => () => new Promise<string>(() => {}), claudeTimeoutMs: 20 }).g.check(input())).toEqual({ ok: false, code: 'verificador_falhou' });
    expect(await make({ claude: () => async () => 'sim' }).g.check(input())).toEqual({ ok: false, code: 'verificador_invalido' });
    expect(await make({ claude: () => async () => '{"apoio":["sim"]}' }).g.check(input(2))).toEqual({ ok: false, code: 'verificador_invalido' });
  });

  it('the day cap: after maxPerDay calls the checker is not called and the answer is limite_diario; the next day starts over', async () => {
    let now = new Date(2026, 10, 27, 10).getTime();
    const ground = vi.fn<Grounder>(async () => '{"apoio":["sim"]}');
    const { g } = make({ claude: () => ground, maxPerDay: 3, now: () => now });
    for (let i = 0; i < 3; i++) expect((await g.check(input())).ok).toBe(true);
    expect(await g.check(input())).toEqual({ ok: false, code: 'limite_diario' });
    expect(ground).toHaveBeenCalledTimes(3);
    now += 24 * 3600_000;
    expect((await g.check(input())).ok).toBe(true);
    expect(GROUNDING_DAILY_CALLS).toBe(60);
  });

  it('more items than one call takes are never vouched for', async () => {
    const ground = vi.fn<Grounder>(async () => '{"apoio":[]}');
    expect(await make({ claude: () => ground }).g.check(input(11))).toEqual({ ok: false, code: 'verificador_invalido' });
    expect(ground).not.toHaveBeenCalled();
  });

  it('the audit holds the backend, counts and the outcome, never a text', async () => {
    const { g, audits } = make({ claude: () => async () => '{"apoio":["sim"]}' });
    await g.check({ ...input(), items: [item('SEGREDO-NO-TEXTO')] });
    expect(audits).toEqual([['system', 'memory_grounding', { backend: 'claude', items: 1, ok: true }]]);
  });
});

describe('MemoryGrounder: Jev through OpenRouter', () => {
  it('is used when the key is there and the router is on: one call, the answers mapped, the cost counted in the router cap', async () => {
    const fetchFn = jevFetch(jevBody({ a1: { choice: 'sim', confidence: 0.97 }, a2: { choice: 'nao', confidence: 0.9 } }, 0.0004));
    const claude = vi.fn<Grounder>();
    const r = router();
    const { g } = make({ keys: { get: () => 'sk-or-test' }, router: r.store, fetch: fetchFn, claude: () => claude });
    expect(await g.check(input(2))).toEqual({ ok: true, verdicts: ['sim', 'nao'], backend: 'jev' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(claude).not.toHaveBeenCalled();
    expect(r.spent).toEqual([0.0004]);
    // the request carries one choice question per item and the state with the user's words; the key only in the header
    const [url, init] = (fetchFn as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]!;
    expect(url).toContain('/alpha/decisions');
    const body = JSON.parse(String(init.body)) as { state: string; questions: Record<string, unknown> };
    expect(Object.keys(body.questions)).toEqual(['a1', 'a2']);
    expect(body.state).toContain('prefiro respostas curtas');
    expect(String(init.body)).not.toContain('sk-or-test');
  });

  it('a low-confidence sim is only incerto', async () => {
    const { g } = make({ keys: { get: () => 'k' }, router: router().store, fetch: jevFetch(jevBody({ a1: { choice: 'sim', confidence: 0.6 } })) });
    expect(await g.check(input())).toMatchObject({ ok: true, verdicts: ['incerto'], backend: 'jev' });
  });

  it('is skipped when the router is off, its cap is spent or there is no key: the claude backend answers', async () => {
    for (const [name, opts] of [
      ['router off', { keys: { get: () => 'k' }, router: router({ enabled: false }).store }],
      ['cap spent', { keys: { get: () => 'k' }, router: router({ capReached: true }).store }],
      ['no key', { keys: { get: () => undefined }, router: router().store }],
    ] as const) {
      const fetchFn = jevFetch('{}');
      const ground = vi.fn<Grounder>(async () => '{"apoio":["sim"]}');
      const { g } = make({ ...opts, fetch: fetchFn, claude: () => ground });
      expect(await g.check(input()), name).toMatchObject({ ok: true, backend: 'claude' });
      expect(fetchFn, name).not.toHaveBeenCalled();
    }
  });

  it('a failing Jev (a 500, bad JSON) falls back to claude; with no claude either, nothing is saved', async () => {
    const ground = vi.fn<Grounder>(async () => '{"apoio":["nao"]}');
    const r1 = make({ keys: { get: () => 'k' }, router: router().store, fetch: jevFetch('boom', 500), claude: () => ground });
    expect(await r1.g.check(input())).toEqual({ ok: true, verdicts: ['nao'], backend: 'claude' });
    const r2 = make({ keys: { get: () => 'k' }, router: router().store, fetch: jevFetch('{not json'), });
    expect(await r2.g.check(input())).toEqual({ ok: false, code: 'sem_verificador' });
  });

  it('a Jev that never answers times out and counts as sent', async () => {
    const r = router();
    const hang = vi.fn((_u: unknown, init?: RequestInit) => new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))) as unknown as typeof fetch;
    const { g } = make({ keys: { get: () => 'k' }, router: r.store, fetch: hang, jevTimeoutMs: 30 });
    expect(await g.check(input())).toEqual({ ok: false, code: 'sem_verificador' });
    expect(r.spent).toHaveLength(1);
  });

  it('the day cap counts Jev calls too', async () => {
    const fetchFn = jevFetch(jevBody({ a1: { choice: 'sim', confidence: 0.99 } }));
    const { g } = make({ keys: { get: () => 'k' }, router: router().store, fetch: fetchFn, maxPerDay: 2 });
    expect((await g.check(input())).ok).toBe(true);
    expect((await g.check(input())).ok).toBe(true);
    expect(await g.check(input())).toEqual({ ok: false, code: 'limite_diario' });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe('MemoryGrounder: the day count survives a restart', () => {
  it('a new grounder on the same database keeps counting from where the last one stopped; the next day starts over', async () => {
    const store = Store.open(':memory:');
    let now = new Date(2026, 10, 27, 10).getTime();
    const ground = vi.fn<Grounder>(async () => '{"apoio":["sim"]}');
    const mk = () => make({ claude: () => ground, maxPerDay: 3, now: () => now, counter: new DayCounter(store, 'grounder_calls') }).g;
    const first = mk();
    for (let i = 0; i < 2; i++) expect((await first.check(input())).ok).toBe(true);
    const restarted = mk();
    expect((await restarted.check(input())).ok).toBe(true);
    expect(await restarted.check(input())).toEqual({ ok: false, code: 'limite_diario' });
    expect(await mk().check(input())).toEqual({ ok: false, code: 'limite_diario' });
    expect(ground).toHaveBeenCalledTimes(3);
    now += 24 * 3600_000;
    expect((await mk().check(input())).ok).toBe(true);
  });
});

describe('MemoryGrounder: a state that does not fit is never checked', () => {
  it('10 long "ﷺ" proposals still fit (built to), and the checker sees the evidence block before the proposals', async () => {
    const ground = vi.fn<Grounder>(async () => `{"apoio":[${Array(10).fill('"sim"').join(',')}]}`);
    const items = Array.from({ length: 10 }, () => item('ﷺ'.repeat(300)));
    const r = await make({ claude: () => ground }).g.check({ items, userMessages: ['ﷺ'.repeat(600), 'prefiro respostas curtas'], untrustedRead: true });
    expect(r.ok).toBe(true);
    const excerpt = ground.mock.calls[0]![0];
    expect(excerpt.length).toBeLessThanOrEqual(GROUNDING_JEV_STATE_MAX);
    expect(excerpt.indexOf('<falas_do_usuario')).toBeLessThan(excerpt.indexOf('<memorias_propostas'));
    expect(excerpt).toContain('prefiro respostas curtas');
    expect(excerpt).toContain('<nunca_evidencia');
  });
});
