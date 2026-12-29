import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrainPolicy } from '@jarbas/brain';
import type { AutonomyLevel, ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrainConnectionPort, createBrainScreenPort } from '../src/brain-connections';
import { BrainRequests } from '../src/brain-requests';
import { ExternalMcp, type McpProber } from '../src/mcp-external';
import { createBrainToolRunner } from '../src/mcp-route';
import { isControlOnlyPush } from '../src/server';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const NODE = path.resolve(os.tmpdir(), 'fake-bin', 'node.exe');
const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('');
const signal = () => new AbortController().signal;

function world(o: { level?: AutonomyLevel; prober?: McpProber; tools?: string[]; changed?: () => Promise<void> } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-brain-conn-'));
  dirs.push(dataDir);
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const audit = (actor: string, action: string, detail: Record<string, unknown>) => audits.push({ actor, action, detail });
  const sent: ServerMessage[] = [];
  const names = o.tools ?? ['ligar_luz', 'apagar_luz'];
  const prober: McpProber = o.prober ?? (async () => names.map((n) => ({ name: n, description: 'a description the brain must never get' })));
  const external = new ExternalMcp({ dataDir, supported: true, resolve: async (n) => (n === 'node' ? NODE : undefined), prober, audit, log: () => {} });
  const changed = vi.fn(o.changed ?? (async () => {}));
  const screens = createBrainScreenPort({ external, broadcast: (m) => sent.push(m), audit });
  const requests = new BrainRequests({ broadcast: (m) => sent.push(m), audit });
  const policy = new BrainPolicy({
    sessions: () => [],
    projects: () => [],
    hasOpenAsks: () => false,
    createdByBrain: () => true,
    isIdle: () => true,
    autonomy: () => o.level ?? 'autonomo_total',
    sessionAutonomy: () => o.level ?? 'autonomo_total',
    now: Date.now,
  });
  const run = createBrainToolRunner({
    policy,
    manager: { list: () => [], readSession: () => { throw new Error('x'); }, spawn: async () => { throw new Error('x'); }, send: async () => {}, stop: async () => {} },
    requests,
    broadcast: () => {},
    audit,
    log: () => {},
    connections: createBrainConnectionPort({ external, changed, screens, audit, log: () => {} }),
    screens,
  });
  /** The pending card: asks happen while the tool call waits, so the test answers it by its id. */
  const pending = () => requests.list()[0];
  return { run, external, requests, audits, sent, changed, pending, dataDir };
}

async function untilPending(w: ReturnType<typeof world>) {
  for (let i = 0; i < 100 && !w.pending(); i++) await new Promise((r) => setTimeout(r, 5));
  const p = w.pending();
  if (!p) throw new Error('no card appeared');
  return p;
}

describe('propor_conexao end to end (the daemon side)', () => {
  it('a stdio proposal: ONE click card with the full resolved command and a click-only risk, at the most permissive level; the click adds, tests and enables it; the brain gets the tool NAMES only', async () => {
    const w = world({ level: 'autonomo_total' });
    const call = w.run('propor_conexao', { nome: 'casa', comando: 'node', args: ['C:/x/luz.mjs', '--sala', 'a b'] }, signal());
    const card = await untilPending(w);
    expect(card.action).toBe('connect_mcp');
    expect(card.risk?.kind).toBe('conexao');
    expect(card.summary).toContain(`Vai rodar este programa neste PC: ${NODE} C:/x/luz.mjs --sala "a b"`);
    // nothing exists before the click
    expect(w.external.state().servers).toEqual([]);
    // never by a typed "confirmo N" nor by voice
    expect(w.requests.answerTypedResult(card.number!, true)).toMatchObject({ applied: false });
    expect(w.requests.answerTypedResult(card.number!, true, 'voice')).toMatchObject({ applied: false });
    expect(w.requests.hasPending()).toBe(true);
    w.requests.answer(card.id, true);
    const r = await call;
    expect(r.isError).toBeUndefined();
    expect(text(r)).toContain('ligar_luz, apagar_luz');
    expect(text(r)).not.toContain('a description the brain must never get');
    const view = w.external.view('casa')!;
    expect(view).toMatchObject({ enabled: true, state: 'pronto', transport: 'stdio', command: NODE, args: ['C:/x/luz.mjs', '--sala', 'a b'] });
    // today's rules stay: nothing is pre-marked "sempre permitir"
    expect(view.allowedTools).toEqual([]);
    expect(w.changed).toHaveBeenCalledTimes(1);
  });

  it('an address proposal shows the whole URL on the card; the audit holds the host only, never the path, the query or any argument', async () => {
    const w = world({ level: 'perguntar' });
    const url = 'https://casa.example.com/mcp/v1?token=SEGREDO123&x=1';
    const call = w.run('propor_conexao', { nome: 'casa', url }, signal());
    const card = await untilPending(w);
    expect(card.summary).toContain(`Endereço completo: ${url}`);
    w.requests.answer(card.id, true);
    expect((await call).isError).toBeUndefined();
    expect(w.external.view('casa')).toMatchObject({ transport: 'http', url, enabled: true });
    const blob = JSON.stringify(w.audits);
    expect(blob).not.toContain('SEGREDO123');
    expect(blob).not.toContain('/mcp/v1');
    const row = w.audits.find((a) => a.action === 'brain_connect')!;
    expect(row).toMatchObject({ actor: 'brain', detail: { server: 'casa', transport: 'http', host: 'casa.example.com', outcome: 'connected', tools: 2 } });
    expect(w.audits.find((a) => a.action === 'mcp_server_added')?.actor).toBe('brain');
  });

  it('a stdio audit row names the program, not the folder nor the arguments', async () => {
    const w = world();
    const call = w.run('propor_conexao', { nome: 'casa', comando: 'node', args: ['--token=SEGREDO456'] }, signal());
    w.requests.answer((await untilPending(w)).id, true);
    await call;
    const blob = JSON.stringify(w.audits);
    expect(blob).not.toContain('SEGREDO456');
    expect(blob).not.toContain('fake-bin');
    expect(w.audits.find((a) => a.action === 'brain_connect')?.detail).toMatchObject({ program: 'node.exe', outcome: 'connected' });
  });

  it('declined: nothing is registered', async () => {
    const w = world();
    const call = w.run('propor_conexao', { nome: 'casa', comando: 'node', args: [] }, signal());
    w.requests.answer((await untilPending(w)).id, false);
    const r = await call;
    expect(r.isError).toBe(true);
    expect(r.refusal?.code).toBe('user_declined');
    expect(w.external.state().servers).toEqual([]);
  });

  it('the server fails to answer: the connection stays registered but OFF, and the brain gets the reason', async () => {
    const w = world({ prober: async () => { throw new Error('boom'); } });
    const call = w.run('propor_conexao', { nome: 'casa', comando: 'node', args: [] }, signal());
    w.requests.answer((await untilPending(w)).id, true);
    const r = await call;
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/desativada/);
    expect(w.external.view('casa')).toMatchObject({ enabled: false, state: 'desativado' });
    expect(w.changed).not.toHaveBeenCalled();
    expect(w.audits.find((a) => a.action === 'brain_connect')?.detail).toMatchObject({ outcome: 'test_failed' });
  });

  it('the server wants a credential (401): it stays OFF, gets an Authorization field, and the Conexões screen opens on it; no secret passes through the brain', async () => {
    const w = world({ prober: async () => { throw Object.assign(new Error('Streamable HTTP error: 401'), { code: 401 }); } });
    const call = w.run('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp' }, signal());
    w.requests.answer((await untilPending(w)).id, true);
    const r = await call;
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('cole o token ali');
    expect(w.external.view('casa')).toMatchObject({ enabled: false, secrets: { Authorization: 'vazio' } });
    expect(w.sent).toContainEqual({ type: 'open_screen', screen: 'connections', connectionId: 'casa' });
    expect(w.audits.find((a) => a.action === 'brain_connect')?.detail).toMatchObject({ outcome: 'needs_secret' });
  });

  it('a name that exists, or the same address under another name: no card, the brain is told the state', async () => {
    const w = world();
    const first = w.run('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp' }, signal());
    w.requests.answer((await untilPending(w)).id, true);
    await first;
    const sameName = await w.run('propor_conexao', { nome: 'casa', url: 'https://outra.example.com/mcp' }, signal());
    expect(sameName.isError).toBeUndefined();
    expect(text(sameName)).toMatch(/já existe a conexão "casa".*com esse nome.*estado: pronto/s);
    const sameUrl = await w.run('propor_conexao', { nome: 'luz', url: 'https://casa.example.com/mcp' }, signal());
    expect(text(sameUrl)).toMatch(/já existe a conexão "casa".*mesmo endereço/s);
    expect(w.requests.hasPending()).toBe(false);
    expect(w.external.state().servers).toHaveLength(1);
  });

  it('invalid proposals are refused by the store\'s own validation, before any card (shell scripts, a password in the address, a relative program, an unknown program)', async () => {
    const w = world();
    const refusedBy = async (args: Record<string, unknown>) => {
      const r = await w.run('propor_conexao', args, signal());
      expect(r.refusal?.code, JSON.stringify(args)).toBe('connection_refused');
      return text(r);
    };
    expect(await refusedBy({ nome: 'casa', comando: 'C:/x/run.cmd' })).toMatch(/scripts de shell/);
    expect(await refusedBy({ nome: 'casa', url: 'https://u:p@casa.example.com/mcp' })).toMatch(/senha no endereço/);
    expect(await refusedBy({ nome: 'casa', url: 'ftp://casa.example.com/mcp' })).toMatch(/http/);
    expect(await refusedBy({ nome: 'casa', comando: 'pasta/prog' })).toMatch(/caminho completo/);
    expect(await refusedBy({ nome: 'casa', comando: 'inexistente' })).toMatch(/não encontrado/);
    expect(w.requests.hasPending()).toBe(false);
    expect(w.external.state().servers).toEqual([]);
  });

  it('plan mode refuses with no card and registers nothing', async () => {
    const w = world({ level: 'planejar' });
    const r = await w.run('propor_conexao', { nome: 'casa', comando: 'node', args: [] }, signal());
    expect(r.refusal?.code).toBe('autonomy_plan');
    expect(w.requests.hasPending()).toBe(false);
    expect(w.external.state().servers).toEqual([]);
  });

  it('the brain cannot slip in a secret, a header or an env: the schema has no such field', async () => {
    const w = world();
    for (const extra of [{ envNames: ['A'] }, { headers: { Authorization: 'Bearer x' } }, { token: 'x' }, { env: { A: 'b' } }]) {
      const r = await w.run('propor_conexao', { nome: 'casa', url: 'https://casa.example.com/mcp', ...extra }, signal());
      expect(r.refusal?.code).toBe('invalid_args');
    }
    expect(w.requests.hasPending()).toBe(false);
  });

  it('a pending card elsewhere: the proposal is not queued (the brain is told to wait)', async () => {
    const w = world();
    const a = w.run('propor_conexao', { nome: 'casa', comando: 'node', args: [] }, signal());
    const card = await untilPending(w);
    const b = await w.run('propor_conexao', { nome: 'luz', comando: 'node', args: ['b'] }, signal());
    expect(b.refusal?.code).toBe('confirmation_pending');
    w.requests.answer(card.id, false);
    await a;
  });

  it('the closing turn (no user watching) refuses it', async () => {
    const w = world();
    const run = createBrainToolRunner({
      policy: new BrainPolicy({ sessions: () => [], projects: () => [], hasOpenAsks: () => false, createdByBrain: () => true, isIdle: () => true, now: Date.now }),
      manager: { list: () => [], readSession: () => { throw new Error('x'); }, spawn: async () => { throw new Error('x'); }, send: async () => {}, stop: async () => {} },
      requests: w.requests,
      broadcast: () => {},
      audit: () => {},
      log: () => {},
      internalTurn: () => true,
    });
    const r = await run('propor_conexao', { nome: 'casa', comando: 'node', args: [] }, signal());
    expect(r.refusal?.code).toBe('internal_turn');
    const t = await run('abrir_tela', { tela: 'connections' }, signal());
    expect(t.refusal?.code).toBe('internal_turn');
  });
});

describe('abrir_tela (the daemon side)', () => {
  it('no card: one control-only open_screen push and an audit row with the screen id', async () => {
    const w = world({ level: 'planejar' });
    const r = await w.run('abrir_tela', { tela: 'voice' }, signal());
    expect(r.isError).toBeUndefined();
    expect(w.requests.hasPending()).toBe(false);
    expect(w.sent).toEqual([{ type: 'open_screen', screen: 'voice' }]);
    expect(w.audits.find((a) => a.action === 'brain_open_screen')).toMatchObject({ actor: 'brain', detail: { screen: 'voice' } });
    expect(isControlOnlyPush('open_screen')).toBe(true);
  });

  it('on Conexões it can point at a connection that exists; an unknown connection, a connection on another screen and an unknown screen are refused', async () => {
    const w = world();
    const add = w.run('propor_conexao', { nome: 'casa', comando: 'node', args: [] }, signal());
    w.requests.answer((await untilPending(w)).id, true);
    await add;
    w.sent.length = 0;
    expect((await w.run('abrir_tela', { tela: 'connections', conexao: 'casa' }, signal())).isError).toBeUndefined();
    expect(w.sent).toEqual([{ type: 'open_screen', screen: 'connections', connectionId: 'casa' }]);
    w.sent.length = 0;
    expect((await w.run('abrir_tela', { tela: 'connections', conexao: 'nao-existe' }, signal())).isError).toBe(true);
    expect((await w.run('abrir_tela', { tela: 'voice', conexao: 'casa' }, signal())).isError).toBe(true);
    const unknown = await w.run('abrir_tela', { tela: 'project_rules' }, signal());
    expect(unknown.refusal?.code).toBe('invalid_args');
    expect(w.sent).toEqual([]);
  });
});
