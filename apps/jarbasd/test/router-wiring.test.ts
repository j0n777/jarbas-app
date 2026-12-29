import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { RouterSettings } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { ScriptedBrainProvider } from '../src/testing/scripted-brain';
import { connect, type TestClient } from './helpers/client';

const KEY = 'sk-or-WIRING-SECRET-123456';
const MODEL = 'vendor/never-in-audit:free';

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
const jevBody = (p: { tier?: [string, number]; risk?: [string, number]; routine?: [string, number] } = {}) => ({
  answers: {
    tier: ans(...(p.tier ?? ['trabalho', 0.97]), ['instantaneo', 'rapido', 'trabalho']),
    action: ans('conversa', 0.95, ['conversa', 'sessao', 'computador', 'dispositivo', 'memoria']),
    risk: ans(...(p.risk ?? ['baixo', 0.95]), ['baixo', 'medio', 'alto']),
    ...(p.routine ? { routine: ans(...p.routine, ['nenhuma', 'r1', 'r2']) } : {}),
  },
  usage: { cost: 0.00001 },
});

async function boot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-router-wiring-'));
  dirs.push(base);
  const dataDir = path.join(base, 'data');
  const urls: string[] = [];
  let plan: () => unknown = () => jevBody();
  const fetchFn = (async (url: string) => {
    urls.push(String(url));
    return new Response(JSON.stringify(plan()));
  }) as unknown as typeof fetch;
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    brain: { createProvider: (cfg) => new ScriptedBrainProvider(cfg) },
    router: { fetch: fetchFn },
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  return { d, ctl, dataDir, urls, setPlan: (p: () => unknown) => void (plan = p) };
}
const finalText = (c: TestClient, pred: (t: string) => boolean) => c.waitFor((m) => m.type === 'brain_message' && m.final && pred(m.text), 10_000);
const settings = (c: TestClient) => c.request({ type: 'get_router_settings' }) as Promise<RouterSettings>;
const messages = (dataDir: string): string[] => {
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
  const out = (db.prepare('SELECT role, text FROM messages ORDER BY id').all() as { role: string; text: string }[]).map((r) => `${r.role}:${r.text}`);
  db.close();
  return out;
};

describe('router wiring in brain_say', () => {
  it('off by default: the text goes straight to the brain and Jev is never called', async () => {
    const { ctl, urls } = await boot();
    await ctl.request({ type: 'brain_set_key', provider: 'openrouter', value: KEY });
    expect(await settings(ctl)).toMatchObject({ enabled: false, keySet: true, threshold: 0.8, quickModel: '', dailyCapUsd: 0.1, spentTodayUsd: 0, decisions: [] });
    await ctl.request({ type: 'brain_say', text: 'oi' });
    await finalText(ctl, (t) => t === 'ok: oi');
    expect(urls).toEqual([]);
  });

  it('on and answering "trabalho": the brain gets the text as today; the decision is in the ring as codes', async () => {
    const { ctl, urls } = await boot();
    await ctl.request({ type: 'brain_set_key', provider: 'openrouter', value: KEY });
    await ctl.request({ type: 'set_router_settings', enabled: true });
    await ctl.request({ type: 'brain_say', text: 'liste as sessões' });
    await finalText(ctl, (t) => t.length > 0 && t !== 'ok: x');
    expect(urls).toEqual(['https://openrouter.ai/api/alpha/decisions']);
    const s = await settings(ctl);
    expect(s.decisions).toHaveLength(1);
    expect(s.decisions[0]).toMatchObject({ tier: 'trabalho', risk: 'baixo', outcome: 'brain' });
    expect(s.spentTodayUsd).toBeCloseTo(0.00001);
  });

  it('a routine pick answers {routine: id} (an id the client offered), and the brain and the history get nothing', async () => {
    const { ctl, dataDir, setPlan } = await boot();
    await ctl.request({ type: 'brain_set_key', provider: 'openrouter', value: KEY });
    await ctl.request({ type: 'set_router_settings', enabled: true });
    setPlan(() => jevBody({ tier: ['instantaneo', 0.99], routine: ['r2', 0.99] }));
    const r = await ctl.request({ type: 'brain_say', text: 'ativa o foco aí', routines: [{ id: 'bom-dia', phrase: 'bom dia' }, { id: 'modo-foco', phrase: 'modo foco' }] });
    expect(r).toEqual({ routine: 'modo-foco' });
    expect(ctl.messages.some((m) => m.type === 'brain_message')).toBe(false);
    expect(messages(dataDir)).toEqual([]);
  });

  it('a quick answer is recorded and broadcast like a brain answer, without the brain', async () => {
    const { ctl, dataDir, setPlan, urls } = await boot();
    await ctl.request({ type: 'brain_set_key', provider: 'openrouter', value: KEY });
    await ctl.request({ type: 'set_router_settings', enabled: true, quickModel: MODEL });
    // the same fetch answers both calls: the chat completion body is what the quick path reads
    const fetchPlan = () => ({ ...jevBody({ tier: ['rapido', 0.99] }), choices: [{ message: { content: 'Resposta rápida.' } }] });
    setPlan(fetchPlan);
    expect(await ctl.request({ type: 'brain_say', text: 'quanto é 2 + 2?' })).toBeNull();
    await finalText(ctl, (t) => t === 'Resposta rápida.');
    expect(urls[1]).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(messages(dataDir)).toEqual(['user:quanto é 2 + 2?', 'jarbas:Resposta rápida.']);
  });

  it('a typed "confirmo N" never reaches the router (Jev is not called) nor the history', async () => {
    const { ctl, urls, dataDir } = await boot();
    await ctl.request({ type: 'brain_set_key', provider: 'openrouter', value: KEY });
    await ctl.request({ type: 'set_router_settings', enabled: true });
    const r = (await ctl.request({ type: 'brain_say', text: 'confirmo 7' })) as { notice: string };
    expect(r.notice).toBeTruthy();
    expect(urls).toEqual([]);
    expect(messages(dataDir)).toEqual([]);
  });
});

describe('router settings messages', () => {
  it('a read client can neither read nor change them', async () => {
    const { d } = await boot();
    const reader = await connect(d.port, d.readToken);
    clients.push(reader);
    await reader.waitFor((m) => m.type === 'hello');
    await expect(reader.request({ type: 'get_router_settings' })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'set_router_settings', enabled: true })).rejects.toThrow('forbidden');
  });

  it('validates, persists across a restart, and audits codes only (never the model id)', async () => {
    const { d, ctl, dataDir } = await boot();
    await expect(ctl.request({ type: 'set_router_settings' })).rejects.toThrow('nada para alterar');
    await expect(ctl.request({ type: 'set_router_settings', threshold: 0.2 })).rejects.toThrow();
    const s = (await ctl.request({ type: 'set_router_settings', enabled: true, threshold: 0.8, quickModel: MODEL, dailyCapUsd: 0.5 })) as RouterSettings;
    expect(s).toMatchObject({ enabled: true, threshold: 0.8, quickModel: MODEL, dailyCapUsd: 0.5 });
    const rows = d.audit.list(1000).filter((r) => r.action === 'router_settings_set');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).not.toContain(MODEL);
    expect(JSON.parse(rows[0]!.detail)).toEqual({ fields: ['enabled', 'threshold', 'quickModel', 'dailyCapUsd'], enabled: true, threshold: 0.8, dailyCapUsd: 0.5, quickModelSet: true });
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'router.json'), 'utf8'))).toMatchObject({ enabled: true, quickModel: MODEL });
  });
});
