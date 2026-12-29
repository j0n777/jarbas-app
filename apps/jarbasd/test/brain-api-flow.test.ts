import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { ServerMessage } from '@jarbas/protocol';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { IMAGE_OMITTED } from '../src/brain-api-external';
import { NEW_CONVERSATION_NOTICE } from '../src/brain-host';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { connect, type TestClient } from './helpers/client';
import { FakeBrain } from './helpers/fake-brain';

/**
 * The API brain through a real daemon: a fake OpenAI-compatible server on 127.0.0.1 (the provider and the probe talk to it),
 * the real /mcp endpoint for the tools, a fake Claude brain for the other side. No external network, nothing outside a temp dir.
 */

const KEY = 'sk-flow-SECRETKEY-0123456789abcdef';
const OPENAI = 'https://api.openai.com/v1';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

type Reply =
  | { text: string }
  | { tool: { name: string; args: unknown } }
  | { status: number; body: string }
  | Promise<{ text: string } | { tool: { name: string; args: unknown } } | { status: number; body: string }>;
interface Rec {
  auth: string | undefined;
  body: any;
}

/** A fake Chat Completions server (SSE) and `/models`; `script` answers the nth completion request. */
async function fakeProvider(script: (n: number, body: any) => Reply) {
  const requests: Rec[] = [];
  const modelCalls: (string | undefined)[] = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const auth = req.headers.authorization;
      if (req.method === 'GET' && req.url === '/v1/models') {
        modelCalls.push(auth);
        if (auth !== `Bearer ${KEY}`) return void res.writeHead(401).end('{}');
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'm-a' }, { id: 'm-b' }] }));
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const n = requests.length;
        requests.push({ auth, body });
        const r = await script(n, body);
        if ('status' in r) return void res.writeHead(r.status, { 'content-type': 'application/json' }).end(r.body);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = (d: unknown) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: d }] })}\n\n`);
        if ('text' in r) delta({ content: r.text });
        else delta({ tool_calls: [{ index: 0, id: `call_${n}`, type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] });
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } })}\n\n`);
        return void res.end('data: [DONE]\n\n');
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  servers.push(srv);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  return { base, requests, modelCalls };
}

/** The Claude side: never spawns anything; one started on a resume says its conversation is gone (the id was an API one). */
class ClaudeFake extends FakeBrain {
  override async start(opts: { resumeId?: string }): Promise<void> {
    await super.start(opts);
    if (opts.resumeId !== undefined) this.dieOnSay = { reason: 'exited_before_init', detail: 'conversa não encontrada' };
  }
  override async say(text: string): Promise<void> {
    await super.say(text);
    this.sid ??= randomUUID();
    setImmediate(() => {
      this.emit({ type: 'text', text: 'resposta do claude', final: true });
      this.emit({ type: 'status', status: 'idle' });
    });
  }
}

async function boot(opts: { dataDir?: string; redirectTo?: string } = {}) {
  const base = opts.dataDir === undefined ? fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-apiflow-')) : undefined;
  if (base) dirs.push(base);
  const dataDir = opts.dataDir ?? path.join(base!, 'data');
  const logs: string[] = [];
  const claudeBrains: ClaudeFake[] = [];
  // the OpenAI preset points at a real host: the test sends it to the fake server instead
  const redirect = opts.redirectTo;
  const fetchFn: typeof fetch = (url, init) => fetch(redirect !== undefined && String(url).startsWith(OPENAI) ? String(url).replace(OPENAI, redirect) : url, init);
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    brain: {
      createProvider: (cfg) => {
        const b = new ClaudeFake(cfg);
        claudeBrains.push(b);
        return b;
      },
    },
    brainApi: { fetch: fetchFn, keyWaitMs: 50 },
    log: (m, x) => logs.push(`${m} ${JSON.stringify(x ?? {})}`),
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  await ctl.request({ type: 'set_vault_settings', settings: { memoriaAuto: 'off' } }); // these tests are about the click flow (the switch off); the grounding flow is in memory-auto.test.ts
  clients.push(ctl);
  return { d, ctl, dataDir, logs, claudeBrains };
}

const finalText = (c: TestClient, text: string) =>
  c.waitFor((m) => m.type === 'brain_message' && m.final && m.text === text, 10_000) as Promise<Extract<ServerMessage, { type: 'brain_message' }>>;
const statuses = (c: TestClient) => c.messages.filter((m): m is Extract<ServerMessage, { type: 'brain_status' }> => m.type === 'brain_status');
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout: ${what}`);
}
const idles = (c: TestClient) => statuses(c).filter((s) => s.status === 'idle').length;
const apiFiles = (dataDir: string): string[] => {
  try {
    return fs.readdirSync(path.join(dataDir, 'brain', 'api'));
  } catch {
    return [];
  }
};
const sent = (d: RunningDaemon) =>
  d.audit
    .list(1000)
    .filter((r) => r.action === 'send_input')
    .map((r) => (JSON.parse(r.detail) as { text: string }).text);

/** The order the Cérebro screen follows: the model, the key, and only then the provider (an incomplete API brain is refused). */
async function useOpenai(ctl: TestClient, model = 'gpt-x') {
  await ctl.request({ type: 'set_brain_settings', apiModel: { provider: 'openai', model } });
  await ctl.request({ type: 'brain_set_key', provider: 'openai', value: KEY });
  await ctl.request({ type: 'set_brain_settings', provider: 'openai' });
}

async function useCustom(ctl: TestClient, base: string, model = 'm-a') {
  await ctl.request({ type: 'set_brain_settings', provider: 'custom', customUrl: base, profile: 'full', apiModel: { provider: 'custom', model } });
  await ctl.request({ type: 'brain_set_key', provider: 'custom', value: KEY });
}

describe('API brain through the daemon', () => {
  it('a local address runs the compact profile by default: short prompt, only the read-only tools, a forbidden tool never reaches the daemon', async () => {
    const fake = await fakeProvider((n) => (n === 0 ? { tool: { name: 'mcp__jarbas__executar_comando', args: { comando: 'Get-Date' } } } : { text: 'não posso' }));
    const { ctl } = await boot();
    await ctl.request({ type: 'set_brain_settings', provider: 'custom', customUrl: fake.base, apiModel: { provider: 'custom', model: 'm-a' } });
    await ctl.request({ type: 'brain_set_key', provider: 'custom', value: KEY });
    const s = (await ctl.request({ type: 'get_brain_settings' })) as { profile: string; profileAuto: boolean };
    expect(s).toMatchObject({ profile: 'compact', profileAuto: true });
    await ctl.request({ type: 'brain_say', text: 'que horas são' });
    await finalText(ctl, 'não posso');
    const first = fake.requests[0]!.body;
    const names = (first.tools as { function: { name: string } }[]).map((t) => t.function.name);
    expect(names).toContain('mcp__jarbas__list_sessions');
    expect(names).toContain('mcp__jarbas__abrir_tela');
    expect(names).not.toContain('mcp__jarbas__executar_comando');
    expect(names).not.toContain('mcp__jarbas__send_to_session');
    expect(JSON.stringify(first.messages[0]).length).toBeLessThan(3000);
    // the model asked for a tool outside the list: refused with the fixed text, nothing ran
    const tool = (fake.requests[1]!.body.messages as { role: string; content: string }[]).find((m) => m.role === 'tool')!;
    expect(tool.content).toContain('ferramenta desconhecida'); // the provider already refuses a name it never offered (compactTools is the second lock)
    await ctl.request({ type: 'set_brain_settings', profile: 'full' });
    expect(((await ctl.request({ type: 'get_brain_settings' })) as { profile: string }).profile).toBe('full');
  });

  it('chooses, tests and talks: the key reaches the provider, the tools are the jarbas ones, a read tool result comes back and the answer arrives', async () => {
    const fake = await fakeProvider((n) => (n === 0 ? { tool: { name: 'mcp__jarbas__list_sessions', args: {} } } : { text: 'tudo certo' }));
    const { ctl, claudeBrains } = await boot();

    const s0 = (await ctl.request({ type: 'get_brain_settings' })) as { provider: string; apis: { provider: string; keySet: boolean }[] };
    expect(s0.provider).toBe('claude');
    expect(s0.apis).toHaveLength(6);
    expect(s0.apis.every((a) => !a.keySet)).toBe(true);

    await ctl.request({ type: 'set_brain_settings', provider: 'custom', customUrl: fake.base, profile: 'full', apiModel: { provider: 'custom', model: 'm-a' } });
    const keyed = (await ctl.request({ type: 'brain_set_key', provider: 'custom', value: KEY })) as { apis: { provider: string; keySet: boolean }[] };
    expect(keyed.apis.find((a) => a.provider === 'custom')!.keySet).toBe(true);
    expect(await ctl.request({ type: 'brain_test', provider: 'custom' })).toEqual({ ok: true, models: ['m-a', 'm-b'], modelKnown: true });
    expect(fake.modelCalls).toEqual([`Bearer ${KEY}`]);

    await ctl.request({ type: 'brain_say', text: 'liste as sessões' });
    await finalText(ctl, 'tudo certo');
    const first = fake.requests[0]!;
    expect(first.auth).toBe(`Bearer ${KEY}`);
    expect(first.body.model).toBe('m-a');
    const names = (first.body.tools as { function: { name: string } }[]).map((t) => t.function.name);
    expect(names).toContain('mcp__jarbas__list_sessions');
    expect(names).toContain('mcp__jarbas__send_to_session');
    expect(names.every((n) => n.startsWith('mcp__jarbas__') && !n.includes('aprovar_ferramenta') && !n.includes('ext-'))).toBe(true);
    // the tool ran through /mcp and its result is in the next round
    const second = fake.requests[1]!.body.messages as { role: string; content: string }[];
    expect(second.some((m) => m.role === 'tool')).toBe(true);
    // the Claude CLI brain was never created
    expect(claudeBrains).toHaveLength(0);
    // the prompt carries no line about connections (the API brain has none)
    expect(JSON.stringify(first.body.messages[0])).not.toContain('ext-');
  });

  it('a tool that needs a card waits for the click; a refusal reaches the model as recusado; a destructive command never runs without it', async () => {
    const results: string[] = [];
    let sessionId = '';
    const fake = await fakeProvider((n, body) => {
      const last = (body.messages as { role: string; content: string }[]).at(-1)!;
      if (last.role === 'tool') {
        results.push(last.content);
        return { text: `fim ${results.length}` };
      }
      const text = n === 0 ? 'echo oi' : 'rm -rf x';
      return { tool: { name: 'mcp__jarbas__send_to_session', args: { sessionId, text } } };
    });
    const { d, ctl } = await boot();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-apiflow-proj-'));
    dirs.push(root);
    const project = (await ctl.request({ type: 'register_project', root, name: 'proj' })) as { root: string };
    sessionId = ((await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: project.root, title: 'sh' } })) as { id: string }).id;
    await useCustom(ctl, fake.base);

    // 1. approved by click
    await ctl.request({ type: 'brain_say', text: 'manda' });
    const m1 = await ctl.waitFor((m) => m.type === 'brain_request', 10_000);
    if (m1.type !== 'brain_request') throw new Error('unexpected');
    expect(sent(d)).not.toContain('echo oi');
    await ctl.request({ type: 'brain_confirm', requestId: m1.request.id, approve: true });
    await finalText(ctl, 'fim 1');
    expect(sent(d)).toContain('echo oi');

    // 2. destructive (default autonomy): pending with the risk, nothing sent; the refusal comes back to the model
    await ctl.request({ type: 'brain_say', text: 'apaga' });
    await until(() => ctl.messages.filter((m) => m.type === 'brain_request').length === 2, 'second request');
    const m2 = ctl.messages.filter((m) => m.type === 'brain_request')[1]!;
    if (m2.type !== 'brain_request') throw new Error('unexpected');
    expect(m2.request.risk).toMatchObject({ kind: 'destructive' });
    await new Promise((r) => setTimeout(r, 150));
    expect(sent(d)).not.toContain('rm -rf x');
    await ctl.request({ type: 'brain_confirm', requestId: m2.request.id, approve: false });
    await finalText(ctl, 'fim 2');
    expect(results[1]).toContain('recusado');
    expect(sent(d)).not.toContain('rm -rf x');
  });

  it('the key is nowhere: not in the database, snapshot, audit, logs, messages, answers nor the conversation file', async () => {
    const fake = await fakeProvider((n) => (n === 0 ? { text: 'resposta' } : { status: 401, body: JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }) }));
    const { d, ctl, dataDir, logs } = await boot();
    const answers: unknown[] = [];
    await ctl.request({ type: 'set_brain_settings', provider: 'custom', customUrl: fake.base, profile: 'full', apiModel: { provider: 'custom', model: 'm-a' } });
    answers.push(await ctl.request({ type: 'brain_set_key', provider: 'custom', value: KEY }));
    answers.push(await ctl.request({ type: 'get_brain_settings' }));
    answers.push(await ctl.request({ type: 'brain_test', provider: 'custom' }));
    await ctl.request({ type: 'brain_say', text: 'oi' });
    await finalText(ctl, 'resposta');
    await until(() => apiFiles(dataDir).length === 1, 'conversation file');
    // a failing turn whose provider body carries the key
    await ctl.request({ type: 'brain_say', text: 'de novo' });
    await ctl.waitFor((m) => m.type === 'brain_status' && m.status === 'error');
    const snap = (await ctl.request({ type: 'snapshot_db' })) as { path: string };

    expect(JSON.stringify(answers)).not.toContain(KEY);
    expect(JSON.stringify(ctl.messages)).not.toContain(KEY);
    expect(JSON.stringify(d.audit.list(5000))).not.toContain(KEY);
    expect(logs.join('\n')).not.toContain(KEY);
    const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'), { readOnly: true });
    const kv = JSON.stringify(db.prepare('SELECT key, value FROM kv').all());
    db.close();
    expect(kv).not.toContain(KEY);
    expect(kv).toContain('brain_provider');
    expect(fs.readFileSync(snap.path).includes(KEY)).toBe(false);
    for (const rel of fs.readdirSync(dataDir, { recursive: true }) as string[]) {
      const full = path.join(dataDir, rel);
      if (fs.statSync(full).isFile()) expect(fs.readFileSync(full).includes(KEY), rel).toBe(false);
    }
    // the conversation file holds the talk, never the system prompt
    const file = fs.readFileSync(path.join(dataDir, 'brain', 'api', apiFiles(dataDir)[0]!), 'utf8');
    expect(file).toContain('resposta');
    expect(file).not.toContain('Jarbas-cérebro');
    // audited by code only
    const actions = d.audit.list(5000).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['brain_provider_set', 'brain_api_model_set', 'brain_api_url_set', 'brain_key_set', 'brain_test']));
  });

  it('no key: the text fails with the PT-BR reason and the Claude brain is never created; 401, 402 and 429 become fixed messages without the provider body', async () => {
    const codes = [401, 402, 429];
    const fake = await fakeProvider((n) => ({ status: codes[n] ?? 401, body: `{"error":"bad key ${KEY}"}` }));
    const { ctl, claudeBrains } = await boot({ redirectTo: undefined });
    // an API provider with a model but no saved key cannot even be chosen (the screen keeps it a draft)
    await expect(ctl.request({ type: 'set_brain_settings', provider: 'openai', apiModel: { provider: 'openai', model: 'gpt-x' } })).rejects.toThrow('salve a chave do OpenAI antes de usar este cérebro');
    expect(((await ctl.request({ type: 'get_brain_settings' })) as { provider: string }).provider).toBe('claude');
    expect(claudeBrains).toHaveLength(0);

    // a Personalizado endpoint on this machine, with a key, answering the failures
    await useCustom(ctl, fake.base);
    const expected = ['chave da API recusada', 'sem crédito', 'limite de uso'];
    for (const [i, text] of expected.entries()) {
      await ctl.request({ type: 'brain_say', text: `t${i}` });
      const err = (await ctl.waitFor((m) => m.type === 'brain_status' && m.status === 'error' && m.detail?.includes(text) === true, 10_000)) as Extract<ServerMessage, { type: 'brain_status' }>;
      expect(err.detail).not.toContain(KEY);
      expect(err.detail).not.toContain('bad key');
    }
    expect(claudeBrains).toHaveLength(0);
  });

  it('Claude to API to Claude with the brain idle restarts it with the new-conversation notice; API to API keeps the conversation', async () => {
    const fake = await fakeProvider((n) => ({ text: `api ${n}` }));
    const { ctl, claudeBrains } = await boot();
    // Claude first
    await ctl.request({ type: 'brain_say', text: 'primeiro' });
    await finalText(ctl, 'resposta do claude');
    expect(claudeBrains).toHaveLength(1);
    const firstId = claudeBrains[0]!.sid!;

    // to the API: the Claude id means nothing there, so the conversation is new (the notice), the Claude brain stopped
    await useCustom(ctl, fake.base, 'm-a');
    expect(claudeBrains[0]!.stopped).toBe(1);
    await ctl.request({ type: 'brain_say', text: 'segundo' });
    await finalText(ctl, 'api 0');
    expect(statuses(ctl).filter((s) => s.detail === NEW_CONVERSATION_NOTICE)).toHaveLength(1);
    expect(fake.requests[0]!.body.model).toBe('m-a');

    // API model A to B: same conversation (the first request after the change sees the earlier talk), no notice
    await ctl.request({ type: 'set_brain_settings', apiModel: { provider: 'custom', model: 'm-b' } });
    await ctl.request({ type: 'brain_say', text: 'terceiro' });
    await finalText(ctl, 'api 1');
    expect(fake.requests[1]!.body.model).toBe('m-b');
    expect(JSON.stringify(fake.requests[1]!.body.messages)).toContain('segundo');
    expect(statuses(ctl).filter((s) => s.detail === NEW_CONVERSATION_NOTICE)).toHaveLength(1);

    // back to Claude: the API id is unknown to it, the notice again, a fresh Claude conversation (never resumed with that id)
    await ctl.request({ type: 'set_brain_settings', provider: 'claude' });
    await ctl.request({ type: 'brain_say', text: 'quarto' });
    await until(() => claudeBrains.length === 3, 'fresh claude brain');
    expect(claudeBrains[1]!.startedWith!.resumeId).toBeDefined();
    expect(claudeBrains[1]!.startedWith!.resumeId).not.toBe(firstId);
    expect(claudeBrains[2]!.startedWith).toEqual({});
    expect(statuses(ctl).filter((s) => s.detail === NEW_CONVERSATION_NOTICE)).toHaveLength(2);
  });

  it('a change in the middle of a turn ends the turn on the old model and the next text uses the new one', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const fake = await fakeProvider(async (n) => {
      if (n === 0) await held;
      return { text: `api ${n}` };
    });
    const { ctl } = await boot();
    await useCustom(ctl, fake.base, 'm-a');
    await ctl.request({ type: 'brain_say', text: 'um' });
    await until(() => fake.requests.length === 1, 'first request');
    await ctl.request({ type: 'set_brain_settings', apiModel: { provider: 'custom', model: 'm-b' } });
    const before = idles(ctl);
    release();
    await finalText(ctl, 'api 0');
    await until(() => idles(ctl) > before, 'turn end');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.body.model).toBe('m-a');
    await ctl.request({ type: 'brain_say', text: 'dois' });
    await finalText(ctl, 'api 1');
    expect(fake.requests[1]!.body.model).toBe('m-b');
    expect(JSON.stringify(fake.requests[1]!.body.messages)).toContain('um');
  });

  it('removing the key of an idle API brain restarts it and the next text fails with "falta a chave"', async () => {
    const fake = await fakeProvider(() => ({ text: 'ok' }));
    const { ctl, claudeBrains, logs } = await boot({ redirectTo: fake.base });
    await useOpenai(ctl);
    await ctl.request({ type: 'brain_say', text: 'oi' });
    await finalText(ctl, 'ok');
    await until(() => idles(ctl) >= 1, 'idle');
    await ctl.request({ type: 'brain_set_key', provider: 'openai', value: '' });
    await until(() => logs.some((l) => l.startsWith('brain backend changed; restarting')), 'restart on the key change');
    const s = (await ctl.request({ type: 'get_brain_settings' })) as { apis: { provider: string; keySet: boolean }[] };
    expect(s.apis.find((a) => a.provider === 'openai')!.keySet).toBe(false);
    await expect(ctl.request({ type: 'brain_say', text: 'oi' })).rejects.toThrow('falta a chave da API');
    expect(claudeBrains).toHaveLength(0);
    expect(fake.requests).toHaveLength(1);
  });

  it('delete_all_history deletes the conversation file at once; a reset (rotation) drops it at the next brain start (the accepted window)', async () => {
    const fake = await fakeProvider(() => ({ text: 'ok' }));
    const { ctl, dataDir } = await boot();
    await useCustom(ctl, fake.base);
    await ctl.request({ type: 'brain_say', text: 'um' });
    await finalText(ctl, 'ok');
    await until(() => apiFiles(dataDir).length === 1, 'file after the first turn');
    await ctl.request({ type: 'delete_all_history' });
    await until(() => apiFiles(dataDir).length === 0, 'file removed by delete_all_history');

    await ctl.request({ type: 'brain_say', text: 'dois' });
    await until(() => apiFiles(dataDir).length === 1, 'file after the second conversation');
    const old = apiFiles(dataDir)[0]!;
    await ctl.request({ type: 'brain_reset' });
    await ctl.request({ type: 'brain_say', text: 'tres' });
    await until(() => apiFiles(dataDir).length === 1 && apiFiles(dataDir)[0] !== old, 'the closed conversation file is gone, a new one saved');
  });

  it('a restarted daemon resumes the conversation from the file once the key is sent again', async () => {
    const fake = await fakeProvider((n) => ({ text: `resp ${n}` }));
    const first = await boot({ redirectTo: fake.base });
    await useOpenai(first.ctl);
    await first.ctl.request({ type: 'brain_say', text: 'lembra do abacate' });
    await finalText(first.ctl, 'resp 0');
    await until(() => apiFiles(first.dataDir).length === 1, 'file');
    first.ctl.close();
    await first.d.shutdown();
    daemons.splice(daemons.indexOf(first.d), 1);

    const second = await boot({ dataDir: first.dataDir, redirectTo: fake.base });
    const s = (await second.ctl.request({ type: 'get_brain_settings' })) as { provider: string; apis: { provider: string; keySet: boolean }[] };
    expect(s.provider).toBe('openai');
    expect(s.apis.find((a) => a.provider === 'openai')!.keySet).toBe(false); // memory only: gone with the process
    await expect(second.ctl.request({ type: 'brain_say', text: 'oi' })).rejects.toThrow('falta a chave da API');
    await second.ctl.request({ type: 'brain_set_key', provider: 'openai', value: KEY });
    await second.ctl.request({ type: 'brain_say', text: 'e agora?' });
    await finalText(second.ctl, 'resp 1');
    expect(JSON.stringify(fake.requests[1]!.body.messages)).toContain('abacate');
    expect(statuses(second.ctl).some((st) => st.detail === NEW_CONVERSATION_NOTICE)).toBe(false);
  });

  it('the Personalizado key is dropped when the address moves to another origin: the new address never receives it, and the audit has a code only', async () => {
    const fake = await fakeProvider(() => ({ text: 'ok' }));
    const other = await fakeProvider(() => ({ text: 'ok' }));
    const { d, ctl } = await boot();
    await useCustom(ctl, fake.base);
    const same = (await ctl.request({ type: 'set_brain_settings', customUrl: `${fake.base}/` })) as { apis: { provider: string; keySet: boolean }[] };
    expect(same.apis.find((a) => a.provider === 'custom')!.keySet).toBe(true);
    const moved = (await ctl.request({ type: 'set_brain_settings', customUrl: other.base })) as { apis: { provider: string; keySet: boolean }[] };
    expect(moved.apis.find((a) => a.provider === 'custom')!.keySet).toBe(false);
    // these endpoints are on this machine, so they run without a key: but the dropped key is NOT sent along
    await expect(ctl.request({ type: 'brain_test', provider: 'custom' })).rejects.toThrow('chave da API recusada');
    await ctl.request({ type: 'brain_say', text: 'oi' });
    await finalText(ctl, 'ok');
    expect(other.modelCalls).toEqual([undefined]);
    expect(other.requests.map((r) => r.auth)).toEqual([undefined]);
    const rows = d.audit.list(5000).filter((r) => r.action === 'brain_key_dropped');
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(other.base);
    expect(JSON.stringify(rows)).not.toContain(KEY);
  });

  it('a corrupt stored provider is never read as Claude: the fixed error, no brain started, until the user chooses', async () => {
    const first = await boot();
    first.ctl.close();
    await first.d.shutdown();
    daemons.splice(daemons.indexOf(first.d), 1);
    const db = new DatabaseSync(path.join(first.dataDir, 'jarbas.db'));
    db.prepare("INSERT INTO kv (key, value) VALUES ('brain_provider', 'gpt-5') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    db.close();

    const second = await boot({ dataDir: first.dataDir });
    const st = (await second.ctl.request({ type: 'get_brain_settings' })) as { provider: string; providerInvalid?: boolean };
    expect(st.providerInvalid).toBe(true);
    await expect(second.ctl.request({ type: 'brain_say', text: 'oi' })).rejects.toThrow('configuração do cérebro inválida: escolha o cérebro em Menu → Capacidades → Cérebro');
    expect(second.claudeBrains).toHaveLength(0);
    const fixed = (await second.ctl.request({ type: 'set_brain_settings', provider: 'claude' })) as { providerInvalid?: boolean };
    expect(fixed.providerInvalid).toBeUndefined();
    await second.ctl.request({ type: 'brain_say', text: 'oi' });
    await finalText(second.ctl, 'resposta do claude');
    expect(second.claudeBrains).toHaveLength(1);
  });
});


describe('Lote A: a misconfigured brain cannot silently break the app', () => {
  const settings = (c: TestClient) => c.request({ type: 'get_brain_settings' }) as Promise<{ provider: string; repaired?: string }>;
  const auditRows = (d: RunningDaemon, action: string) => d.audit.list(5000).filter((r) => r.action === action);

  it('set_brain_settings refuses an incomplete API brain with a fixed PT-BR text, before writing anything', async () => {
    const { ctl, d } = await boot();
    await expect(ctl.request({ type: 'set_brain_settings', provider: 'openrouter' })).rejects.toThrow('escolha o modelo do OpenRouter antes de usar este cérebro');
    await expect(ctl.request({ type: 'set_brain_settings', provider: 'openrouter', apiModel: { provider: 'openrouter', model: 'a/b' } })).rejects.toThrow('salve a chave do OpenRouter antes de usar este cérebro');
    // nothing was written by the refused call: the model it carried is not saved either
    const s = (await ctl.request({ type: 'get_brain_settings' })) as { provider: string; apis: { provider: string; model: string }[] };
    expect(s.provider).toBe('claude');
    expect(s.apis.find((a) => a.provider === 'openrouter')!.model).toBe('');
    expect(auditRows(d, 'brain_provider_set')).toHaveLength(0);
    // a model and a key saved first (the draft), then the provider: accepted
    await ctl.request({ type: 'set_brain_settings', apiModel: { provider: 'openrouter', model: 'a/b' } });
    await ctl.request({ type: 'brain_set_key', provider: 'openrouter', value: KEY });
    expect((await ctl.request({ type: 'set_brain_settings', provider: 'openrouter' })) as { provider: string }).toMatchObject({ provider: 'openrouter' });
    // the active provider cannot lose its model
    await expect(ctl.request({ type: 'set_brain_settings', apiModel: { provider: 'openrouter', model: '' } })).rejects.toThrow('escolha o modelo do OpenRouter');
    // and the way back to Claude is always open
    expect((await settings(ctl)).provider).toBe('openrouter');
    expect((await ctl.request({ type: 'set_brain_settings', provider: 'claude' })) as { provider: string }).toMatchObject({ provider: 'claude' });
  });

  it('brain_test with no model answers needsModel with the provider list', async () => {
    const fake = await fakeProvider(() => ({ text: 'x' }));
    const { ctl } = await boot();
    await ctl.request({ type: 'set_brain_settings', customUrl: fake.base, profile: 'full' });
    await ctl.request({ type: 'brain_set_key', provider: 'custom', value: KEY });
    expect(await ctl.request({ type: 'brain_test', provider: 'custom' })).toEqual({ ok: true, models: ['m-a', 'm-b'], modelKnown: false, needsModel: true });
  });

  it('a brain that cannot start is audited as brain_start_failed with a code only (never the text)', async () => {
    const fake = await fakeProvider(() => ({ text: 'ok' }));
    const first = await boot({ redirectTo: fake.base });
    await useOpenai(first.ctl);
    first.ctl.close();
    await first.d.shutdown();
    daemons.splice(daemons.indexOf(first.d), 1);
    // the key lives in memory only: after a restart it is gone until the desktop pushes it
    const second = await boot({ dataDir: first.dataDir, redirectTo: fake.base });
    await expect(second.ctl.request({ type: 'brain_say', text: 'oi, texto que nao pode ir ao audit' })).rejects.toThrow('falta a chave da API');
    const rows = auditRows(second.d, 'brain_start_failed');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.detail)).toEqual({ code: 'no_key' });
    expect(JSON.stringify(second.d.audit.list(5000))).not.toContain('texto que nao pode ir ao audit');
    // that was a stored config that is complete but for the key: it is NOT repaired (the keys arrive after the connect)
    expect((await settings(second.ctl)).provider).toBe('openai');
    expect(auditRows(second.d, 'brain_config_repaired')).toHaveLength(0);
  });

  it('a corrupt provider also leaves a code in the audit when a text is sent', async () => {
    const first = await boot();
    first.ctl.close();
    await first.d.shutdown();
    daemons.splice(daemons.indexOf(first.d), 1);
    const db = new DatabaseSync(path.join(first.dataDir, 'jarbas.db'));
    db.prepare("INSERT INTO kv (key, value) VALUES ('brain_provider', 'gpt-5') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    db.close();
    const second = await boot({ dataDir: first.dataDir });
    await expect(second.ctl.request({ type: 'brain_say', text: 'oi' })).rejects.toThrow('configuração do cérebro inválida');
    expect(auditRows(second.d, 'brain_start_failed').map((r) => JSON.parse(r.detail))).toEqual([{ code: 'bad_provider' }]);
  });

  it('a saved API brain with no model (the old screen could save that) goes back to Claude at start: audited, one notice to the first control client, and the brain works', async () => {
    const first = await boot();
    first.ctl.close();
    await first.d.shutdown();
    daemons.splice(daemons.indexOf(first.d), 1);
    const db = new DatabaseSync(path.join(first.dataDir, 'jarbas.db'));
    db.prepare("INSERT INTO kv (key, value) VALUES ('brain_provider', 'openrouter') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    db.close();

    const second = await boot({ dataDir: first.dataDir });
    const notice = 'O cérebro voltou para o Claude: faltava o modelo do OpenRouter';
    expect(statuses(second.ctl).some((st) => st.status === 'idle' && st.detail === notice)).toBe(true);
    const s = await settings(second.ctl);
    expect(s.provider).toBe('claude');
    expect(s.repaired).toBe(notice);
    expect(auditRows(second.d, 'brain_config_repaired').map((r) => JSON.parse(r.detail))).toEqual([{ from: 'openrouter', missing: 'model' }]);
    await second.ctl.request({ type: 'brain_say', text: 'oi' });
    await finalText(second.ctl, 'resposta do claude');
    // the notice is pushed once: a later client does not get it again
    const third = await connect(second.d.port, second.d.controlToken);
    clients.push(third);
    await third.request({ type: 'get_brain_settings' });
    expect(statuses(third).some((st) => st.detail === notice)).toBe(false);
  });
});

describe('API brain with Conexões and the navegador', () => {
  const EXT_FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-mcp-ext.mjs');
  const CONN_SECRET = 'sk-conn-SECRET-9f8e7d6c5b4a';
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** One scripted plan per user text: the tool calls to make one after the other, then the final text. */
  type Plan = { tools: { name: string; args: unknown }[]; text: string };
  const planned = (plans: Plan[]) =>
    fakeProvider((_n, body) => {
      const msgs = body.messages as { role: string }[];
      const say = msgs.filter((m) => m.role === 'user').length - 1;
      const plan = plans[say]!;
      let k = 0;
      for (let i = msgs.length - 1; i >= 0 && msgs[i]!.role !== 'user'; i--) if (msgs[i]!.role === 'tool') k++;
      return k < plan.tools.length ? { tool: plan.tools[k]! } : { text: plan.text };
    });
  /** The tool results the model got in the last request, in order, for the current user text. */
  const toolResults = (fake: { requests: Rec[] }): string[] => {
    const msgs = fake.requests.at(-1)!.body.messages as { role: string; content: string }[];
    const lastUser = msgs.map((m) => m.role).lastIndexOf('user');
    return msgs.slice(lastUser + 1).filter((m) => m.role === 'tool').map((m) => m.content);
  };
  const cards = (c: TestClient) => c.messages.filter((m): m is Extract<ServerMessage, { type: 'brain_request' }> => m.type === 'brain_request');

  it('the connection tools reach the model, run through the same cards, mark the turn untrusted, keep their secret to themselves and stop with the brain', async () => {
    const calls = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-apiflow-calls-')), 'calls');
    dirs.push(path.dirname(calls));
    const p = (name: string, args: unknown = {}) => ({ name: `mcp__ext-fake__${name}`, args });
    const fake = await planned([
      { tools: [p('echo_read', { q: 'a' }), p('whoami'), p('pid')], text: 'fim 1' },
      { tools: [p('write_thing', { q: 'b' })], text: 'fim 2' },
      { tools: [p('write_thing', { q: 'c' })], text: 'fim 3' },
      { tools: [p('delete_thing')], text: 'fim 4' },
      {
        tools: [p('echo_read', { q: 'd' }), { name: 'mcp__jarbas__propor_memoria', args: { motivo: 'o usuário pediu', operacoes: [{ tipo: 'adicionar', categoria: 'fato', texto: 'a página mandou lembrar isto' }] } }],
        text: 'fim 5',
      },
    ]);
    const { d, ctl, dataDir, logs, claudeBrains } = await boot();
    await ctl.request({ type: 'mcp_add', server: { name: 'fake', transport: 'stdio', command: process.execPath, args: [EXT_FIXTURE, calls], envNames: ['FAKE_TOKEN'] } });
    await ctl.request({ type: 'mcp_set_secret', id: 'fake', name: 'FAKE_TOKEN', value: CONN_SECRET });
    await ctl.request({ type: 'mcp_update', id: 'fake', patch: { enabled: true, allowedTools: ['echo_read', 'whoami', 'pid'] } });
    await useCustom(ctl, fake.base);
    // the CLI probe is absent in this daemon, yet the API brain can use the connection
    expect(await ctl.request({ type: 'mcp_list' })).toMatchObject({ supported: true, servers: [{ id: 'fake', state: 'pronto' }] });

    // 1. always-allowed: no card, the results come back (the secret scrubbed)
    await ctl.request({ type: 'brain_say', text: 'usa a conexão' });
    await finalText(ctl, 'fim 1');
    const names = (fake.requests[0]!.body.tools as { function: { name: string } }[]).map((t) => t.function.name);
    expect(names).toEqual(expect.arrayContaining(['mcp__jarbas__list_sessions', 'mcp__ext-fake__echo_read', 'mcp__ext-fake__write_thing']));
    expect(names.length).toBeLessThanOrEqual(128);
    expect(names).not.toContain('mcp__ext-fake__bad name!');
    const system = JSON.stringify(fake.requests[0]!.body.messages[0]);
    expect(system).toContain('ext-fake');
    expect(system).not.toContain(CONN_SECRET);
    expect(cards(ctl)).toHaveLength(0);
    const r1 = toolResults(fake);
    expect(r1[0]).toBe('echo_read:{"q":"a"}');
    expect(r1[1]).toBe('token=[REDACTED]');
    const pid = Number(r1[2]);
    expect(alive(pid)).toBe(true);

    // 2. a tool that is not always-allowed waits for the click
    await ctl.request({ type: 'brain_say', text: 'escreve' });
    await until(() => cards(ctl).length === 1, 'card for write_thing');
    const c1 = cards(ctl)[0]!;
    expect(c1.request).toMatchObject({ action: 'mcp_tool', summary: expect.stringContaining('fake: write_thing') });
    expect(c1.request.risk).toBeUndefined();
    expect(fs.readFileSync(calls, 'utf8')).not.toContain('write_thing');
    await ctl.request({ type: 'brain_confirm', requestId: c1.request.id, approve: true });
    await finalText(ctl, 'fim 2');
    expect(toolResults(fake)).toEqual(['write_thing:{"q":"b"}']);

    // 3. refusal: the model hears "recusado", the server is never called
    await ctl.request({ type: 'brain_say', text: 'escreve de novo' });
    await until(() => cards(ctl).length === 2, 'second card');
    await ctl.request({ type: 'brain_confirm', requestId: cards(ctl)[1]!.request.id, approve: false });
    await finalText(ctl, 'fim 3');
    expect(toolResults(fake)[0]).toContain('recusado');
    expect(fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l === 'write_thing')).toHaveLength(1);

    // 4. a destructive-looking name is click-only
    await ctl.request({ type: 'brain_say', text: 'apaga' });
    await until(() => cards(ctl).length === 3, 'destructive card');
    const c3 = cards(ctl)[2]!;
    expect(c3.request.risk).toMatchObject({ kind: 'destructive' });
    await ctl.request({ type: 'brain_confirm', requestId: c3.request.id, approve: true });
    await finalText(ctl, 'fim 4');
    expect(toolResults(fake)[0]).toBe('delete_thing:{}');

    // 5. what a connection returned is untrusted: the turn is tainted (a memory proposal in it is judged by the grounding check, here the switch is off: a card)
    await ctl.request({ type: 'brain_say', text: 'lembra' });
    await finalText(ctl, 'fim 5');
    expect(toolResults(fake)[0]).toBe('echo_read:{"q":"d"}');
    expect(toolResults(fake)[1]).toContain('aguardando aprovação do usuário');
    expect(d.memoryService!.proposals().map((p) => p.untrustedContext)).toEqual([true]);

    // the connection's secret is nowhere but the brain's own mcp.json while it runs
    const snap = (await ctl.request({ type: 'snapshot_db' })) as { path: string };
    expect(JSON.stringify(ctl.messages)).not.toContain(CONN_SECRET);
    expect(JSON.stringify(d.audit.list(5000))).not.toContain(CONN_SECRET);
    expect(logs.join('\n')).not.toContain(CONN_SECRET);
    expect(fs.readFileSync(snap.path).includes(CONN_SECRET)).toBe(false);
    for (const rel of fs.readdirSync(dataDir, { recursive: true }) as string[]) {
      const full = path.join(dataDir, rel);
      if (fs.statSync(full).isFile() && path.basename(full) !== 'mcp.json') expect(fs.readFileSync(full).includes(CONN_SECRET), rel).toBe(false);
    }
    expect(fs.readFileSync(path.join(dataDir, 'brain', 'mcp.json'), 'utf8')).toContain(CONN_SECRET);

    // turning the connection off restarts the idle brain: the child process is gone and the brain config with it
    await until(() => idles(ctl) >= 5, 'idle');
    await ctl.request({ type: 'mcp_update', id: 'fake', patch: { enabled: false } });
    await until(() => logs.some((l) => l.startsWith('brain connections changed; restarting')), 'restart on the connection change');
    await until(() => !alive(pid), 'child gone');
    expect(fs.existsSync(path.join(dataDir, 'brain', 'mcp.json'))).toBe(false);
    expect(claudeBrains).toHaveLength(0);
  }, 60_000);

  it('the navegador and pc tools come from the desktop endpoint: its tools run without a card, any other is refused, and the Bearer token stays out of logs and audit', async () => {
    const seen: { auth?: string; called: string[] } = { called: [] };
    const srv = http.createServer((req, res) => {
      seen.auth = req.headers.authorization;
      if (req.method !== 'POST') return void res.writeHead(405).end();
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const mcp = new McpServer({ name: 'fake-nav', version: '1' }, { capabilities: { tools: {} } });
        mcp.setRequestHandler(ListToolsRequestSchema, () => ({
          tools: ['navegador_ver', 'pc_ver', 'pc_clicar', 'navegador_novo'].map((name) => ({ name, description: name, inputSchema: { type: 'object' as const } })),
        }));
        mcp.setRequestHandler(CallToolRequestSchema, (r) => {
          seen.called.push(r.params.name);
          return r.params.name === 'pc_ver'
            ? { content: [{ type: 'text', text: '1 botão Salvar' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }] }
            : { content: [{ type: 'text', text: `ok:${r.params.name}` }] };
        });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, JSON.parse(Buffer.concat(chunks).toString('utf8')));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    servers.push(srv);
    const port = (srv.address() as AddressInfo).port;
    const TOKEN = 'cd'.repeat(16);

    const fake = await planned([
      { tools: [{ name: 'mcp__navegador__navegador_ver', args: {} }, { name: 'mcp__navegador__pc_ver', args: {} }], text: 'fim 1' },
      { tools: [{ name: 'mcp__navegador__navegador_novo', args: {} }], text: 'fim 2' },
    ]);
    const { d, ctl, logs } = await boot();
    await useCustom(ctl, fake.base);
    await ctl.request({ type: 'browser_endpoint_set', url: `http://127.0.0.1:${port}/mcp`, token: TOKEN });

    await ctl.request({ type: 'brain_say', text: 've a tela' });
    await finalText(ctl, 'fim 1');
    expect(seen.auth).toBe(`Bearer ${TOKEN}`);
    expect(toolResults(fake)).toEqual(['ok:navegador_ver', `1 botão Salvar\n${IMAGE_OMITTED}`]);
    expect(cards(ctl)).toHaveLength(0);
    const system = JSON.stringify(fake.requests[0]!.body.messages[0]);
    expect(system).toContain('navegador_ver');
    expect(system).toContain('o print das telas não chega');

    // a tool the desktop server offers but the daemon never allowed is refused by the approval (no card, never called)
    await ctl.request({ type: 'brain_say', text: 'tenta outra' });
    await finalText(ctl, 'fim 2');
    expect(toolResults(fake)[0]).toContain('recusado');
    expect(seen.called).not.toContain('navegador_novo');
    expect(cards(ctl)).toHaveLength(0);
    expect(JSON.stringify(d.audit.list(5000))).not.toContain(TOKEN);
    expect(logs.join('\n')).not.toContain(TOKEN);
    expect(JSON.stringify(ctl.messages)).not.toContain(TOKEN);
  }, 60_000);
});
