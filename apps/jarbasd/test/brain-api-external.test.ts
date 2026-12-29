import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolBridge, ToolResult } from '@jarbas/brain';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { composeBridges, createExternalToolBridge, EXTERNAL_MAX_TOOLS, EXTERNAL_MAX_TOOLS_PER_SERVER, EXTERNAL_RESULT_MAX, IMAGE_OMITTED } from '../src/brain-api-external';
import { BrainRequests } from '../src/brain-requests';
import { ExternalMcp } from '../src/mcp-external';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-mcp-ext.mjs');
const NODE = process.execPath;
const SECRET = 'sk-ext-SECRET-value-0123456789';
const TOKEN = 'ab'.repeat(16);

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-extbridge-'));
  dirs.push(d);
  return d;
};
const signal = () => new AbortController().signal;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 100; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout: ${what}`);
};
const full = (t: string) => `mcp__ext-fake__${t}`;

/** An `mcp.json` with the `jarbas` server (never touched here) and the given entries. */
function writeConfig(dir: string, servers: Record<string, unknown>): string {
  const file = path.join(dir, 'mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { jarbas: { type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer zzzzzzzz' } }, ...servers } }));
  return file;
}
const stdioEntry = (calls: string, extra: string[] = [], env: Record<string, string> = {}) => ({ type: 'stdio', command: NODE, args: [FIXTURE, calls, ...extra], env });

const allow = (input?: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify({ behavior: 'allow', updatedInput: input ?? {} }) }] });
const deny = (message: string): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message }) }] });

function make(
  servers: Record<string, unknown>,
  over: { allowedTools?: string[]; approve?: (a: any, s: AbortSignal) => Promise<ToolResult>; callTimeoutMs?: number } = {},
) {
  const dir = tmp();
  const approvals: { tool_name: string; input: unknown }[] = [];
  const taints: string[] = [];
  const logs: string[] = [];
  const bridge = createExternalToolBridge({
    mcpConfigPath: writeConfig(dir, servers),
    allowedTools: over.allowedTools ?? [],
    approve: async (a, s) => {
      approvals.push(a as { tool_name: string; input: unknown });
      return over.approve ? over.approve(a, s) : allow((a as { input: unknown }).input);
    },
    taint: (s) => void taints.push(s),
    log: (m, x) => void logs.push(m + JSON.stringify(x ?? {})),
    ...(over.callTimeoutMs ? { callTimeoutMs: over.callTimeoutMs } : {}),
  });
  closers.push(() => bridge.close?.());
  return { bridge, dir, approvals, taints, logs };
}
const callsOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);

describe('listing', () => {
  it('names the tools mcp__<key>__<tool> like Claude, drops invalid names, and swaps an oversized schema for an empty one', async () => {
    const dir = tmp();
    const { bridge } = make({ 'ext-fake': stdioEntry(path.join(dir, 'calls')) });
    const specs = await bridge.list();
    const names = specs.map((s) => s.name);
    expect(names).toContain('mcp__ext-fake__echo_read');
    expect(names).not.toContain('mcp__ext-fake__bad name!');
    expect(names.every((n) => n.startsWith('mcp__ext-fake__'))).toBe(true);
    expect(specs.find((s) => s.name.endsWith('huge_schema'))!.inputSchema).toEqual({ type: 'object' });
    expect(specs.find((s) => s.name.endsWith('echo_read'))!.inputSchema).toMatchObject({ properties: { q: { type: 'string' } } });
  }, 30_000);

  it('caps a server at 40 tools (the always-allowed ones first) and the whole set at 70', async () => {
    const dir = tmp();
    const calls = path.join(dir, 'c');
    const { bridge } = make(
      { 'ext-a': stdioEntry(calls, ['--many=60']), 'ext-b': stdioEntry(calls, ['--many=60']), 'ext-c': stdioEntry(calls, ['--many=60']) },
      { allowedTools: ['mcp__ext-a__extra_59', 'mcp__ext-a__huge_schema'] },
    );
    const specs = await bridge.list();
    expect(specs.length).toBe(EXTERNAL_MAX_TOOLS);
    expect(specs.filter((s) => s.name.startsWith('mcp__ext-a__')).length).toBe(EXTERNAL_MAX_TOOLS_PER_SERVER);
    expect(specs.map((s) => s.name)).toContain('mcp__ext-a__extra_59');
    // a tool left out by the cap can no longer be called
    await expect(bridge.call('mcp__ext-c__extra_59', {}, signal())).rejects.toThrow('fora da lista');
  }, 60_000);

  it('the navegador (computer control) is never pushed out of the budget by large user servers, even when listed last', async () => {
    const dir = tmp();
    const calls = path.join(dir, 'c');
    const { bridge } = make({ 'ext-a': stdioEntry(calls, ['--many=60']), 'ext-b': stdioEntry(calls, ['--many=60']), navegador: stdioEntry(calls) });
    const specs = await bridge.list();
    expect(specs.length).toBe(EXTERNAL_MAX_TOOLS);
    expect(specs.some((s) => s.name.startsWith('mcp__navegador__'))).toBe(true);
  }, 60_000);

  it('skips a server that does not start (logging only its key) and reads only ext-* and navegador entries', async () => {
    const dir = tmp();
    const { bridge, logs } = make({
      'ext-ok': stdioEntry(path.join(dir, 'c')),
      'ext-broken': { type: 'stdio', command: path.join(dir, 'nao-existe.exe'), args: [], env: { API_KEY: SECRET } },
      'ext-badhttp': { type: 'http', url: 'ftp://x', headers: {} },
      'ext-withpass': { type: 'http', url: 'http://u:p@127.0.0.1:9/mcp', headers: {} },
      outro: stdioEntry(path.join(dir, 'c')),
    });
    const names = (await bridge.list()).map((s) => s.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((n) => n.startsWith('mcp__ext-ok__'))).toBe(true);
    expect(logs.join('\n')).toContain('"server":"ext-broken"');
    expect(logs.join('\n')).not.toContain(SECRET);
  }, 30_000);

  it('an unreadable mcp.json lists nothing instead of failing', async () => {
    const bridge = createExternalToolBridge({ mcpConfigPath: path.join(tmp(), 'nope.json'), allowedTools: [], approve: async () => allow(), taint: () => {}, log: () => {} });
    expect(await bridge.list()).toEqual([]);
  });
});

describe('calling (permission semantics)', () => {
  it('an always-allowed tool runs without any approval; another one asks first with {tool_name, input}', async () => {
    const dir = tmp();
    const calls = path.join(dir, 'c');
    const { bridge, approvals } = make({ 'ext-fake': stdioEntry(calls) }, { allowedTools: [full('echo_read')] });
    await bridge.list();
    expect(await bridge.call(full('echo_read'), { q: 'oi' }, signal())).toBe('echo_read:{"q":"oi"}');
    expect(approvals).toEqual([]);
    expect(await bridge.call(full('write_thing'), { q: 'x' }, signal())).toBe('write_thing:{"q":"x"}');
    expect(approvals).toEqual([{ tool_name: full('write_thing'), input: { q: 'x' } }]);
    expect(callsOf(calls)).toEqual(['echo_read', 'write_thing']);
  }, 30_000);

  it('while the router raised the risk, an always-allowed tool asks like any other; the navegador tools keep their own guard', async () => {
    const dir = tmp();
    const calls = path.join(dir, 'c');
    let raised = false;
    const approvals: string[] = [];
    const bridge = createExternalToolBridge({
      mcpConfigPath: writeConfig(dir, { 'ext-fake': stdioEntry(calls) }),
      allowedTools: [full('echo_read')],
      approve: async (a) => {
        approvals.push((a as { tool_name: string }).tool_name);
        return allow((a as { input: unknown }).input);
      },
      riskRaised: () => raised,
      taint: () => {},
      log: () => {},
    });
    closers.push(() => bridge.close?.());
    await bridge.list();
    expect(await bridge.call(full('echo_read'), { q: 'a' }, signal())).toBe('echo_read:{"q":"a"}');
    expect(approvals).toEqual([]);
    raised = true;
    expect(await bridge.call(full('echo_read'), { q: 'b' }, signal())).toBe('echo_read:{"q":"b"}');
    expect(approvals).toEqual([full('echo_read')]);
    raised = false;
    await bridge.call(full('echo_read'), { q: 'c' }, signal());
    expect(approvals).toEqual([full('echo_read')]);
  }, 30_000);

  it('a refusal never reaches the server and comes back as "recusado"; an unreadable verdict is a refusal too', async () => {
    const dir = tmp();
    const calls = path.join(dir, 'c');
    let mode: 'deny' | 'junk' | 'throw' = 'deny';
    const { bridge, taints } = make(
      { 'ext-fake': stdioEntry(calls) },
      {
        approve: async () => {
          if (mode === 'throw') throw new Error('boom');
          return mode === 'junk' ? { content: [{ type: 'text', text: 'nope' }] } : deny('o usuário recusou ou não respondeu');
        },
      },
    );
    await bridge.list();
    expect(await bridge.call(full('delete_thing'), {}, signal())).toBe('recusado: o usuário recusou ou não respondeu');
    mode = 'junk';
    expect(await bridge.call(full('delete_thing'), {}, signal())).toContain('recusado');
    mode = 'throw';
    expect(await bridge.call(full('delete_thing'), {}, signal())).toContain('recusado');
    expect(callsOf(calls)).toEqual([]);
    expect(taints).toEqual([]);
  }, 30_000);

  it('the approved input (updatedInput) is what is sent', async () => {
    const dir = tmp();
    const { bridge } = make({ 'ext-fake': stdioEntry(path.join(dir, 'c')) }, { approve: async () => allow({ q: 'editado' }) });
    await bridge.list();
    expect(await bridge.call(full('write_thing'), { q: 'original' }, signal())).toBe('write_thing:{"q":"editado"}');
  }, 30_000);

  it('only listed names are callable', async () => {
    const dir = tmp();
    const calls = path.join(dir, 'c');
    const { bridge } = make({ 'ext-fake': stdioEntry(calls) });
    await bridge.list();
    for (const n of ['echo_read', 'mcp__ext-fake__nao_existe', 'mcp__ext-fake__bad name!', 'mcp__jarbas__list_sessions', '']) {
      await expect(bridge.call(n, {}, signal()), n).rejects.toThrow();
    }
    expect(callsOf(calls)).toEqual([]);
  }, 30_000);

  it('the results are text only: an image becomes one note (the element list stays), isError is prefixed, a huge text is cut, and every result marks the turn', async () => {
    const dir = tmp();
    const { bridge, taints } = make({ 'ext-fake': stdioEntry(path.join(dir, 'c')) }, { allowedTools: ['image_result', 'error_result', 'big_result'].map(full) });
    await bridge.list();
    expect(await bridge.call(full('image_result'), {}, signal())).toBe(`lista de elementos\n${IMAGE_OMITTED}`);
    expect(await bridge.call(full('error_result'), {}, signal())).toBe('erro: falhou feio');
    const big = await bridge.call(full('big_result'), {}, signal());
    expect(big.length).toBeLessThanOrEqual(EXTERNAL_RESULT_MAX + 20);
    expect(big.endsWith('[…cortado]')).toBe(true);
    expect(taints).toEqual(['conexao_ext-fake', 'conexao_ext-fake', 'conexao_ext-fake']);
  }, 30_000);
});

describe('secrets', () => {
  it('reach only the child that owns them; a server that echoes its own secret back never sends it on, and no log carries it', async () => {
    const dir = tmp();
    const { bridge, logs, approvals } = make({ 'ext-fake': stdioEntry(path.join(dir, 'c'), [], { FAKE_TOKEN: SECRET }) }, { allowedTools: [full('whoami')] });
    await bridge.list();
    // the child received it (it answers with it) and the bridge scrubs it before the text goes anywhere
    expect(await bridge.call(full('whoami'), {}, signal())).toBe('token=[REDACTED]');
    expect(JSON.stringify({ logs, approvals })).not.toContain(SECRET);
  }, 30_000);
});

describe('lifecycle', () => {
  it('close() kills the stdio child; nothing can be called afterwards', async () => {
    const dir = tmp();
    const { bridge } = make({ 'ext-fake': stdioEntry(path.join(dir, 'c')) }, { allowedTools: [full('pid')] });
    await bridge.list();
    const pid = Number(await bridge.call(full('pid'), {}, signal()));
    expect(alive(pid)).toBe(true);
    await bridge.close!();
    await until(() => !alive(pid), 'child gone');
    await expect(bridge.call(full('pid'), {}, signal())).rejects.toThrow();
  }, 30_000);

  it('a close that lands while the servers are still starting leaves nothing callable', async () => {
    const dir = tmp();
    const { bridge } = make({ 'ext-fake': stdioEntry(path.join(dir, 'c')) });
    const listing = bridge.list();
    await bridge.close!();
    await listing;
    await expect(bridge.call(full('echo_read'), {}, signal())).rejects.toThrow();
  }, 30_000);
});

/** A stateless streamable-HTTP MCP server on 127.0.0.1 (the shape of the navegador server and of a remote connection). */
async function fakeHttp(tools: string[], onCall: (name: string, signal: AbortSignal) => Promise<unknown>) {
  const seen: { auth?: string; header?: string; auths: (string | undefined)[] } = { auths: [] };
  const srv = http.createServer((req, res) => {
    seen.auth = req.headers.authorization;
    seen.auths.push(req.headers.authorization);
    seen.header = req.headers['x-api-key'] as string | undefined;
    if (req.method !== 'POST') return void res.writeHead(405).end();
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const abort = new AbortController();
      res.on('close', () => abort.abort());
      const mcp = new Server({ name: 'fake-http', version: '1' }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map((name) => ({ name, description: name, inputSchema: { type: 'object' as const } })) }));
      mcp.setRequestHandler(CallToolRequestSchema, async (r) => (await onCall(r.params.name, abort.signal)) as never);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, JSON.parse(Buffer.concat(chunks).toString('utf8')));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => srv.close(() => r())));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`, seen };
}
const textResult = (t: string) => ({ content: [{ type: 'text', text: t }] });

describe('http servers', () => {
  it('sends the headers, and aborting a call aborts the request and the pending approval', async () => {
    let serverAborted = false;
    const f = await fakeHttp(
      ['slow_read'],
      (_n, s) =>
        new Promise((resolve) =>
          s.addEventListener('abort', () => {
            serverAborted = true;
            resolve(textResult('x'));
          }),
        ),
    );
    const { bridge } = make({ 'ext-web': { type: 'http', url: f.url, headers: { 'X-Api-Key': SECRET } } }, { allowedTools: ['mcp__ext-web__slow_read'] });
    await bridge.list();
    expect(f.seen.header).toBe(SECRET);
    const ctl = new AbortController();
    const pending = bridge.call('mcp__ext-web__slow_read', {}, ctl.signal);
    pending.catch(() => {});
    await new Promise((r) => setTimeout(r, 80));
    ctl.abort();
    await expect(pending).rejects.toThrow();
    await until(() => serverAborted, 'server saw the connection close');

    // a card waiting for the user: the call's signal reaches the approval
    let approvalSignal: AbortSignal | undefined;
    const g = make({ 'ext-web': { type: 'http', url: f.url, headers: {} } }, { approve: (_a, s) => ((approvalSignal = s), new Promise<ToolResult>(() => {})) });
    await g.bridge.list();
    const ctl2 = new AbortController();
    void g.bridge.call('mcp__ext-web__slow_read', {}, ctl2.signal).catch(() => {});
    await until(() => approvalSignal !== undefined, 'approval asked');
    ctl2.abort();
    expect(approvalSignal!.aborted).toBe(true);
  }, 30_000);

  it('the real approval: the navegador tools run; a new navegador tool is refused; a connection tool asks, and a destructive name is click-only', async () => {
    const f = await fakeHttp(['navegador_ver', 'pc_clicar', 'navegador_novo', 'delete_item', 'list_items'], async (n) => textResult(`ok:${n}`));
    const dir = tmp();
    const mcp = new ExternalMcp({ dataDir: dir, supported: false, apiActive: () => true, audit: () => {}, log: () => {}, resolve: async () => NODE });
    await mcp.add({ name: 'web', transport: 'http', url: f.url, args: [], envNames: [] });
    await mcp.update('web', { enabled: true, allowedTools: ['list_items'] });
    mcp.setBrowserEndpoint(f.url, TOKEN);
    const launch = mcp.launch()!;
    const requests = new BrainRequests({ broadcast: () => {}, audit: () => {}, timeoutMs: 5000 });
    const bridge = createExternalToolBridge({
      mcpConfigPath: writeConfig(dir, Object.fromEntries(launch.servers.map((s) => [s.key, s.entry]))),
      allowedTools: launch.allowedTools,
      approve: (a, s) => mcp.approve(a, requests, s),
      taint: () => {},
      log: () => {},
    });
    closers.push(() => bridge.close?.());
    const names = (await bridge.list()).map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(['mcp__navegador__navegador_ver', 'mcp__navegador__pc_clicar', 'mcp__navegador__navegador_novo', 'mcp__ext-web__delete_item']));
    // both servers share this fake: the navegador connection carried the Bearer (it now connects first, see the budget order)
    expect(f.seen.auths).toContain(`Bearer ${TOKEN}`);

    expect(await bridge.call('mcp__navegador__navegador_ver', {}, signal())).toBe('ok:navegador_ver');
    expect(await bridge.call('mcp__navegador__pc_clicar', {}, signal())).toBe('ok:pc_clicar');
    expect(requests.list()).toEqual([]);
    // not in NAVEGADOR_TOOLS and not an ext-* connection: the approval refuses it, no card
    expect(await bridge.call('mcp__navegador__navegador_novo', {}, signal())).toContain('recusado');
    expect(await bridge.call('mcp__ext-web__list_items', {}, signal())).toBe('ok:list_items');
    expect(requests.list()).toEqual([]);

    const destructive = bridge.call('mcp__ext-web__delete_item', { id: 1 }, signal());
    await until(() => requests.list().length === 1, 'card shown');
    const card = requests.list()[0]!;
    expect(card).toMatchObject({ action: 'mcp_tool', risk: { kind: 'destructive' } });
    expect(requests.answerTypedResult(card.number!, true)?.applied).toBe(false);
    requests.answer(card.id, true);
    expect(await destructive).toBe('ok:delete_item');
  }, 30_000);
});

describe('composeBridges', () => {
  const stub = (names: string[], log: string[], fail = false): ToolBridge => ({
    list: async () => {
      if (fail) throw new Error('boom');
      return names.map((name) => ({ name, description: '', inputSchema: {} }));
    },
    call: async (name) => `${log.push(name)}:${name}`,
    close: async () => void log.push('closed'),
  });

  it('lists both, routes by prefix, and an external failure leaves jarbas intact', async () => {
    const log: string[] = [];
    const both = composeBridges(stub(['mcp__jarbas__a'], log), stub(['mcp__ext-x__b'], log), () => {});
    expect((await both.list()).map((s) => s.name)).toEqual(['mcp__jarbas__a', 'mcp__ext-x__b']);
    expect(await both.call('mcp__jarbas__a', {}, signal())).toContain('mcp__jarbas__a');
    expect(await both.call('mcp__ext-x__b', {}, signal())).toContain('mcp__ext-x__b');
    await both.close!();
    expect(log.filter((l) => l === 'closed')).toHaveLength(2);

    const warned: string[] = [];
    const degraded = composeBridges(stub(['mcp__jarbas__a'], []), stub([], [], true), (m) => void warned.push(m));
    expect((await degraded.list()).map((s) => s.name)).toEqual(['mcp__jarbas__a']);
    expect(warned).toHaveLength(1);
  });

  it('a jarbas failure is still a failure (fail closed)', async () => {
    const c = composeBridges(stub([], [], true), stub([], []), () => {});
    await expect(c.list()).rejects.toThrow();
  });
});
