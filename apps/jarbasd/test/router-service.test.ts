import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrainApiProviderId } from '@jarbas/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUTER_ESCALATE, RouterService } from '../src/router-service';
import { RouterStore } from '../src/router-store';

const KEY = 'sk-or-SECRET-KEY-987';
const TEXT_TOKEN = 'zzpedidoultrassecretozz';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'router-service-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const ans = (choice: string, confidence: number, options: string[]) => ({
  type: 'choice',
  choice,
  confidence,
  probabilities: Object.fromEntries(options.map((o) => [o, o === choice ? confidence : (1 - confidence) / (options.length - 1)])),
});
interface Plan {
  tier?: [string, number];
  risk?: [string, number];
  action?: [string, number];
  routine?: [string, number];
  cost?: number;
}
const jevBody = (p: Plan = {}) => ({
  answers: {
    tier: ans(...(p.tier ?? ['trabalho', 0.97]), ['instantaneo', 'rapido', 'trabalho']),
    action: ans(...(p.action ?? ['conversa', 0.95]), ['conversa', 'sessao', 'computador', 'dispositivo', 'memoria']),
    risk: ans(...(p.risk ?? ['baixo', 0.95]), ['baixo', 'medio', 'alto']),
    ...(p.routine ? { routine: ans(...p.routine, ['nenhuma', 'r1', 'r2', 'r3']) } : {}),
  },
  usage: { cost: p.cost ?? 0.00001 },
});
const chatBody = (content: unknown, cost?: number) => ({ choices: [{ message: { content } }], ...(cost !== undefined ? { usage: { cost } } : {}) });

interface Call {
  url: string;
  init: RequestInit;
  json: any;
}
function make(over: { enabled?: boolean; quickModel?: string; cap?: number; key?: string | undefined; threshold?: number } = {}) {
  const store = new RouterStore({ file: path.join(dir, 'router.json') });
  store.set({ enabled: over.enabled ?? true, ...(over.quickModel !== undefined ? { quickModel: over.quickModel } : {}), ...(over.cap !== undefined ? { dailyCapUsd: over.cap } : {}), ...(over.threshold !== undefined ? { threshold: over.threshold } : {}) });
  const keys = { value: 'key' in over ? over.key : KEY, get(_p: BrainApiProviderId): string | undefined { return this.value; } };
  const calls: Call[] = [];
  const handlers: { jev: (c: Call) => Promise<Response> | Response; chat: (c: Call) => Promise<Response> | Response } = {
    jev: () => new Response(JSON.stringify(jevBody())),
    chat: () => new Response(JSON.stringify(chatBody('Paris.', 0.0002))),
  };
  const fetchFn = (async (url: string, init: RequestInit) => {
    const c: Call = { url, init, json: JSON.parse(init.body as string) };
    calls.push(c);
    return url.endsWith('/alpha/decisions') ? handlers.jev(c) : handlers.chat(c);
  }) as unknown as typeof fetch;
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const logs: string[] = [];
  let hist: { role: 'user' | 'jarbas'; text: string }[] = [];
  const svc = new RouterService({
    keys,
    store,
    fetch: fetchFn,
    history: (n) => hist.slice(-n),
    audit: (actor, action, detail) => void audits.push({ actor, action, detail }),
    log: (m, x) => void logs.push(m + JSON.stringify(x ?? {})),
  });
  return { svc, store, keys, calls, handlers, audits, logs, setHistory: (h: typeof hist) => void (hist = h) };
}
const ROUTINES = [{ id: 'bom-dia', phrase: 'bom dia' }, { id: 'modo-foco', phrase: 'modo foco' }];
const routeOf = (s: ReturnType<typeof make>, text = `abre o modo foco ${TEXT_TOKEN}`, origin?: 'typed' | 'voice' | 'voice_followup' | 'routine', routines = ROUTINES) =>
  s.svc.route({ text, origin, routines });

describe('RouterService — skips (today behavior, codes only)', () => {
  it('disabled: passes silently, no call, no audit', async () => {
    const s = make({ enabled: false });
    expect(await routeOf(s)).toEqual({ kind: 'pass', riskRaised: false });
    expect(s.calls).toEqual([]);
    expect(s.audits).toEqual([]);
  });

  it.each([
    ['no key', { key: undefined }, 'no_key', undefined],
    ['empty key', { key: '' }, 'no_key', undefined],
    ['cap reached', { cap: 0 }, 'cap_reached', undefined],
    ['routine origin', {}, 'origin', 'routine' as const],
    ['voice follow-up origin', {}, 'origin', 'voice_followup' as const],
  ])('%s -> pass, no network, audited as skipped', async (_n, over, reason, origin) => {
    const s = make(over);
    expect(await routeOf(s, 'oi', origin)).toEqual({ kind: 'pass', riskRaised: false });
    expect(s.calls).toEqual([]);
    expect(s.audits).toEqual([{ actor: 'system', action: 'router_decision', detail: { source: 'none', risk: 'baixo', outcome: 'skipped', reason } }]);
  });

  it('empty text -> pass', async () => {
    const s = make();
    expect(await s.svc.route({ text: '   ', origin: 'typed' })).toEqual({ kind: 'pass', riskRaised: false });
    expect(s.calls).toEqual([]);
    expect(s.audits[0]!.detail.reason).toBe('empty');
  });
});

describe('RouterService — Jev', () => {
  it('sends the key as Bearer, 2000 chars of state at most, and r1..rN keys (never the real ids)', async () => {
    const s = make();
    await s.svc.route({ text: 'x'.repeat(5000), origin: 'typed', routines: ROUTINES });
    const c = s.calls[0]!;
    expect(c.url).toBe('https://openrouter.ai/api/alpha/decisions');
    expect((c.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(c.json.state).toHaveLength(2000);
    expect(Object.keys(c.json.questions.routine.criteria)).toEqual(['nenhuma', 'r1', 'r2']);
    expect(JSON.stringify(c.json)).not.toContain('modo-foco');
  });

  it('a confident instantaneo with a routine -> {routine: id} and nothing else is called', async () => {
    const s = make();
    s.handlers.jev = () => new Response(JSON.stringify(jevBody({ tier: ['instantaneo', 0.98], routine: ['r2', 0.97] })));
    expect(await routeOf(s)).toEqual({ kind: 'routine', id: 'modo-foco' });
    expect(s.calls).toHaveLength(1);
    expect(s.audits[0]!.detail).toMatchObject({ source: 'jev', tier: 'instantaneo', outcome: 'routine', confidence: 0.98 });
  });

  it('instantaneo without a routine, a low-confidence routine, or a medio/alto risk go to the brain', async () => {
    for (const p of [{ tier: ['instantaneo', 0.98], routine: ['nenhuma', 0.99] }, { tier: ['instantaneo', 0.98], routine: ['r1', 0.9] }, { tier: ['instantaneo', 0.98], routine: ['r1', 0.99], risk: ['alto', 0.9] }, { tier: ['instantaneo', 0.98], routine: ['r1', 0.99], risk: ['medio', 0.95] }] as Plan[]) {
      const s = make();
      s.handlers.jev = () => new Response(JSON.stringify(jevBody(p)));
      const r = await routeOf(s);
      expect(r.kind).toBe('pass');
    }
  });

  it('trabalho -> pass with the action hint; medio only audits', async () => {
    const s = make();
    s.handlers.jev = () => new Response(JSON.stringify(jevBody({ tier: ['trabalho', 0.99], action: ['computador', 0.95], risk: ['medio', 0.9] })));
    expect(await routeOf(s)).toEqual({ kind: 'pass', riskRaised: false, hint: 'dica do roteador: computador' });
    expect(s.audits[0]!.detail).toMatchObject({ source: 'jev', tier: 'trabalho', action: 'computador', risk: 'medio', outcome: 'brain' });
  });

  it('a plain conversation action gives no hint (it would only add a line to every turn)', async () => {
    const s = make();
    s.handlers.jev = () => new Response(JSON.stringify(jevBody({ tier: ['trabalho', 0.99], action: ['conversa', 0.95] })));
    expect(await routeOf(s)).toEqual({ kind: 'pass', riskRaised: false });
  });

  it('alto raises the risk, even from a low-confidence fallback', async () => {
    const s = make();
    s.handlers.jev = () => new Response(JSON.stringify(jevBody({ tier: ['rapido', 0.4], risk: ['alto', 0.3] })));
    expect(await routeOf(s)).toEqual({ kind: 'pass', riskRaised: true });
    expect(s.audits[0]!.detail).toMatchObject({ source: 'fallback', risk: 'alto', reason: 'low_confidence' });
    const s2 = make();
    s2.handlers.jev = () => new Response(JSON.stringify(jevBody({ tier: ['trabalho', 0.99], risk: ['alto', 0.9] })));
    expect(await routeOf(s2)).toMatchObject({ kind: 'pass', riskRaised: true });
  });

  it.each([[401, 'auth'], [402, 'credit'], [429, 'rate_limit'], [500, 'unavailable']])('Jev HTTP %i -> pass, one call, no retry', async (status, reason) => {
    const s = make();
    s.handlers.jev = () => new Response('{}', { status });
    expect(await routeOf(s)).toEqual({ kind: 'pass', riskRaised: false });
    expect(s.calls).toHaveLength(1);
    expect(s.audits[0]!.detail).toMatchObject({ source: 'fallback', outcome: 'brain', reason });
  });

  it('invalid JSON from Jev -> pass', async () => {
    const s = make();
    s.handlers.jev = () => new Response('not json');
    expect(await routeOf(s)).toEqual({ kind: 'pass', riskRaised: false });
    expect(s.audits[0]!.detail.reason).toBe('invalid_response');
  });

  it('a Jev that never answers is cut at 1.5 s (fake timers) -> pass', async () => {
    vi.useFakeTimers();
    const s = make();
    s.handlers.jev = () => new Promise<Response>(() => {});
    const p = routeOf(s);
    await vi.advanceTimersByTimeAsync(1800);
    expect(await p).toEqual({ kind: 'pass', riskRaised: false });
    expect(s.audits).toHaveLength(1);
    expect(s.audits[0]!.detail.outcome).toMatch(/brain|skipped/);
  });

  it('the key is read at every call: removed between calls -> pass without a request', async () => {
    const s = make();
    await routeOf(s);
    expect(s.calls).toHaveLength(1);
    s.keys.value = undefined;
    await routeOf(s);
    expect(s.calls).toHaveLength(1);
  });

  it('Jev cost is added to the daily counter', async () => {
    const s = make();
    s.handlers.jev = () => new Response(JSON.stringify(jevBody({ cost: 0.0003 })));
    await routeOf(s);
    expect(s.store.spentTodayUsd()).toBeCloseTo(0.0003);
  });
});

describe('RouterService — quick tier', () => {
  const rapido = (s: ReturnType<typeof make>, p: Plan = {}) => void (s.handlers.jev = () => new Response(JSON.stringify(jevBody({ tier: ['rapido', 0.98], ...p }))));

  it('answers with the quick model: bounded history, no tools, usage included, costs counted together', async () => {
    const s = make({ quickModel: 'vendor/cheap:free' });
    rapido(s, { cost: 0.0001 });
    s.setHistory(Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? ('jarbas' as const) : ('user' as const), text: `${i}-${'m'.repeat(900)}` })));
    expect(await routeOf(s, 'capital da França?')).toEqual({ kind: 'quick', answer: 'Paris.' });
    const chat = s.calls[1]!;
    expect(chat.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect((chat.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(chat.json).toMatchObject({ model: 'vendor/cheap:free', max_tokens: 400, stream: false, usage: { include: true } });
    expect(chat.json.tools).toBeUndefined();
    const msgs = chat.json.messages as { role: string; content: string }[];
    expect(msgs).toHaveLength(1 + 6 + 1);
    expect(msgs[0]!.role).toBe('system');
    expect(msgs.slice(1, 7).every((m) => m.content.length <= 500)).toBe(true);
    expect(msgs.slice(1, 7).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    expect(msgs[7]).toEqual({ role: 'user', content: 'capital da França?' });
    expect(s.store.spentTodayUsd()).toBeCloseTo(0.0003);
    expect(s.audits[0]!.detail).toMatchObject({ outcome: 'quick', tier: 'rapido' });
  });

  it('without a quick model, with a medio risk or with the cap spent after Jev -> brain', async () => {
    const a = make();
    rapido(a);
    expect(await routeOf(a)).toMatchObject({ kind: 'pass' });
    expect(a.calls).toHaveLength(1);
    expect(a.audits[0]!.detail.reason).toBe('no_quick_model');
    const b = make({ quickModel: 'm/x' });
    rapido(b, { risk: ['medio', 0.9] });
    expect(await routeOf(b)).toMatchObject({ kind: 'pass' });
    expect(b.calls).toHaveLength(1);
    const c = make({ quickModel: 'm/x', cap: 0.0001 });
    rapido(c, { cost: 0.0002 });
    expect(await routeOf(c)).toMatchObject({ kind: 'pass' });
    expect(c.calls).toHaveLength(1);
    expect(c.audits[0]!.detail.reason).toBe('cap_reached');
  });

  it.each([
    ['[ESCALAR]', 'quick_escalated'],
    [`Isso exige ferramenta. ${ROUTER_ESCALATE}`, 'quick_escalated'],
    ['   ', 'quick_empty'],
    ['a'.repeat(2001), 'quick_too_long'],
    [42, 'quick_invalid'],
  ])('quick answer %j -> pass (%s)', async (content, reason) => {
    const s = make({ quickModel: 'm/x' });
    rapido(s);
    s.handlers.chat = () => new Response(JSON.stringify(chatBody(content, 0.0001)));
    expect(await routeOf(s)).toMatchObject({ kind: 'pass' });
    expect(s.audits[0]!.detail.reason).toBe(reason);
  });

  it.each([[401, 'quick_auth'], [402, 'quick_credit'], [429, 'quick_rate_limit'], [503, 'quick_unavailable']])('quick HTTP %i -> pass without a retry', async (status, reason) => {
    const s = make({ quickModel: 'm/x' });
    rapido(s);
    s.handlers.chat = () => new Response('{}', { status });
    expect(await routeOf(s)).toMatchObject({ kind: 'pass' });
    expect(s.calls.filter((c) => c.url.includes('chat/completions'))).toHaveLength(1);
    expect(s.audits[0]!.detail.reason).toBe(reason);
  });

  it('quick invalid JSON or a thrown fetch -> pass', async () => {
    const s = make({ quickModel: 'm/x' });
    rapido(s);
    s.handlers.chat = () => new Response('<html>');
    expect(await routeOf(s)).toMatchObject({ kind: 'pass' });
    s.handlers.chat = () => {
      throw new TypeError('fetch failed');
    };
    expect(await routeOf(s)).toMatchObject({ kind: 'pass' });
  });

  it('a quick model that never answers is cut at 6 s (fake timers) -> pass', async () => {
    vi.useFakeTimers();
    const s = make({ quickModel: 'm/x' });
    rapido(s);
    s.handlers.chat = () => new Promise<Response>(() => {});
    const p = routeOf(s);
    await vi.advanceTimersByTimeAsync(6500);
    expect(await p).toMatchObject({ kind: 'pass' });
    expect(s.audits[0]!.detail.reason).toBe('quick_timeout');
  });

  it('a missing cost still counts (the cap cannot be skipped by a silent endpoint)', async () => {
    const s = make({ quickModel: 'm/x' });
    rapido(s, { cost: 0 });
    s.handlers.chat = () => new Response(JSON.stringify(chatBody('ok')));
    await routeOf(s);
    expect(s.store.spentTodayUsd()).toBeGreaterThanOrEqual(0.001);
  });

  it('an exception inside the router (history throws) -> pass, never thrown', async () => {
    const s = make({ quickModel: 'm/x' });
    rapido(s);
    const svc = new RouterService({ keys: s.keys, store: s.store, fetch: (async (u: string, i: RequestInit) => (u.endsWith('/alpha/decisions') ? new Response(JSON.stringify(jevBody({ tier: ['rapido', 0.98] }))) : new Response('{}'))) as unknown as typeof fetch, history: () => { throw new Error('db gone'); }, audit: () => {}, log: () => {} });
    expect(await svc.route({ text: 'oi', origin: 'typed' })).toEqual({ kind: 'pass', riskRaised: false });
  });
});

describe('RouterService — every sent Jev call counts toward the cap', () => {
  it('a Jev endpoint that never reports usage still stops the calls after the cap', async () => {
    const s = make({ cap: 0.001 });
    s.handlers.jev = () => new Response(JSON.stringify({ answers: jevBody().answers }));
    for (let i = 0; i < 20; i++) await routeOf(s, `pedido ${i}`);
    const jevCalls = s.calls.filter((c) => c.url.endsWith('/alpha/decisions')).length;
    expect(jevCalls).toBeGreaterThanOrEqual(10);
    expect(jevCalls).toBeLessThanOrEqual(11);
    expect(s.store.capReached()).toBe(true);
  });

  it.each([
    ['200 with invalid JSON', () => new Response('not json')],
    ['a non-ok status', () => new Response('{}', { status: 500 })],
    ['a rate limit', () => new Response('{}', { status: 429 })],
  ])('%s still counts the call', async (_n, make1) => {
    const s = make();
    s.handlers.jev = make1;
    await routeOf(s);
    expect(s.store.spentTodayUsd()).toBeGreaterThan(0);
  });

  it('a timeout after the send counts too', async () => {
    vi.useFakeTimers();
    const s = make();
    s.handlers.jev = (c) => new Promise<Response>((_, rej) => c.init.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
    const p = routeOf(s);
    await vi.advanceTimersByTimeAsync(2000);
    await p;
    expect(s.store.spentTodayUsd()).toBeGreaterThan(0);
  });

  it('a call that reports its cost counts exactly that cost', async () => {
    const s = make();
    s.handlers.jev = () => new Response(JSON.stringify(jevBody({ cost: 0.005 })));
    await routeOf(s);
    expect(s.store.spentTodayUsd()).toBeCloseTo(0.005, 10);
  });
});

describe('RouterService — ordering and secrecy', () => {
  it('two requests are routed one after the other, in order', async () => {
    const s = make();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    s.handlers.jev = async (c) => {
      order.push(`start:${c.json.state}`);
      if (c.json.state === 'primeiro') await gate;
      order.push(`end:${c.json.state}`);
      return new Response(JSON.stringify(jevBody()));
    };
    const a = s.svc.route({ text: 'primeiro', origin: 'typed' });
    const b = s.svc.route({ text: 'segundo', origin: 'typed' });
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(['start:primeiro']);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(['start:primeiro', 'end:primeiro', 'start:segundo', 'end:segundo']);
  });

  it('neither the request text, nor an answer, nor the key shows up in logs, audit or the decision ring', async () => {
    const s = make({ quickModel: 'm/x' });
    const secretAnswer = 'respostasecretaxx';
    for (const mode of ['jev_fail', 'quick', 'routine', 'brain'] as const) {
      s.handlers.jev = () => {
        if (mode === 'jev_fail') return new Response(`erro com ${TEXT_TOKEN}`, { status: 500 });
        const p: Plan = mode === 'quick' ? { tier: ['rapido', 0.99] } : mode === 'routine' ? { tier: ['instantaneo', 0.99], routine: ['r1', 0.99] } : { tier: ['trabalho', 0.99], action: ['sessao', 0.9], risk: ['alto', 0.9] };
        return new Response(JSON.stringify(jevBody(p)));
      };
      s.handlers.chat = () => new Response(JSON.stringify(chatBody(secretAnswer, 0.0001)));
      await routeOf(s, `faz isso ${TEXT_TOKEN}`);
    }
    const all = JSON.stringify([s.audits, s.logs, s.store.decisions()]);
    expect(all).not.toContain(TEXT_TOKEN);
    expect(all).not.toContain(secretAnswer);
    expect(all).not.toContain(KEY);
    expect(s.audits).toHaveLength(4);
  });
});
