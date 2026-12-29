import { describe, expect, it, vi } from 'vitest';
import { JEV_COST_FALLBACK_USD, JevClient, ROUTING_QUESTIONS, routeRequest, type JevChoiceQuestion } from '../src/jev';

const KEY = 'sk-or-SECRET-KEY-123';
const Q: Record<string, JevChoiceQuestion> = { tier: { type: 'choice', criteria: { a: 'A', b: 'B' } } };

const ans = (choice: string, confidence: number, options: string[]) => ({
  type: 'choice', choice, confidence, probabilities: Object.fromEntries(options.map((o) => [o, o === choice ? confidence : (1 - confidence) / (options.length - 1)])),
});
const routing = (tier: [string, number], risk: [string, number] = ['baixo', 0.95], action: [string, number] = ['conversa', 0.95]) => ({
  answers: {
    tier: ans(tier[0], tier[1], ['instantaneo', 'rapido', 'trabalho']),
    action: ans(action[0], action[1], ['conversa', 'sessao', 'computador', 'dispositivo', 'memoria']),
    risk: ans(risk[0], risk[1], ['baixo', 'medio', 'alto']),
  },
  usage: { input_tokens: 10, output_tokens: 2, cost: 0.0001 },
});

const reply = (body: unknown, status = 200) => vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
const client = (fetchFn: typeof fetch, extra: Partial<ConstructorParameters<typeof JevClient>[0]> = {}) => new JevClient({ apiKey: KEY, fetch: fetchFn, ...extra });

describe('JevClient', () => {
  it('sends the documented request', async () => {
    const f = reply({ answers: { tier: ans('a', 0.9, ['a', 'b']) } });
    await client(f as unknown as typeof fetch).decide('oi', Q);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://openrouter.ai/api/alpha/decisions');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(init.body as string)).toEqual({ model: 'typesafe/jev-1.14', state: 'oi', questions: Q });
  });

  it('honours custom model and baseUrl', async () => {
    const f = reply({ answers: {} });
    await client(f as unknown as typeof fetch, { model: 'm/x', baseUrl: 'http://localhost:9/api/' }).decide('oi', Q);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://localhost:9/api/alpha/decisions');
    expect(JSON.parse(init.body as string).model).toBe('m/x');
  });

  it('maps a successful answer and the cost', async () => {
    const f = reply({ answers: { tier: ans('a', 0.8, ['a', 'b']) }, usage: { input_tokens: 5, output_tokens: 1, cost: 0.002 } });
    const r = await client(f as unknown as typeof fetch).decide('oi', Q);
    expect(r).toEqual({ ok: true, costUsd: 0.002, answers: { tier: { choice: 'a', confidence: 0.8, probabilities: { a: 0.8, b: expect.closeTo(0.2) } } } });
  });

  it('maps a refusal answer', async () => {
    const f = reply({ answers: { tier: { refusal: 'cannot decide' } } });
    expect(await client(f as unknown as typeof fetch).decide('oi', Q)).toEqual({ ok: true, answers: { tier: { refusal: true } } });
  });

  it.each([[401, 'auth'], [403, 'auth'], [402, 'credit'], [429, 'rate_limit'], [500, 'unavailable'], [503, 'unavailable']])('HTTP %i -> %s', async (status, reason) => {
    const f = reply({ error: 'x' }, status);
    expect(await client(f as unknown as typeof fetch).decide('oi', Q)).toEqual({ ok: false, reason });
  });

  it('network error -> unavailable', async () => {
    const f = vi.fn(async () => { throw new TypeError('fetch failed'); });
    expect(await client(f as unknown as typeof fetch).decide('oi', Q)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('timeout -> timeout', async () => {
    const f = vi.fn((_u: string, init: RequestInit) => new Promise<Response>((_res, rej) => {
      init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    }));
    expect(await client(f as unknown as typeof fetch, { timeoutMs: 20 }).decide('oi', Q)).toEqual({ ok: false, reason: 'timeout' });
  });

  it('caller abort is unavailable, not timeout', async () => {
    const ac = new AbortController();
    const f = vi.fn((_u: string, init: RequestInit) => new Promise<Response>((_res, rej) => {
      init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    }));
    const p = client(f as unknown as typeof fetch, { timeoutMs: 5000 }).decide('oi', Q, ac.signal);
    ac.abort();
    expect(await p).toEqual({ ok: false, reason: 'unavailable' });
  });

  it.each([
    ['malformed JSON', '{not json'],
    ['no answers', { foo: 1 }],
    ['missing choice', { answers: { tier: { type: 'choice', confidence: 0.9, probabilities: { a: 0.9 } } } }],
    ['probabilities not numbers', { answers: { tier: { type: 'choice', choice: 'a', confidence: 0.9, probabilities: { a: 'high', b: 0.1 } } } }],
    ['confidence not a number', { answers: { tier: { type: 'choice', choice: 'a', confidence: 'x', probabilities: { a: 1 } } } }],
    ['choice not among the options', { answers: { tier: ans('zzz', 0.9, ['zzz']) } }],
    ['answer for an unknown question', { answers: { other: ans('a', 0.9, ['a']) } }],
  ])('%s -> invalid_response', async (_n, body) => {
    const f = reply(body as string | object);
    expect(await client(f as unknown as typeof fetch).decide('oi', Q)).toEqual({ ok: false, reason: 'invalid_response' });
  });

  it('never leaks the key in logs or results, whatever happens', async () => {
    const log = vi.fn();
    const results: unknown[] = [];
    for (const status of [200, 401, 402, 429, 500]) {
      const f = reply(status === 200 ? '{bad' : { error: `bad key ${KEY}` }, status);
      results.push(await client(f as unknown as typeof fetch, { log }).decide('oi', Q));
    }
    const boom = vi.fn(async () => { throw new Error(`down ${KEY}`); });
    results.push(await client(boom as unknown as typeof fetch, { log }).decide('oi', Q));
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(KEY);
    expect(JSON.stringify(results)).not.toContain(KEY);
  });

  it('truncates the state (default 8000, configurable)', async () => {
    const f = reply({ answers: {} });
    await client(f as unknown as typeof fetch).decide('x'.repeat(20_000), Q);
    expect(JSON.parse(((f.mock.calls[0] as unknown as [string, RequestInit])[1]).body as string).state).toHaveLength(8000);
    const g = reply({ answers: {} });
    await client(g as unknown as typeof fetch, { maxStateChars: 10 }).decide('x'.repeat(50), Q);
    expect(JSON.parse(((g.mock.calls[0] as unknown as [string, RequestInit])[1]).body as string).state).toBe('x'.repeat(10));
  });

  it('rejects invalid keys and options before sending', async () => {
    const f = reply({ answers: {} });
    const c = client(f as unknown as typeof fetch);
    await expect(c.decide('oi', { 'bad key': Q.tier! })).rejects.toThrow(/invalid question key/);
    await expect(c.decide('oi', { t: { type: 'choice', criteria: { 'á': 'x', b: 'y' } } })).rejects.toThrow(/invalid option/);
    await expect(c.decide('oi', { t: { type: 'choice', criteria: { [`${'a'.repeat(65)}`]: 'x', b: 'y' } } })).rejects.toThrow(/invalid option/);
    await expect(c.decide('oi', {})).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
  });

  it('probabilities and confidence outside [0,1] -> invalid_response', async () => {
    for (const bad of [
      { type: 'choice', choice: 'a', confidence: 1.2, probabilities: { a: 0.9 } },
      { type: 'choice', choice: 'a', confidence: 0.9, probabilities: { a: -0.1, b: 1.1 } },
    ]) {
      expect(await client(reply({ answers: { tier: bad } }) as unknown as typeof fetch).decide('oi', Q)).toEqual({ ok: false, reason: 'invalid_response' });
    }
  });

  it('baseUrl must be https (http only on localhost) with no credentials', () => {
    const mk = (baseUrl: string) => () => new JevClient({ apiKey: KEY, baseUrl });
    expect(mk('http://example.com/api')).toThrow(/https/);
    expect(mk('ftp://example.com')).toThrow();
    expect(mk('not a url')).toThrow(/valid URL/);
    expect(mk('https://user:pw@example.com')).toThrow(/credentials/);
    for (const ok of ['https://example.com/api', 'http://localhost:8080/api', 'http://127.0.0.1:1/x', 'http://[::1]:3000/x']) expect(mk(ok)).not.toThrow();
    for (const bad of ['http://example.com', 'https://u:p@h']) {
      try { new JevClient({ apiKey: KEY, baseUrl: bad }); } catch (e) { expect(String(e)).not.toContain(KEY); }
    }
  });

  it('uses redirect: error and cancels the body of non-ok responses', async () => {
    const cancel = vi.fn(async () => {});
    const f = vi.fn(async () => ({ ok: false, status: 500, body: { cancel } }) as unknown as Response);
    expect(await client(f as unknown as typeof fetch).decide('oi', Q)).toEqual({ ok: false, reason: 'unavailable' });
    expect(cancel).toHaveBeenCalledOnce();
    const g = reply({ answers: {} });
    await client(g as unknown as typeof fetch).decide('oi', Q);
    expect(((g.mock.calls[0] as unknown as [string, RequestInit])[1]).redirect).toBe('error');
  });

  it('a response over 1 MB -> invalid_response (and cancelled)', async () => {
    const big = JSON.stringify({ answers: {}, pad: 'x'.repeat(1_100_000) });
    expect(await client(reply(big) as unknown as typeof fetch).decide('oi', Q)).toEqual({ ok: false, reason: 'invalid_response' });
    expect((await client(reply({ answers: {}, pad: 'x'.repeat(900_000) }) as unknown as typeof fetch).decide('oi', Q)).ok).toBe(true);
  });

  it('the fixed routing questions are valid for the API', async () => {
    const f = reply(routing(['trabalho', 0.95]));
    const r = await client(f as unknown as typeof fetch).decide('oi', ROUTING_QUESTIONS);
    expect(r.ok).toBe(true);
  });
});

describe('routeRequest', () => {
  const route = (body: unknown, floorRisk: 'baixo' | 'medio' | 'alto' = 'baixo', threshold?: number, status = 200) =>
    routeRequest('para o que está fazendo', client(reply(body, status) as unknown as typeof fetch), { floorRisk, threshold });

  it('uses Jev when tier confidence meets the threshold', async () => {
    expect(await route(routing(['instantaneo', 0.97]))).toEqual({ source: 'jev', tier: 'instantaneo', action: 'conversa', risk: 'baixo', confidence: 0.97 });
  });

  it('falls back to the main brain below the threshold (default 0.9)', async () => {
    expect(await route(routing(['rapido', 0.89]), 'medio')).toEqual({ source: 'fallback', tier: 'trabalho', risk: 'medio', reason: 'low_confidence' });
  });

  it('a fallback still lets a valid risk answer raise the floor', async () => {
    expect((await route(routing(['rapido', 0.5], ['alto', 0.3]), 'baixo')).risk).toBe('alto');
    expect((await route(routing(['rapido', 0.5], ['baixo', 0.99]), 'medio')).risk).toBe('medio');
    const body = routing(['rapido', 0.9]) as { answers: Record<string, unknown> };
    body.answers.tier = { refusal: 'no' };
    body.answers.risk = ans('medio', 0.9, ['baixo', 'medio', 'alto']);
    expect(await route(body, 'baixo')).toEqual({ source: 'fallback', tier: 'trabalho', risk: 'medio', reason: 'no_tier' });
  });

  it('an invalid threshold falls back to 0.9', async () => {
    for (const t of [0, -1, 1.5, Number.NaN, Infinity]) expect((await route(routing(['rapido', 0.5]), 'baixo', t)).source).toBe('fallback');
    expect((await route(routing(['rapido', 0.95]), 'baixo', Number.NaN)).source).toBe('jev');
    expect((await route(routing(['rapido', 1]), 'baixo', 1)).source).toBe('jev');
  });

  it('a throwing logger never breaks routing', async () => {
    const log = () => { throw new Error('logger down'); };
    const c = client(reply({ e: 1 }, 500) as unknown as typeof fetch, { log });
    expect(await c.decide('oi', Q)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await routeRequest('oi', c, { floorRisk: 'alto' })).toEqual({ source: 'fallback', tier: 'trabalho', risk: 'alto', reason: 'unavailable' });
  });

  it('a decide() that throws still yields a fallback', async () => {
    const bad = { decide: async () => { throw new Error('boom'); } } as unknown as JevClient;
    expect(await routeRequest('oi', bad, { floorRisk: 'medio' })).toEqual({ source: 'fallback', tier: 'trabalho', risk: 'medio', reason: 'unavailable' });
  });

  it('threshold is configurable', async () => {
    expect((await route(routing(['rapido', 0.6]), 'baixo', 0.5)).source).toBe('jev');
    expect((await route(routing(['rapido', 0.95]), 'baixo', 0.99)).source).toBe('fallback');
  });

  it('falls back when Jev fails, keeping the floor', async () => {
    expect(await route({ error: 'x' }, 'alto', undefined, 500)).toEqual({ source: 'fallback', tier: 'trabalho', risk: 'alto', reason: 'unavailable' });
    expect((await route('{bad')).reason).toBe('invalid_response');
  });

  it('falls back when the tier answer is a refusal or missing', async () => {
    expect((await route({ answers: { tier: { refusal: 'no' } } })).source).toBe('fallback');
    expect((await route({ answers: {} })).reason).toBe('no_tier');
  });

  it('risk never goes below the floor', async () => {
    expect((await route(routing(['trabalho', 0.95], ['baixo', 0.99]), 'alto')).risk).toBe('alto');
    expect((await route(routing(['trabalho', 0.95], ['medio', 0.99]), 'alto')).risk).toBe('alto');
    expect((await route(routing(['trabalho', 0.95], ['baixo', 0.99]), 'medio')).risk).toBe('medio');
  });

  it('risk can go up, even with low confidence on the risk answer', async () => {
    expect((await route(routing(['trabalho', 0.95], ['alto', 0.99]), 'baixo')).risk).toBe('alto');
    expect((await route(routing(['trabalho', 0.95], ['alto', 0.4]), 'baixo')).risk).toBe('alto');
    expect((await route(routing(['trabalho', 0.95], ['medio', 0.9]), 'baixo')).risk).toBe('medio');
  });

  it('missing or refused risk answer leaves the floor', async () => {
    const body = routing(['rapido', 0.95]) as { answers: Record<string, unknown> };
    delete body.answers.risk;
    expect((await route(body, 'medio')).risk).toBe('medio');
    body.answers.risk = { refusal: 'x' };
    expect((await route(body, 'medio')).risk).toBe('medio');
  });

  it('drops the action under the threshold', async () => {
    const d = await route(routing(['trabalho', 0.95], ['baixo', 0.95], ['sessao', 0.7]));
    expect(d.source).toBe('jev');
    expect(d.action).toBeUndefined();
    expect((await route(routing(['trabalho', 0.95], ['baixo', 0.95], ['sessao', 0.9]))).action).toBe('sessao');
  });

  it('empty text never calls Jev', async () => {
    const f = reply(routing(['rapido', 0.99]));
    expect(await routeRequest('   ', client(f as unknown as typeof fetch), { floorRisk: 'medio' })).toEqual({ source: 'fallback', tier: 'trabalho', risk: 'medio', reason: 'empty' });
    expect(f).not.toHaveBeenCalled();
  });

  it('oversized text is truncated before sending', async () => {
    const f = reply(routing(['trabalho', 0.95]));
    await routeRequest('y'.repeat(50_000), client(f as unknown as typeof fetch), { floorRisk: 'baixo' });
    expect(JSON.parse(((f.mock.calls[0] as unknown as [string, RequestInit])[1]).body as string).state).toHaveLength(8000);
  });
});

describe('routeRequest with a routine catalog', () => {
  const routines = [{ key: 'r1', label: 'bom dia' }, { key: 'r2', label: 'modo foco' }];
  const withRoutine = (tier: [string, number], routine: [string, number] | 'refusal', extra: Record<string, unknown> = {}) => {
    const base = routing(tier);
    return { ...base, answers: { ...base.answers, routine: routine === 'refusal' ? { refusal: 'x' } : ans(routine[0], routine[1], ['nenhuma', 'r1', 'r2']), ...extra } };
  };
  const route = (body: unknown, threshold?: number) => {
    const f = reply(body);
    return routeRequest('abre o modo de concentracao', client(f as unknown as typeof fetch), { floorRisk: 'baixo', threshold, routines }).then((d) => ({ d, f }));
  };

  it('adds a routine question (nenhuma + keys described by the phrase) in the same call', async () => {
    const { f } = await route(withRoutine(['instantaneo', 0.97], ['r2', 0.99]));
    const body = JSON.parse(((f.mock.calls[0] as unknown as [string, RequestInit])[1]).body as string);
    expect(Object.keys(body.questions)).toEqual(['tier', 'action', 'risk', 'routine']);
    expect(Object.keys(body.questions.routine.criteria)).toEqual(['nenhuma', 'r1', 'r2']);
    expect(body.questions.routine.criteria.r2).toContain('modo foco');
  });

  it('picks the routine only with tier instantaneo and confidence >= max(threshold, 0.95)', async () => {
    expect((await route(withRoutine(['instantaneo', 0.97], ['r2', 0.96]))).d.routineKey).toBe('r2');
    expect((await route(withRoutine(['instantaneo', 0.97], ['r2', 0.94]))).d.routineKey).toBeUndefined();
    expect((await route(withRoutine(['rapido', 0.97], ['r2', 0.99]))).d.routineKey).toBeUndefined();
    expect((await route(withRoutine(['trabalho', 0.97], ['r2', 0.99]))).d.routineKey).toBeUndefined();
    expect((await route(withRoutine(['instantaneo', 0.8], ['r2', 0.99]))).d).toMatchObject({ source: 'fallback', tier: 'trabalho' });
    // a higher user threshold wins over 0.95
    expect((await route(withRoutine(['instantaneo', 0.99], ['r2', 0.96]), 0.98)).d.routineKey).toBeUndefined();
  });

  it('nenhuma, refusal or a missing answer -> no routine', async () => {
    expect((await route(withRoutine(['instantaneo', 0.99], ['nenhuma', 0.99]))).d.routineKey).toBeUndefined();
    expect((await route(withRoutine(['instantaneo', 0.99], 'refusal'))).d.routineKey).toBeUndefined();
    expect((await route(routing(['instantaneo', 0.99]) as never)).d.routineKey).toBeUndefined();
  });

  it('a paraphrase fires a routine only when the risk answer is baixo at the threshold: medio, alto, low confidence, refusal or missing -> no routine', async () => {
    const body = (risk: [string, number] | 'refusal' | 'missing') => {
      const base = routing(['instantaneo', 0.99], risk === 'refusal' || risk === 'missing' ? ['baixo', 0.99] : risk);
      const answers: Record<string, unknown> = { ...base.answers, routine: ans('r2', 0.99, ['nenhuma', 'r1', 'r2']) };
      if (risk === 'refusal') answers.risk = { refusal: 'x' };
      if (risk === 'missing') delete answers.risk;
      return { ...base, answers };
    };
    expect((await route(body(['baixo', 0.95]))).d.routineKey).toBe('r2');
    expect((await route(body(['medio', 0.99]))).d.routineKey).toBeUndefined();
    expect((await route(body(['alto', 0.99]))).d.routineKey).toBeUndefined();
    expect((await route(body(['baixo', 0.6]))).d.routineKey).toBeUndefined();
    expect((await route(body('refusal'))).d.routineKey).toBeUndefined();
    const missing = await route(body('missing'));
    expect(missing.d.routineKey).toBeUndefined();
    expect(missing.d).toMatchObject({ source: 'jev', tier: 'instantaneo' });
  });

  it('a key that is not in the catalog never becomes a routine (stub client, API-level mismatch included)', async () => {
    const stub = { decide: async () => ({ ok: true, answers: { ...routing(['instantaneo', 0.99]).answers, routine: { choice: 'rX', confidence: 0.99, probabilities: {} } } }) } as unknown as JevClient;
    const d = await routeRequest('x', stub, { floorRisk: 'baixo', routines });
    expect(d.routineKey).toBeUndefined();
    const real = reply(withRoutine(['instantaneo', 0.99], ['rX', 0.99]));
    expect(await routeRequest('x', client(real as unknown as typeof fetch), { floorRisk: 'baixo', routines })).toMatchObject({ source: 'fallback', reason: 'invalid_response' });
  });

  it('without a catalog (or with only unusable keys) the request is the old one', async () => {
    const f = reply(routing(['instantaneo', 0.97]));
    const d = await routeRequest('x', client(f as unknown as typeof fetch), { floorRisk: 'baixo', routines: [{ key: 'nenhuma', label: 'a' }, { key: 'bad key', label: 'b' }] });
    expect(Object.keys(JSON.parse(((f.mock.calls[0] as unknown as [string, RequestInit])[1]).body as string).questions)).toEqual(['tier', 'action', 'risk']);
    expect(d).toEqual({ source: 'jev', tier: 'instantaneo', action: 'conversa', risk: 'baixo', confidence: 0.97 });
  });

  it('risk alto with a tier under the threshold is still returned; the request text never shows up in reason', async () => {
    const body = withRoutine(['rapido', 0.5], ['r1', 0.99]);
    body.answers.risk = ans('alto', 0.9, ['baixo', 'medio', 'alto']);
    const { d } = await route(body);
    expect(d).toEqual({ source: 'fallback', tier: 'trabalho', risk: 'alto', reason: 'low_confidence' });
    expect(JSON.stringify(d)).not.toContain('concentracao');
  });
});

describe('JevClient onCall (every sent request is counted once)', () => {
  const run = async (f: unknown, over = {}) => {
    const seen: number[] = [];
    await client(f as typeof fetch, { onCall: (c) => seen.push(c), ...over }).decide('oi', Q);
    return seen;
  };
  it('reports the cost when known and the fallback when not', async () => {
    expect(await run(reply({ answers: { tier: ans('a', 0.8, ['a', 'b']) }, usage: { cost: 0.002 } }))).toEqual([0.002]);
    expect(await run(reply({ answers: { tier: ans('a', 0.8, ['a', 'b']) } }))).toEqual([JEV_COST_FALLBACK_USD]);
  });
  it('counts invalid JSON, a non-ok status and a thrown fetch, but not a request that was never sent', async () => {
    expect(await run(reply('nope'))).toEqual([JEV_COST_FALLBACK_USD]);
    expect(await run(reply({}, 500))).toEqual([JEV_COST_FALLBACK_USD]);
    expect(await run(vi.fn(async () => { throw new Error('net'); }))).toEqual([JEV_COST_FALLBACK_USD]);
    const f = reply({});
    await expect(client(f as unknown as typeof fetch, { onCall: () => { throw new Error('x'); } }).decide('oi', { tier: { type: 'choice', criteria: { a: 'A' } } })).rejects.toThrow();
    expect(f).not.toHaveBeenCalled();
  });
});

describe('routeRequest onCost', () => {
  it('reports the call cost once, only when Jev answered, and a throwing counter never breaks routing', async () => {
    const seen: number[] = [];
    const f = reply(routing(['trabalho', 0.95]));
    const d = await routeRequest('x', client(f as unknown as typeof fetch), { floorRisk: 'baixo', onCost: (c) => seen.push(c) });
    expect(seen).toEqual([0.0001]);
    expect(d.source).toBe('jev');
    const failed = reply({}, 500);
    await routeRequest('x', client(failed as unknown as typeof fetch), { floorRisk: 'baixo', onCost: (c) => seen.push(c) });
    expect(seen).toEqual([0.0001]);
    const ok = await routeRequest('x', client(reply(routing(['trabalho', 0.95])) as unknown as typeof fetch), { floorRisk: 'baixo', onCost: () => { throw new Error('x'); } });
    expect(ok.source).toBe('jev');
  });
});

