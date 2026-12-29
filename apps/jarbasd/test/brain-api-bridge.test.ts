import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { BRAIN_TOOLS } from '@jarbas/brain';
import { AuditLog, EventLog, ProjectsRepo, RulesRepo, SessionManager, SessionRepo, Store } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { ServerMessage } from '@jarbas/protocol';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { BRIDGE_TOOL_PREFIX, createMcpToolBridge } from '../src/brain-api-bridge';
import { HookRegistry } from '../src/hook-registry';
import { BrainCredential } from '../src/mcp-route';
import { type RunningServer, startServer } from '../src/server';
import { connect, type TestClient } from './helpers/client';

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-bridge-'));
  dirs.push(d);
  return d;
};
const TOKEN = 'brain-token-SECRET-abcdefghijklmnopqrstuvwxyz0123';

function writeConfig(dir: string, port: number, over: { url?: string; token?: string } = {}): string {
  const file = path.join(dir, 'mcp.json');
  const url = over.url ?? `http://127.0.0.1:${port}/mcp`;
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { jarbas: { type: 'http', url, headers: { Authorization: `Bearer ${over.token ?? TOKEN}` } } } }));
  return file;
}

interface FakeTool {
  name: string;
  description?: string;
}

/** A minimal stateless MCP endpoint (the same shape as the daemon's route) with paged tools and scripted results. */
async function fakeMcp(pages: FakeTool[][], onCall: (name: string, args: unknown, signal: AbortSignal) => Promise<{ content: unknown[]; isError?: boolean }>) {
  const seen: { auth: string | undefined; names: string[] } = { auth: undefined, names: [] };
  const srv = http.createServer((req, res) => {
    seen.auth = req.headers.authorization;
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const abort = new AbortController();
      res.on('close', () => abort.abort());
      const mcp = new Server({ name: 'fake', version: '1' }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, (r) => {
        const i = r.params?.cursor ? Number(r.params.cursor) : 0;
        return {
          tools: (pages[i] ?? []).map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: { type: 'object' as const } })),
          ...(i + 1 < pages.length ? { nextCursor: String(i + 1) } : {}),
        };
      });
      mcp.setRequestHandler(CallToolRequestSchema, async (r) => {
        seen.names.push(r.params.name);
        return onCall(r.params.name, r.params.arguments, abort.signal);
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, JSON.parse(Buffer.concat(chunks).toString('utf8')));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => srv.close(() => r())));
  return { port: (srv.address() as AddressInfo).port, seen };
}

const ok = async () => ({ content: [{ type: 'text', text: 'feito' }] });

describe('createMcpToolBridge against a stateless MCP endpoint', () => {
  it('lists every page, prefixes the names with mcp__jarbas__, hides the internal card tool and sends the Bearer token', async () => {
    const f = await fakeMcp([[{ name: 'list_sessions', description: 'lista' }, { name: 'aprovar_ferramenta' }], [{ name: 'stop_session' }]], ok);
    const bridge = createMcpToolBridge({ mcpConfigPath: writeConfig(tmp(), f.port), log: () => {} });
    const specs = await bridge.list();
    expect(specs.map((s) => s.name)).toEqual([`${BRIDGE_TOOL_PREFIX}list_sessions`, `${BRIDGE_TOOL_PREFIX}stop_session`]);
    expect(specs[0]!.description).toBe('lista');
    expect(f.seen.auth).toBe(`Bearer ${TOKEN}`);
  });

  it('calls the bare tool with its arguments and returns the text parts; non-text parts are omitted', async () => {
    let got: { name: string; args: unknown } | undefined;
    const f = await fakeMcp([[{ name: 'list_sessions' }]], async (name, args) => {
      got = { name, args };
      return { content: [{ type: 'text', text: 'a' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }, { type: 'text', text: 'b' }] };
    });
    const bridge = createMcpToolBridge({ mcpConfigPath: writeConfig(tmp(), f.port), log: () => {} });
    await bridge.list();
    const out = await bridge.call(`${BRIDGE_TOOL_PREFIX}list_sessions`, { x: 1 }, new AbortController().signal);
    expect(got).toEqual({ name: 'list_sessions', args: { x: 1 } });
    expect(out).toBe('a\n[conteúdo não textual omitido]\nb');
  });

  it('a refusal (isError) comes back as its text', async () => {
    const f = await fakeMcp([[{ name: 'stop_session' }]], async () => ({ content: [{ type: 'text', text: 'recusado: não pode' }], isError: true }));
    const bridge = createMcpToolBridge({ mcpConfigPath: writeConfig(tmp(), f.port), log: () => {} });
    await bridge.list();
    expect(await bridge.call(`${BRIDGE_TOOL_PREFIX}stop_session`, {}, new AbortController().signal)).toBe('recusado: não pode');
  });

  it('refuses names that were not listed, the card tool, and unprefixed names, without reaching the server', async () => {
    const f = await fakeMcp([[{ name: 'list_sessions' }, { name: 'aprovar_ferramenta' }]], ok);
    const bridge = createMcpToolBridge({ mcpConfigPath: writeConfig(tmp(), f.port), log: () => {} });
    await bridge.list();
    for (const name of ['list_sessions', `${BRIDGE_TOOL_PREFIX}outra`, `${BRIDGE_TOOL_PREFIX}aprovar_ferramenta`, `${BRIDGE_TOOL_PREFIX}`, '']) {
      await expect(bridge.call(name, {}, new AbortController().signal), name).rejects.toThrow();
    }
    expect(f.seen.names).toEqual([]);
  });

  it('aborting the signal aborts the pending call (the server sees the connection close)', async () => {
    let serverAborted = false;
    const f = await fakeMcp([[{ name: 'stop_session' }]], (_n, _a, signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        serverAborted = true;
        resolve({ content: [] });
      });
    }));
    const bridge = createMcpToolBridge({ mcpConfigPath: writeConfig(tmp(), f.port), log: () => {} });
    await bridge.list();
    const ctrl = new AbortController();
    const pending = bridge.call(`${BRIDGE_TOOL_PREFIX}stop_session`, {}, ctrl.signal);
    pending.catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    ctrl.abort();
    await expect(pending).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 100));
    expect(serverAborted).toBe(true);
  });

  it('close() releases the connection: nothing can be called afterwards, and a second close is harmless', async () => {
    const f = await fakeMcp([[{ name: 'list_sessions' }]], ok);
    const bridge = createMcpToolBridge({ mcpConfigPath: writeConfig(tmp(), f.port), log: () => {} });
    await bridge.list();
    await bridge.close!();
    await bridge.close!();
    await expect(bridge.call(`${BRIDGE_TOOL_PREFIX}list_sessions`, {}, new AbortController().signal)).rejects.toThrow();
    expect(f.seen.names).toEqual([]);
  });

  it('only talks to http://127.0.0.1:<port>/mcp: any other address in the config is refused before any request', async () => {
    const dir = tmp();
    for (const url of ['http://localhost:9/mcp', 'http://example.com:9/mcp', 'https://127.0.0.1:9/mcp', 'http://127.0.0.1/mcp', 'http://127.0.0.1:9/other', 'http://u:p@127.0.0.1:9/mcp']) {
      const logs: string[] = [];
      const bridge = createMcpToolBridge({ mcpConfigPath: writeConfig(dir, 9, { url }), log: (m, x) => logs.push(m + JSON.stringify(x ?? {})) });
      await expect(bridge.list(), url).rejects.toThrow('ferramentas do cérebro indisponíveis');
    }
    const missing = createMcpToolBridge({ mcpConfigPath: path.join(dir, 'nope.json'), log: () => {} });
    await expect(missing.list()).rejects.toThrow('ferramentas do cérebro indisponíveis');
  });

  it('errors never carry the token', async () => {
    const logs: string[] = [];
    const f = await fakeMcp([[{ name: 'stop_session' }]], async () => {
      throw new Error(`boom ${TOKEN}`);
    });
    const bridge = createMcpToolBridge({ mcpConfigPath: writeConfig(tmp(), f.port), log: (m, x) => logs.push(m + JSON.stringify(x ?? {})) });
    await bridge.list();
    const err = await bridge.call(`${BRIDGE_TOOL_PREFIX}stop_session`, {}, new AbortController().signal).catch((e: Error) => e);
    expect((err as Error).message).not.toContain(TOKEN);
    expect(logs.join('\n')).not.toContain(TOKEN);
  });
});

describe('createMcpToolBridge against the daemon route (policy and cards apply)', () => {
  async function boot() {
    const store = Store.open(':memory:');
    const events = new EventLog(store);
    const audit = new AuditLog(store);
    const manager = new SessionManager({
      nodeId: 'local',
      sessions: new SessionRepo(store),
      events,
      audit,
      rules: new RulesRepo(store),
      factories: { pty: new FakeAdapterFactory({ echo: true }) },
    });
    const dataDir = tmp();
    const projectRoot = tmp();
    const projects = new ProjectsRepo(store);
    projects.add(projectRoot, 'proj', Date.now());
    const credential = new BrainCredential();
    const token = credential.issue();
    const server: RunningServer = await startServer({
      manager,
      events,
      controlToken: 'a'.repeat(43),
      readToken: 'b'.repeat(43),
      hooks: new HookRegistry(),
      projects,
      rules: new RulesRepo(store),
      dataDir,
      nodeId: 'local',
      startedAt: Date.now(),
      brain: { credential, audit, confirmTimeoutMs: 60_000 },
    });
    closers.push(() => server.close());
    const ctl: TestClient = await connect(server.port, 'a'.repeat(43));
    closers.push(() => ctl.close());
    const cfg = writeConfig(tmp(), server.port, { token });
    return { server, ctl, credential, cfg, projectRoot, audit };
  }

  it('lists exactly the real brain tools and runs a read tool', async () => {
    const b = await boot();
    const bridge = createMcpToolBridge({ mcpConfigPath: b.cfg, log: () => {} });
    const specs = await bridge.list();
    expect(specs.map((s) => s.name).sort()).toEqual(BRAIN_TOOLS.map((t) => `${BRIDGE_TOOL_PREFIX}${t.name}`).sort());
    const out = await bridge.call(`${BRIDGE_TOOL_PREFIX}list_sessions`, {}, new AbortController().signal);
    expect(typeof out).toBe('string');
  });

  it('a tool that needs a card waits for the click, and aborting the signal cancels the pending card', async () => {
    const b = await boot();
    const bridge = createMcpToolBridge({ mcpConfigPath: b.cfg, log: () => {} });
    await bridge.list();
    const sp = await bridge.call(`${BRIDGE_TOOL_PREFIX}spawn_session`, { projectRoot: b.projectRoot, preset: 'codex', title: 'w' }, new AbortController().signal);
    const id = /id (\S+)/.exec(sp)?.[1];
    expect(id).toBeTruthy();
    const ctrl = new AbortController();
    const pending = bridge.call(`${BRIDGE_TOOL_PREFIX}send_to_session`, { sessionId: id, text: 'rode os testes' }, ctrl.signal);
    pending.catch(() => {});
    const m = await b.ctl.waitFor((x: ServerMessage) => x.type === 'brain_request');
    if (m.type !== 'brain_request') throw new Error('unexpected');
    expect(m.request).toMatchObject({ action: 'send_to_session', sessionId: id });
    ctrl.abort();
    await expect(pending).rejects.toThrow();
    const resolved = await b.ctl.waitFor((x: ServerMessage) => x.type === 'brain_request_resolved');
    expect(resolved).toMatchObject({ requestId: m.request.id, approved: false });
    expect(await b.ctl.request({ type: 'list_brain_requests' })).toEqual([]);
  });

  it('a revoked token fails the call without leaking it', async () => {
    const b = await boot();
    const bridge = createMcpToolBridge({ mcpConfigPath: b.cfg, log: () => {} });
    await bridge.list();
    b.credential.revoke();
    const err = await bridge.call(`${BRIDGE_TOOL_PREFIX}list_sessions`, {}, new AbortController().signal).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(fs.readFileSync(b.cfg, 'utf8').match(/Bearer ([^"]+)/)![1]!);
  });
});
