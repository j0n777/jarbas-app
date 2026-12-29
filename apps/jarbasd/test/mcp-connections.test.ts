import { NOT_SUPPORTED_REASON } from '../src/mcp-external';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { BrainRequest } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { connect, type TestClient } from './helpers/client';
import { FakeBrain } from './helpers/fake-brain';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const NODE = process.execPath;
const SECRET = 'sk-live-very-secret-9';

async function boot(promptTool: boolean) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-conn-'));
  dirs.push(dataDir);
  const brains: FakeBrain[] = [];
  const d = await startDaemon({
    dataDir,
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    brain: {
      promptTool,
      createProvider: (cfg) => {
        const b = new FakeBrain(cfg);
        brains.push(b);
        return b;
      },
    },
  });
  daemons.push(d);
  const ctl = await connect(d.port, d.controlToken);
  clients.push(ctl);
  return { d, ctl, brains, dataDir };
}

function mcpCall(port: number, token: string, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; json: any }> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': String(Buffer.byteLength(body)), authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          let json: unknown;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const server = { name: 'spotify', transport: 'stdio' as const, command: NODE, args: ['x.js'], envNames: ['API_TOKEN'] };

async function setupConnection(ctl: TestClient) {
  await ctl.request({ type: 'mcp_add', server });
  await ctl.request({ type: 'mcp_set_secret', id: 'spotify', name: 'API_TOKEN', value: SECRET });
  return ctl.request({ type: 'mcp_update', id: 'spotify', patch: { enabled: true, allowedTools: ['list_items'] } });
}

describe('Conexões through the daemon', () => {
  it('loads the server into the brain config only for the brain, with the secret only in that file, and removes it all when the brain stops', async () => {
    const { ctl, brains, dataDir, d } = await boot(true);
    const state = (await setupConnection(ctl)) as { supported: boolean; servers: { state: string; secrets: object }[] };
    expect(state.supported).toBe(true);
    expect(state.servers[0]).toMatchObject({ state: 'pronto', secrets: { API_TOKEN: 'definido' } });
    expect(JSON.stringify(state)).not.toContain(SECRET);

    await ctl.request({ type: 'brain_say', text: 'oi' });
    const b = brains[0]!;
    expect(b.cfg).toMatchObject({
      external: { keys: ['ext-spotify'], allowedTools: ['mcp__ext-spotify__list_items'], permissionPromptTool: 'mcp__jarbas__aprovar_ferramenta' },
    });
    expect(b.cfg.systemPrompt).toContain('ext-spotify');
    expect(b.cfg.systemPrompt).not.toContain(SECRET);
    const cfg = JSON.parse(b.mcpAtStart!) as { mcpServers: Record<string, any> };
    expect(Object.keys(cfg.mcpServers).sort()).toEqual(['ext-spotify', 'jarbas']);
    expect(cfg.mcpServers['ext-spotify']).toEqual({ type: 'stdio', command: NODE, args: ['x.js'], env: { API_TOKEN: SECRET } });
    expect(JSON.stringify(cfg.mcpServers.jarbas)).not.toContain(SECRET);
    // the secret is in no other file the daemon writes (registry, audit, logs of the push)
    expect(fs.readFileSync(path.join(dataDir, 'mcp-servers.json'), 'utf8')).not.toContain(SECRET);
    expect(JSON.stringify(d.audit.list())).not.toContain(SECRET);

    await ctl.request({ type: 'brain_stop' });
    expect(fs.existsSync(path.join(dataDir, 'brain', 'mcp.json'))).toBe(false);
  });

  it('restarts an idle brain when the registry changes (and not when a secret is re-sent unchanged)', async () => {
    const { ctl, brains } = await boot(true);
    await setupConnection(ctl);
    await ctl.request({ type: 'brain_say', text: 'oi' });
    const first = brains[0]!;
    first.emit({ type: 'status', status: 'idle' });
    await ctl.request({ type: 'mcp_set_secret', id: 'spotify', name: 'API_TOKEN', value: SECRET }); // same value: nothing changes
    expect(first.stopped).toBe(0);
    await ctl.request({ type: 'mcp_update', id: 'spotify', patch: { allowedTools: ['list_items', 'get_track'] } });
    expect(first.stopped).toBe(1);
    await ctl.request({ type: 'brain_say', text: 'de novo' });
    expect(brains).toHaveLength(2);
    expect(brains[1]?.cfg.external?.allowedTools).toEqual(['mcp__ext-spotify__list_items', 'mcp__ext-spotify__get_track']);
    brains[1]!.emit({ type: 'status', status: 'idle' });
    await ctl.request({ type: 'mcp_update', id: 'spotify', patch: { enabled: false } });
    await ctl.request({ type: 'brain_say', text: 'sem conexões' });
    expect(brains[2]?.cfg.external).toBeUndefined();
    expect(Object.keys(JSON.parse(brains[2]!.mcpAtStart!).mcpServers)).toEqual(['jarbas']);
  });

  it('navegador: the desktop endpoint reaches the brain config with the Bearer, its tools skip the card, the token stays out of audit/state, and a bad endpoint is refused', async () => {
    const { ctl, brains, d } = await boot(true);
    const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    await expect(ctl.request({ type: 'browser_endpoint_set', url: 'http://10.0.0.5:4000/mcp', token: TOKEN })).rejects.toThrow();
    await expect(ctl.request({ type: 'browser_endpoint_set', url: 'http://127.0.0.1:4000/mcp', token: 'curto' })).rejects.toThrow();
    expect(await ctl.request({ type: 'browser_endpoint_set', url: 'http://127.0.0.1:4000/mcp', token: TOKEN })).toEqual({ ok: true });
    await ctl.request({ type: 'brain_say', text: 'oi' });
    const b = brains[0]!;
    expect(b.cfg.external?.keys).toEqual(['navegador']);
    expect(b.cfg.external?.allowedTools).toContain('mcp__navegador__navegador_ver');
    expect(b.cfg.external?.allowedTools).toHaveLength(18);
    expect(b.cfg.external?.allowedTools).toContain('mcp__navegador__camera_olhar');
    expect(b.cfg.external?.allowedTools).toContain('mcp__navegador__pc_clicar');
    expect(b.cfg.systemPrompt).toContain('pc_ver');
    expect(b.cfg.systemPrompt).toContain('navegador_abrir');
    expect(b.cfg.systemPrompt).not.toContain(TOKEN);
    const cfg = JSON.parse(b.mcpAtStart!) as { mcpServers: Record<string, any> };
    expect(cfg.mcpServers.navegador).toEqual({ type: 'http', url: 'http://127.0.0.1:4000/mcp', headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(JSON.stringify(d.audit.list())).not.toContain(TOKEN);
    expect(JSON.stringify(await ctl.request({ type: 'mcp_list' }))).not.toContain(TOKEN);
    // a new endpoint (the desktop restarted) restarts the idle brain; the same one again does not
    b.emit({ type: 'status', status: 'idle' });
    await ctl.request({ type: 'browser_endpoint_set', url: 'http://127.0.0.1:4000/mcp', token: TOKEN });
    expect(b.stopped).toBe(0);
    await ctl.request({ type: 'browser_endpoint_set', url: 'http://127.0.0.1:4001/mcp', token: TOKEN });
    expect(b.stopped).toBe(1);
    await ctl.request({ type: 'brain_stop' });
  });

  it('without --permission-prompt-tool nothing is loaded and the state says why', async () => {
    const { ctl, brains } = await boot(false);
    const state = (await setupConnection(ctl)) as { supported: boolean; reason?: string; servers: { state: string }[] };
    expect(state.supported).toBe(false);
    expect(state.reason).toBe(NOT_SUPPORTED_REASON);
    expect(state.servers[0]?.state).toBe('indisponivel');
    await ctl.request({ type: 'brain_say', text: 'oi' });
    expect(brains[0]?.cfg.external).toBeUndefined();
    expect(Object.keys(JSON.parse(brains[0]!.mcpAtStart!).mcpServers)).toEqual(['jarbas']);
  });

  it('the card tool is served on /mcp, shows a card and answers with the allow/deny JSON the CLI expects', async () => {
    const { ctl, brains, d } = await boot(true);
    await setupConnection(ctl);
    await ctl.request({ type: 'brain_say', text: 'oi' });
    const token = (JSON.parse(brains[0]!.mcpAtStart!).mcpServers.jarbas.headers.Authorization as string).slice('Bearer '.length);

    const list = await mcpCall(d.port, token, 'tools/list');
    const names = (list.json.result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toContain('aprovar_ferramenta');

    const call = mcpCall(d.port, token, 'tools/call', { name: 'aprovar_ferramenta', arguments: { tool_name: 'mcp__ext-spotify__play_track', input: { id: 1 } } });
    const req = (await ctl.waitFor((m) => m.type === 'brain_request')) as { request: BrainRequest };
    expect(req.request).toMatchObject({ action: 'mcp_tool', summary: 'Usar spotify: play_track\n{"id":1}' });
    await ctl.request({ type: 'brain_confirm', requestId: req.request.id, approve: true });
    const done = await call;
    expect(JSON.parse(done.json.result.content[0].text)).toEqual({ behavior: 'allow', updatedInput: { id: 1 } });

    const denied = await mcpCall(d.port, token, 'tools/call', { name: 'aprovar_ferramenta', arguments: { tool_name: 'Bash', input: { command: 'rm -rf /' } } });
    expect(JSON.parse(denied.json.result.content[0].text).behavior).toBe('deny');
    expect(d.audit.list().filter((a) => a.action === 'brain_mcp_tool').map((a) => JSON.parse(a.detail as string))).toEqual([
      { server: 'spotify', tool: 'play_track', outcome: 'approved' },
      { outcome: 'unknown_tool' },
    ]);
  });

  it('the card tool is not listed when connections are unsupported', async () => {
    const { ctl, brains, d } = await boot(false);
    await ctl.request({ type: 'brain_say', text: 'oi' });
    const token = (JSON.parse(brains[0]!.mcpAtStart!).mcpServers.jarbas.headers.Authorization as string).slice('Bearer '.length);
    const list = await mcpCall(d.port, token, 'tools/list');
    expect((list.json.result.tools as { name: string }[]).map((t) => t.name)).not.toContain('aprovar_ferramenta');
  });

  it('the read credential cannot touch the connections', async () => {
    const { d } = await boot(true);
    const reader = await connect(d.port, d.readToken);
    clients.push(reader);
    await expect(reader.request({ type: 'mcp_list' })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'mcp_set_secret', id: 'x', name: 'K', value: 'v' })).rejects.toThrow('forbidden');
  });
});
