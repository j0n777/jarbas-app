import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { RouterSettings, ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { ScriptedBrainProvider } from '../src/testing/scripted-brain';
import { connect, type TestClient } from './helpers/client';
import { FakeBrain } from './helpers/fake-brain';

/**
 * Jev as the router, end to end through a real daemon: a fake `fetch` stands for /alpha/decisions and chat/completions, a fake
 * brain (or the scripted one with the real /mcp tools) stands for the brain. No network, nothing outside a temp dir.
 */

const KEY = 'sk-or-FLOW-SECRET-0123456789';
const TOKEN = 'zzpedidoultrassecretozz';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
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
    ...(p.routine ? { routine: ans(...p.routine, ['nenhuma', 'r1', 'r2']) } : {}),
  },
  usage: { cost: p.cost ?? 0.00001 },
});

/** The Claude side: answers every text, so a turn ends. */
class AnsweringBrain extends FakeBrain {
  override async say(text: string): Promise<void> {
    await super.say(text);
    this.sid ??= 'sid-1';
    setImmediate(() => {
      this.emit({ type: 'text', text: 'resposta do cérebro', final: true });
      this.emit({ type: 'status', status: 'idle' });
    });
  }
}

async function boot(o: { scripted?: boolean } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-router-flow-'));
  dirs.push(base);
  const dataDir = path.join(base, 'data');
  const projectDir = path.join(base, 'proj');
  fs.mkdirSync(projectDir, { recursive: true });
  const calls: { url: string; body: any }[] = [];
  const h: { jev: () => Promise<Response> | Response; chat: () => Promise<Response> | Response } = {
    jev: () => new Response(JSON.stringify(jevBody())),
    chat: () => new Response(JSON.stringify({ choices: [{ message: { content: 'Quatro.' } }], usage: { cost: 0.0002 } })),
  };
  const fetchFn = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    calls.push({ url: String(url), body });
    return String(url).endsWith('/alpha/decisions') ? h.jev() : h.chat();
  }) as unknown as typeof fetch;
  const brains: AnsweringBrain[] = [];
  const logs: string[] = [];
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    brain: {
      createProvider: (cfg) => {
        if (o.scripted) return new ScriptedBrainProvider(cfg);
        const b = new AnsweringBrain(cfg);
        brains.push(b);
        return b;
      },
    },
    router: { fetch: fetchFn },
    log: (m, x) => logs.push(`${m} ${JSON.stringify(x ?? {})}`),
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  await ctl.request({ type: 'brain_set_key', provider: 'openrouter', value: KEY });
  return { d, ctl, h, calls, brains, logs, projectDir, dataDir };
}
const on = (ctl: TestClient, extra: Record<string, unknown> = {}) => ctl.request({ type: 'set_router_settings', enabled: true, ...extra });
const finalText = (c: TestClient, pred: (t: string) => boolean) =>
  c.waitFor((m) => m.type === 'brain_message' && m.final && pred(m.text), 10_000) as Promise<Extract<ServerMessage, { type: 'brain_message' }>>;
const settings = (c: TestClient) => c.request({ type: 'get_router_settings' }) as Promise<RouterSettings>;
const decisions = (d: RunningDaemon) => d.audit.list(1000).filter((r) => r.action === 'router_decision').map((r) => JSON.parse(r.detail) as Record<string, unknown>);
const sent = (d: RunningDaemon) =>
  d.audit
    .list(1000)
    .filter((r) => r.action === 'send_input')
    .map((r) => (JSON.parse(r.detail) as { text: string }).text);
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout: ${what}`);
}
const ROUTINES = [{ id: 'bom-dia', phrase: 'bom dia' }, { id: 'modo-foco', phrase: 'modo foco' }];

describe('router end to end', () => {
  it('(1) a paraphrase of a routine phrase: {routine}, and the brain gets nothing (not even started)', async () => {
    const { ctl, h, brains, calls } = await boot();
    await on(ctl);
    h.jev = () => new Response(JSON.stringify(jevBody({ tier: ['instantaneo', 0.99], routine: ['r2', 0.98] })));
    expect(await ctl.request({ type: 'brain_say', text: 'liga o negócio do foco', routines: ROUTINES })).toEqual({ routine: 'modo-foco' });
    expect(brains).toHaveLength(0);
    expect(calls).toHaveLength(1);
    // with no catalog (or a stop-command phrase) the same Jev answer cannot name a routine: the brain gets it
    await ctl.request({ type: 'brain_say', text: 'para de falar' });
    await finalText(ctl, (t) => t === 'resposta do cérebro');
    expect(brains[0]!.said).toEqual(['para de falar']);
  });

  it('(2) a quick answer is spoken (final brain_message), stored, and the NEXT message to the brain carries it as a notice', async () => {
    const { ctl, h, brains, calls } = await boot();
    await on(ctl, { quickModel: 'vendor/cheap:free' });
    h.jev = () => new Response(JSON.stringify(jevBody({ tier: ['rapido', 0.99] })));
    expect(await ctl.request({ type: 'brain_say', text: 'quanto é 2 + 2?', origin: 'voice' })).toBeNull();
    await finalText(ctl, (t) => t === 'Quatro.');
    expect(brains).toHaveLength(0);
    const hist = (await ctl.request({ type: 'list_messages' })) as { messages: { role: string; text: string }[] };
    expect(hist.messages.map((m) => `${m.role}:${m.text}`)).toEqual(['user:quanto é 2 + 2?', 'jarbas:Quatro.']);
    expect(calls[1]!.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(calls[1]!.body.model).toBe('vendor/cheap:free');
    h.jev = () => new Response(JSON.stringify(jevBody({ tier: ['trabalho', 0.99], action: ['sessao', 0.95] })));
    await ctl.request({ type: 'brain_say', text: 'liste as sessões' });
    await finalText(ctl, (t) => t === 'resposta do cérebro');
    // (the first text of a fresh brain also carries the opening pack; the notices and the text close it)
    expect(
      brains[0]!.said[0]!.endsWith(
        '[sistema Jarbas: resposta rápida do roteador. Pedido: "quanto é 2 + 2?" Resposta: "Quatro."]\n[sistema Jarbas: dica do roteador: sessao]\nliste as sessões',
      ),
    ).toBe(true);
    const s = await settings(ctl);
    expect(s.spentTodayUsd).toBeCloseTo(0.00001 * 2 + 0.0002);
  });

  it('(3) "trabalho": the brain gets the text exactly as today', async () => {
    const { ctl, brains } = await boot();
    await on(ctl);
    await ctl.request({ type: 'brain_say', text: 'abra o projeto jarbas' });
    await finalText(ctl, (t) => t === 'resposta do cérebro');
    expect(brains[0]!.said).toEqual(['abra o projeto jarbas']);
  });

  it('(5) Jev down, 401, garbage, or slower than 1.5 s: the same as no router, one call each, never a retry', async () => {
    const t0 = await boot();
    await on(t0.ctl);
    const cases: [string, () => Promise<Response> | Response][] = [
      ['500', () => new Response('{}', { status: 500 })],
      ['401', () => new Response('{}', { status: 401 })],
      ['network', () => Promise.reject(new TypeError('fetch failed'))],
      ['garbage', () => new Response('<html>')],
      ['slow', () => new Promise<Response>((r) => setTimeout(() => r(new Response(JSON.stringify(jevBody({ tier: ['instantaneo', 0.99], routine: ['r1', 0.99] })))), 15_000).unref())],
    ];
    let n = 0;
    for (const [name, handler] of cases) {
      t0.h.jev = handler;
      const before = t0.calls.length;
      const started = Date.now();
      const r = await t0.ctl.request({ type: 'brain_say', text: `pedido ${name}`, routines: ROUTINES });
      expect(r, name).toBeNull();
      // far below the 15 s the answer takes, far above the 1.5 s cut on a loaded machine
      if (name === 'slow') expect(Date.now() - started, name).toBeLessThan(10_000);
      await until(() => t0.brains[0]?.said.length === ++n, `brain got ${name}`);
      expect(t0.calls.length - before, name).toBe(1);
    }
    expect(t0.brains[0]!.said.map((s) => s.split('\n').at(-1))).toEqual(cases.map(([name]) => `pedido ${name}`));
    expect(decisions(t0.d).map((x) => x.outcome)).toEqual(['brain', 'brain', 'brain', 'brain', expect.stringMatching(/brain|skipped/)]);
  }, 30_000);

  it('(5b) skipRouter (the client resend after a refused routine): Jev is not called a second time, the brain gets the text', async () => {
    const { ctl, h, brains, calls } = await boot();
    await on(ctl);
    h.jev = () => new Response(JSON.stringify(jevBody({ tier: ['instantaneo', 0.99], routine: ['r1', 0.99] })));
    expect(await ctl.request({ type: 'brain_say', text: 'bom diaaa', routines: ROUTINES })).toEqual({ routine: 'bom-dia' });
    expect(calls).toHaveLength(1);
    // main refused the routine and resends the same text, flagged: no second Jev call
    expect(await ctl.request({ type: 'brain_say', text: 'bom diaaa', skipRouter: true })).toBeNull();
    await until(() => brains[0]?.said.length === 1, 'brain got the resent text');
    expect(calls).toHaveLength(1);
  }, 20_000);

  it('(6) the daily cap spent: Jev is skipped (no call) and the brain gets the text', async () => {
    const { d, ctl, h, brains, calls } = await boot();
    await on(ctl, { dailyCapUsd: 0.0001 });
    h.jev = () => new Response(JSON.stringify(jevBody({ cost: 0.0005 })));
    await ctl.request({ type: 'brain_say', text: 'primeiro' });
    await finalText(ctl, (t) => t === 'resposta do cérebro');
    expect(calls).toHaveLength(1);
    await ctl.request({ type: 'brain_say', text: 'segundo' });
    await until(() => brains[0]!.said.length === 2, 'second text');
    expect(calls).toHaveLength(1);
    expect(decisions(d).map((x) => [x.outcome, x.reason])).toEqual([['brain', undefined], ['skipped', 'cap_reached']]);
  });

  it('(7) neither the request text nor an answer nor the key is in the router audit, the settings or the logs', async () => {
    const { d, ctl, h, logs } = await boot();
    await on(ctl, { quickModel: 'vendor/cheap:free' });
    h.chat = () => new Response(JSON.stringify({ choices: [{ message: { content: 'respostasecretaxx' } }], usage: { cost: 0.0001 } }));
    h.jev = () => new Response(JSON.stringify(jevBody({ tier: ['rapido', 0.99] })));
    await ctl.request({ type: 'brain_say', text: `quanto é ${TOKEN}?` });
    await finalText(ctl, (t) => t === 'respostasecretaxx');
    h.jev = () => new Response(`erro ${TOKEN}`, { status: 500 });
    await ctl.request({ type: 'brain_say', text: `outro ${TOKEN}` });
    const everything = JSON.stringify([decisions(d), await settings(ctl), logs, d.audit.list(1000).filter((r) => r.action.startsWith('router_'))]);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain('respostasecretaxx');
    expect(everything).not.toContain(KEY);
    expect(decisions(d).length).toBeGreaterThanOrEqual(2);
  });
});

describe('router: a high risk turn behaves as "perguntar" (scripted brain, real MCP tools)', () => {
  it('(4) alto with autonomy "autonomo_total": the tool asks a card; without it the same text runs; the flag goes with the turn; the level never changes; destructive stays click-only', async () => {
    const { d, ctl, h, projectDir } = await boot({ scripted: true });
    const root = ((await ctl.request({ type: 'register_project', root: projectDir, name: 'proj' })) as { root: string }).root;
    // at "automatico" a command to a shell already asks; "autonomo_total" is where a safe one runs alone, and where the flag must bite
    await ctl.request({ type: 'set_autonomy', projectRoot: root, level: 'autonomo_total', acknowledgeRisk: true });
    const level = { global: 'automatico', projects: { [root]: 'autonomo_total' } };
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual(level);
    await on(ctl);

    // baseline: Jev says baixo, a safe command runs with no card
    await ctl.request({ type: 'brain_say', text: `no shell: echo um @ ${projectDir}` });
    await finalText(ctl, (t) => t === 'shell: texto enviado');
    expect(sent(d)).toContain('echo um');
    expect(ctl.messages.some((m) => m.type === 'brain_request')).toBe(false);

    // alto: the same kind of command now needs a card, and only the click runs it
    h.jev = () => new Response(JSON.stringify(jevBody({ risk: ['alto', 0.9] })));
    await ctl.request({ type: 'brain_say', text: `no shell: echo dois @ ${projectDir}` });
    const card = (await ctl.waitFor((m) => m.type === 'brain_request', 10_000)) as Extract<ServerMessage, { type: 'brain_request' }>;
    expect(sent(d)).not.toContain('echo dois');
    await ctl.request({ type: 'brain_confirm', requestId: card.request.id, approve: true });
    await until(() => sent(d).includes('echo dois'), 'echo dois sent after the click');
    await finalText(ctl, (t) => t === 'shell: texto enviado' && ctl.messages.filter((m) => m.type === 'brain_message').length >= 2);

    // the flag left with the turn: the next one (Jev baixo again) runs with no card
    h.jev = () => new Response(JSON.stringify(jevBody()));
    const requestsBefore = ctl.messages.filter((m) => m.type === 'brain_request').length;
    await ctl.request({ type: 'brain_say', text: `no shell: echo tres @ ${projectDir}` });
    await until(() => sent(d).includes('echo tres'), 'echo tres sent without a card');
    expect(ctl.messages.filter((m) => m.type === 'brain_request').length).toBe(requestsBefore);

    // alto + a destructive command: a card with the destructive risk, typed text cannot apply it
    h.jev = () => new Response(JSON.stringify(jevBody({ risk: ['alto', 0.9] })));
    await ctl.request({ type: 'brain_say', text: `no shell: rm -rf x @ ${projectDir}` });
    await until(() => ctl.messages.filter((m) => m.type === 'brain_request').length === requestsBefore + 1, 'destructive card');
    const dcard = ctl.messages.filter((m): m is Extract<ServerMessage, { type: 'brain_request' }> => m.type === 'brain_request').at(-1)!;
    expect(dcard.request.risk).toMatchObject({ kind: 'destructive' });
    const typed = (await ctl.request({ type: 'brain_say', text: `confirmo ${dcard.request.number}` })) as { notice: string };
    expect(typed.notice).toContain('clique');
    expect(sent(d)).not.toContain('rm -rf x');
    await ctl.request({ type: 'brain_confirm', requestId: dcard.request.id, approve: false });

    // the saved autonomy level never moved
    expect(await ctl.request({ type: 'get_autonomy' })).toEqual(level);
    // the audit has the codes (alto) and no text
    expect(decisions(d).filter((x) => x.risk === 'alto')).toHaveLength(2);
  }, 60_000);
});
