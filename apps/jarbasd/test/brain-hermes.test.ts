import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrainPolicy } from '@jarbas/brain';
import type { BridgeWait, ServerMessage } from '@jarbas/protocol';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createBrainHermesPort } from '../src/brain-hermes';
import { BrainRequests } from '../src/brain-requests';
import { createHermesBridge } from '../src/hermes-bridge';
import { createHermesService, type HermesSessionStore, memoryHermesSessions } from '../src/hermes-service';
import { createBrainToolRunner } from '../src/mcp-route';

// A FAKE hermes (fixtures/fake-hermes.mjs): the real CLI is never run.
const FAKE = fileURLToPath(new URL('./fixtures/fake-hermes.mjs', import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-brain-hermes-'));
afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

const SECRET_TEXT = 'mande o relatório de vendas do trimestre';
let seq = 0;

function world(opts: { requestTimeoutMs?: number; level?: 'perguntar' | 'autonomo_total' } = {}) {
  const log = path.join(work, `calls-${++seq}.jsonl`);
  const bridge = createHermesBridge({ binary: { file: process.execPath, args: [FAKE, `--fake-log=${log}`] }, tmpDir: work });
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const audit = (actor: string, action: string, detail: Record<string, unknown>) => audits.push({ actor, action, detail });
  const sent: ServerMessage[] = [];
  const requests = new BrainRequests({ broadcast: (m) => sent.push(m), audit, ...(opts.requestTimeoutMs ? { timeoutMs: opts.requestTimeoutMs } : {}) });
  const policy = new BrainPolicy({
    sessions: () => [],
    projects: () => [],
    hasOpenAsks: () => false,
    createdByBrain: () => false,
    isIdle: () => true,
    autonomy: () => opts.level ?? 'perguntar',
    now: Date.now,
  });
  const run = createBrainToolRunner({
    policy,
    manager: { list: () => [], readSession: () => { throw new Error('x'); }, spawn: async () => { throw new Error('x'); }, send: async () => {}, stop: async () => {} },
    requests,
    broadcast: () => {},
    audit,
    log: () => {},
    hermes: createBrainHermesPort(createHermesService({ bridge, sessions: memoryHermesSessions(), audit, broadcast: () => {} })),
  });
  const asks = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[] }) : []).filter((c) => c.args.includes('chat'));
  const card = async () => {
    for (let i = 0; i < 400; i++) {
      const m = sent.find((x): x is Extract<ServerMessage, { type: 'brain_request' }> => x.type === 'brain_request');
      if (m) return m.request;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('no card');
  };
  return { run, requests, audits, card, asks, sent };
}
const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('');
const signal = () => new AbortController().signal;

describe('hermes tools through the daemon runner', () => {
  it('lists profiles and sessions with no card, and audits counts only', async () => {
    const w = world();
    const p = await w.run('hermes_perfis', {}, signal());
    expect(text(p)).toContain('perfil: trabalho');
    const s = await w.run('hermes_sessoes', { perfil: 'trabalho', limite: 2 }, signal());
    expect(text(s)).toContain('20261105_143012_ab12cd');
    expect(w.sent.filter((m) => m.type === 'brain_request')).toEqual([]);
    expect(w.audits.filter((a) => a.action === 'brain_hermes')).toEqual([
      { actor: 'brain', action: 'brain_hermes', detail: { op: 'profiles', ok: true, count: 3 } },
      { actor: 'brain', action: 'brain_hermes', detail: { op: 'sessions', ok: true, profile: 'trabalho', count: 2 } },
    ]);
    expect(JSON.stringify(w.audits)).not.toContain('Relatório semanal');
  });

  it('the card shows the exact text and nothing is sent until "confirmo N"; the reply comes back; audit has no text', async () => {
    const w = world();
    const pending = w.run('hermes_perguntar', { perfil: 'trabalho', texto: SECRET_TEXT, objetivo: 'saber vendas' }, signal());
    const req = await w.card();
    expect(req).toMatchObject({ action: 'hermes_ask', summary: `Mandar para o Hermes, perfil trabalho, nova sessão: ${SECRET_TEXT}`, objetivo: 'saber vendas' });
    expect(req.sessionId).toBeUndefined();
    expect(req.risk).toBeUndefined();
    await new Promise((r) => setTimeout(r, 200));
    expect(w.asks()).toEqual([]); // still waiting: nothing was sent
    expect(w.requests.answerTyped(req.number!, true)).toBe(`pedido #${req.number} confirmado`);
    const r = await pending;
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain(`resposta para: ${SECRET_TEXT}`);
    expect(w.asks()).toHaveLength(1);
    const audited = JSON.stringify(w.audits);
    expect(audited).not.toContain(SECRET_TEXT);
    expect(audited).not.toContain('resposta para');
    expect(w.audits.filter((a) => a.action === 'brain_hermes').map((a) => a.detail.op)).toEqual(['profiles', 'ask_start', 'ask']);
    expect(w.audits.find((a) => a.action === 'brain_hermes' && a.detail.op === 'ask')!.detail).toMatchObject({ ok: true, profile: 'trabalho' });
  });

  it('"recuso N" sends nothing', async () => {
    const w = world();
    const pending = w.run('hermes_perguntar', { perfil: 'trabalho', texto: SECRET_TEXT }, signal());
    const req = await w.card();
    w.requests.answerTyped(req.number!, false);
    const r = await pending;
    expect(r.refusal?.code).toBe('user_declined');
    expect(w.asks()).toEqual([]);
  });

  it('an expired card (nobody answered) sends nothing', async () => {
    const w = world({ requestTimeoutMs: 150 });
    const r = await w.run('hermes_perguntar', { perfil: 'trabalho', texto: SECRET_TEXT }, signal());
    expect(r.refusal?.code).toBe('user_declined');
    expect(w.asks()).toEqual([]);
    expect(w.sent.some((m) => m.type === 'brain_request_resolved' && !m.approved)).toBe(true);
  });

  it('a client that goes away (abort) cancels the pending card and sends nothing', async () => {
    const w = world();
    const abort = new AbortController();
    const pending = w.run('hermes_perguntar', { perfil: 'trabalho', texto: SECRET_TEXT }, abort.signal);
    await w.card();
    abort.abort();
    expect((await pending).refusal?.code).toBe('user_declined');
    expect(w.asks()).toEqual([]);
  });

  it('at "perguntar" a card is required and no grant is audited', async () => {
    const w = world({ level: 'perguntar' });
    const pending = w.run('hermes_perguntar', { perfil: 'trabalho', texto: SECRET_TEXT }, signal());
    const req = await w.card();
    expect(w.asks()).toEqual([]);
    w.requests.answer(req.id, false);
    await pending;
    expect(w.audits.some((a) => a.action === 'brain_autonomy_allowed')).toBe(false);
    expect(w.asks()).toEqual([]);
  });

  // 17/11 (Jonata): the brain judges first; a safe text goes without a card at "autonomo_total" (audited grant)
  it('a safe text at "autonomo_total" is sent without a card, with an audited grant', async () => {
    const w = world({ level: 'autonomo_total' });
    const r = await w.run('hermes_perguntar', { perfil: 'trabalho', texto: SECRET_TEXT }, signal());
    expect(w.sent.filter((m) => m.type === 'brain_request')).toEqual([]);
    expect(w.asks()).toHaveLength(1);
    expect(w.audits.some((a) => a.action === 'brain_autonomy_allowed')).toBe(true);
    expect(text(r)).toContain(`resposta para: ${SECRET_TEXT}`);
  });

  it('a destructive text at "autonomo_total" still needs the card, with the risk, and no grant is audited', async () => {
    const w = world({ level: 'autonomo_total' });
    const pending = w.run('hermes_perguntar', { perfil: 'trabalho', texto: 'rm -rf /' }, signal());
    const req = await w.card();
    expect(req.risk?.kind).toBe('destructive');
    expect(w.asks()).toEqual([]);
    w.requests.answer(req.id, false);
    await pending;
    expect(w.audits.some((a) => a.action === 'brain_autonomy_allowed')).toBe(false);
    expect(w.asks()).toEqual([]);
  });

  it('a destructive text needs the click: "confirmo N" does not apply, the click does', async () => {
    const w = world();
    const pending = w.run('hermes_perguntar', { perfil: 'trabalho', texto: 'rm -rf /' }, signal());
    const req = await w.card();
    expect(req.risk?.kind).toBe('destructive');
    expect(w.requests.answerTypedResult(req.number!, true)?.applied).toBe(false);
    expect(w.asks()).toEqual([]);
    w.requests.answer(req.id, true);
    await pending;
    expect(w.asks()).toHaveLength(1);
  });

  it('an unknown profile never reaches a card', async () => {
    const w = world();
    const r = await w.run('hermes_perguntar', { perfil: 'fantasma', texto: 'oi' }, signal());
    expect(r.refusal?.code).toBe('unknown_profile');
    expect(w.sent.filter((m) => m.type === 'brain_request')).toEqual([]);
    expect(w.asks()).toEqual([]);
  });

  it('without a bridge the tools say so', async () => {
    const policy = new BrainPolicy({ sessions: () => [], projects: () => [], hasOpenAsks: () => false, createdByBrain: () => false, isIdle: () => true, now: Date.now });
    const run = createBrainToolRunner({
      policy,
      manager: { list: () => [], readSession: () => { throw new Error('x'); }, spawn: async () => { throw new Error('x'); }, send: async () => {}, stop: async () => {} },
      requests: new BrainRequests({ broadcast: () => {}, audit: () => {} }),
      broadcast: () => {},
      audit: () => {},
      log: () => {},
    });
    const r = await run('hermes_perfis', {}, signal());
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/indisponível/);
  });
});

const UNIQUE = 'segredo-unico-7f3a9c';

function service(flags: string[] = [], opts: { sessions?: HermesSessionStore; timeoutMs?: number } = {}) {
  const log = path.join(work, `calls-${++seq}.jsonl`);
  const bridge = createHermesBridge({ binary: { file: process.execPath, args: [FAKE, `--fake-log=${log}`, ...flags] }, tmpDir: work });
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const waits: BridgeWait[] = [];
  const sessions = opts.sessions ?? memoryHermesSessions();
  const s = createHermesService({
    bridge,
    sessions,
    audit: (actor, action, detail) => audits.push({ actor, action, detail }),
    broadcast: (m) => {
      if (m.type === 'bridge_wait') waits.push(m.wait);
    },
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });
  const chats = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[] }) : []).filter((c) => c.args.includes('chat'));
  return { s, audits, waits, chats, sessions };
}

describe('HermesService', () => {
  it("'anterior' without a stored id is refused: nothing is sent and no wait is shown", async () => {
    const w = service();
    await expect(createBrainHermesPort(w.s).ask('trabalho', 'oi', { sessao: 'anterior' })).rejects.toThrow('ainda não há uma conversa anterior com esse perfil do Hermes por aqui');
    expect(w.chats()).toEqual([]);
    expect(w.waits).toEqual([]);
    expect(createBrainHermesPort(w.s).lastSession('trabalho')).toBeUndefined();
  });

  it("remembers the session: 'anterior' resumes it (per profile), 'nova' does not", async () => {
    const w = service();
    const port = createBrainHermesPort(w.s);
    expect(await port.ask('trabalho', 'oi')).toEqual({ reply: 'resposta para: oi', sessionId: '20261116_000000_fake', continued: false });
    expect(port.lastSession('trabalho')).toBe('20261116_000000_fake');
    expect(port.lastSession('default')).toBeUndefined();
    expect((await port.ask('trabalho', 'oi', { sessao: 'anterior' })).continued).toBe(true);
    expect(w.chats().at(-1)!.args).toContain('--resume');
    expect((await port.ask('trabalho', 'oi', { sessao: '20261105_143012_ab12cd' })).sessionId).toBe('20261105_143012_ab12cd');
    expect(port.lastSession('trabalho')).toBe('20261105_143012_ab12cd');
    await port.ask('trabalho', 'oi', { sessao: 'nova' });
    expect(w.chats().at(-1)!.args).not.toContain('--resume');
  });

  it('a new session whose id is not reported forgets the older one', async () => {
    const sessions = memoryHermesSessions();
    sessions.set('trabalho', 'antiga123');
    const w = service(['--fake-mode=nosession'], { sessions });
    await w.s.ask('user', 'trabalho', 'oi');
    expect(w.s.lastSession('trabalho')).toBeUndefined();
  });

  it('shows waiting then done, with the profile as target and never the text', async () => {
    const w = service();
    await w.s.ask('user', 'trabalho', UNIQUE);
    expect(w.waits.map((x) => x.state)).toEqual(['waiting', 'done']);
    expect(w.waits[0]).toMatchObject({ bridge: 'hermes', target: 'trabalho', origin: 'user', limitMs: 80_000 });
    expect(w.waits[1]!.id).toBe(w.waits[0]!.id);
    expect(JSON.stringify(w.waits)).not.toContain(UNIQUE);
    expect(w.s.waits()).toEqual([]);
  });

  it('a timeout ends the wait as timeout, a failure as failed', async () => {
    const slow = service(['--fake-mode=slow'], { timeoutMs: 1500 });
    await expect(slow.s.ask('brain', 'trabalho', 'oi')).rejects.toThrow('o Hermes demorou demais para responder');
    expect(slow.waits.map((x) => x.state)).toEqual(['waiting', 'timeout']);
    const failing = service(['--fake-mode=fail']);
    await expect(failing.s.ask('brain', 'trabalho', 'oi')).rejects.toThrow('o Hermes terminou com erro');
    expect(failing.waits.map((x) => x.state)).toEqual(['waiting', 'failed']);
  }, 40_000);

  it('cancel ends the wait as cancelled; a second ask to the same profile is refused while one waits', async () => {
    const w = service(['--fake-mode=slow']);
    const pending = w.s.ask('user', 'trabalho', 'oi').catch((e: unknown) => (e as Error).message);
    await vi.waitFor(() => expect(w.chats()).toHaveLength(1), { timeout: 15_000 });
    expect(w.s.waits()).toHaveLength(1);
    await expect(w.s.ask('user', 'trabalho', 'outra')).rejects.toThrow('já há um envio em andamento para esse perfil do Hermes');
    expect(w.waits).toHaveLength(1);
    expect(w.s.cancel('nada')).toBe(false);
    expect(w.s.cancel(w.s.waits()[0]!.id)).toBe(true);
    expect(await pending).toBe('o envio ao Hermes foi cancelado');
    expect(w.waits.map((x) => x.state)).toEqual(['waiting', 'cancelled']);
    expect(w.s.waits()).toEqual([]);
  }, 40_000);

  it('cancelAll resolves only after every wait ended', async () => {
    const w = service(['--fake-mode=slow']);
    const pending = w.s.ask('user', 'trabalho', 'oi').catch(() => 'rejected');
    await vi.waitFor(() => expect(w.chats()).toHaveLength(1), { timeout: 15_000 });
    await w.s.cancelAll();
    expect(w.waits.map((x) => x.state)).toEqual(['waiting', 'cancelled']);
    expect(w.audits.at(-1)!.detail).toMatchObject({ op: 'ask', ok: false, code: 'cancelled' });
    expect(await pending).toBe('rejected');
  }, 40_000);

  it('audits codes, profile, counts and booleans only: never the text, the reply or an invalid profile', async () => {
    const w = service();
    await w.s.ask('brain', 'trabalho', UNIQUE);
    await w.s.ask('user', 'trabalho', UNIQUE, 'anterior');
    await w.s.ask('user', `${UNIQUE} x`, 'oi').catch(() => {});
    await w.s.ask('user', 'trabalho', 'oi', `-${UNIQUE}`).catch(() => {});
    expect(JSON.stringify(w.audits)).not.toContain(UNIQUE);
    expect(JSON.stringify(w.audits)).not.toContain('resposta para');
    expect(w.audits.map((a) => `${a.actor} ${a.action} ${String(a.detail.op)}`)).toEqual([
      'brain brain_hermes ask_start',
      'brain brain_hermes ask',
      'user ui_hermes ask_start',
      'user ui_hermes ask',
      'user ui_hermes ask',
      'user ui_hermes ask',
    ]);
    const allowed = ['op', 'ok', 'code', 'profile', 'chars', 'continued'];
    for (const a of w.audits) expect(Object.keys(a.detail).filter((k) => !allowed.includes(k))).toEqual([]);
    expect(w.audits[3]!.detail).toMatchObject({ ok: true, continued: true });
  });

  it('state reports the version, or the fixed reason', async () => {
    expect(await service().s.state()).toEqual({ hermes: { available: true, version: '0.23.0' } });
    expect(await service(['--fake-version=0.1.0']).s.state()).toEqual({ hermes: { available: false, reason: 'o Hermes está desatualizado: é preciso a versão 0.23.0 ou mais nova (a instalada é a 0.1.0)' } });
  });
});
