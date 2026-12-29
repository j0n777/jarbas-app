import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { BrainRequests } from '../src/brain-requests';
import { APPROVAL_TOOL_FULL, classify, describeInput, isReadOnlyTool, ExternalMcp, MCP_REGISTRY_FILE, NOT_SUPPORTED_REASON, type McpProber } from '../src/mcp-external';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-mcp-'));
  dirs.push(d);
  return d;
};
const NODE = process.execPath;
const SECRET = 'sk-super-secret-value-123';

function make(over: { dataDir?: string; supported?: boolean; prober?: McpProber; apiActive?: () => boolean } = {}) {
  const dataDir = over.dataDir ?? tmp();
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const logs: string[] = [];
  const mcp = new ExternalMcp({
    dataDir,
    supported: over.supported ?? true,
    ...(over.apiActive ? { apiActive: over.apiActive } : {}),
    resolve: async (n) => (n === 'tool' ? NODE : undefined),
    ...(over.prober ? { prober: over.prober } : {}),
    audit: (actor, action, detail) => void audits.push({ actor, action, detail }),
    log: (m, e) => void logs.push(JSON.stringify({ m, ...e })),
  });
  return { mcp, dataDir, audits, logs };
}
const stdio = { name: 'spotify', transport: 'stdio' as const, command: NODE, args: ['server.js', '--x'], envNames: ['API_TOKEN'] };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('registry', () => {
  it('adds (disabled at first), updates, persists and removes', async () => {
    const { mcp, dataDir } = make();
    const s = await mcp.add(stdio);
    expect(s.servers).toHaveLength(1);
    expect(s.servers[0]).toMatchObject({ id: 'spotify', enabled: false, state: 'desativado', secrets: { API_TOKEN: 'vazio' }, allowedTools: [] });
    await mcp.update('spotify', { allowedTools: ['list_items', 'list_items'], enabled: true });
    expect(make({ dataDir }).mcp.state().servers[0]).toMatchObject({ enabled: true, allowedTools: ['list_items'], state: 'faltam_segredos' });
    expect(mcp.remove('spotify').servers).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, MCP_REGISTRY_FILE), 'utf8')).servers).toEqual([]);
  });

  it('resolves a bare program name to an absolute path and refuses unknown ones', async () => {
    const { mcp } = make();
    const s = await mcp.add({ ...stdio, command: 'tool' });
    expect(s.servers[0]?.command).toBe(NODE);
    await expect(mcp.add({ ...stdio, name: 'other', command: 'nope' })).rejects.toThrow('não encontrado');
  });

  it('refuses shell tricks: scripts, relative paths, control characters, dangerous env, URLs with passwords', async () => {
    const { mcp } = make();
    await expect(mcp.add({ ...stdio, name: 'a', command: 'C:\\x\\run.cmd' })).rejects.toThrow('scripts de shell');
    await expect(mcp.add({ ...stdio, name: 'b', command: '..\\evil.exe' })).rejects.toThrow('caminho completo');
    await expect(mcp.add({ ...stdio, name: 'c', command: 'tool; calc' })).rejects.toThrow();
    await expect(mcp.add({ ...stdio, name: 'd', args: ['ok\nnot ok'] })).rejects.toThrow('controle');
    await expect(mcp.add({ ...stdio, name: 'e', envNames: ['NODE_OPTIONS'] })).rejects.toThrow('não pode');
    await expect(mcp.add({ ...stdio, name: 'f', envNames: ['PATH'] })).rejects.toThrow('não pode');
    await expect(mcp.add({ name: 'g', transport: 'http', url: 'https://u:p@host/x', args: [], envNames: [] })).rejects.toThrow('senha');
    await expect(mcp.add({ name: 'h', transport: 'http', url: 'file:///x', args: [], envNames: [] })).rejects.toThrow('http');
    await expect(mcp.add({ name: 'i', transport: 'http', url: 'https://h/x', args: [], envNames: ['Host'] })).rejects.toThrow('cabeçalho');
    await expect(mcp.add({ ...stdio, name: 'jarbas' })).rejects.toThrow();
    await expect(mcp.add({ ...stdio, name: 'A_b' })).rejects.toThrow();
    expect(mcp.state().servers).toEqual([]);
  });

  it('refuses a duplicate name and more than 12 servers', async () => {
    const { mcp } = make();
    await mcp.add(stdio);
    await expect(mcp.add(stdio)).rejects.toThrow('já existe');
    for (let i = 0; i < 11; i++) await mcp.add({ ...stdio, name: `s${i}` });
    await expect(mcp.add({ ...stdio, name: 'extra' })).rejects.toThrow('limite');
  });

  it('starts empty on a corrupt registry', () => {
    const dataDir = tmp();
    fs.writeFileSync(path.join(dataDir, MCP_REGISTRY_FILE), '{not json');
    expect(make({ dataDir }).mcp.state().servers).toEqual([]);
  });
});

describe('secrets', () => {
  it('are write-only: never in the state, the registry file, the audit or the logs', async () => {
    const { mcp, dataDir, audits, logs } = make();
    await mcp.add(stdio);
    const s = mcp.setSecret('spotify', 'API_TOKEN', SECRET);
    expect(s.servers[0]?.secrets).toEqual({ API_TOKEN: 'definido' });
    expect(JSON.stringify(s)).not.toContain(SECRET);
    expect(fs.readFileSync(path.join(dataDir, MCP_REGISTRY_FILE), 'utf8')).not.toContain(SECRET);
    expect(JSON.stringify(audits)).not.toContain(SECRET);
    expect(logs.join('')).not.toContain(SECRET);
    expect(() => mcp.setSecret('spotify', 'OTHER', 'x')).toThrow('não está na lista');
    expect(mcp.setSecret('spotify', 'API_TOKEN', '').servers[0]?.secrets).toEqual({ API_TOKEN: 'vazio' });
  });

  it('are forgotten when the name leaves the list', async () => {
    const { mcp } = make();
    await mcp.add(stdio);
    mcp.setSecret('spotify', 'API_TOKEN', SECRET);
    await mcp.update('spotify', { envNames: ['OTHER'] });
    await mcp.update('spotify', { envNames: ['API_TOKEN'] });
    expect(mcp.state().servers[0]?.secrets).toEqual({ API_TOKEN: 'vazio' });
  });
});

describe('launch (the brain configuration)', () => {
  it('merges only enabled servers with every secret defined; secrets only in that entry; allowedTools prefixed', async () => {
    const { mcp } = make();
    await mcp.add(stdio);
    await mcp.add({ name: 'agenda', transport: 'http', url: 'https://example.test/mcp', args: [], envNames: ['Authorization'] });
    expect(mcp.launch()).toBeUndefined();
    await mcp.update('spotify', { enabled: true, allowedTools: ['list_items'] });
    await mcp.update('agenda', { enabled: true });
    expect(mcp.launch()).toBeUndefined(); // both still miss their secrets
    mcp.setSecret('spotify', 'API_TOKEN', SECRET);
    const l = mcp.launch()!;
    expect(l.servers.map((x) => x.key)).toEqual(['ext-spotify']);
    expect(l.servers[0]?.entry).toEqual({ type: 'stdio', command: NODE, args: ['server.js', '--x'], env: { API_TOKEN: SECRET } });
    expect(l.allowedTools).toEqual(['mcp__ext-spotify__list_items']);
    expect(l.permissionPromptTool).toBe(APPROVAL_TOOL_FULL);
    expect(l.revision).not.toContain(SECRET);
    mcp.setSecret('agenda', 'Authorization', 'Bearer zzz');
    const both = mcp.launch()!;
    expect(both.servers.find((x) => x.key === 'ext-agenda')?.entry).toEqual({ type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer zzz' } });
  });

  it('the revision changes with the config and with a secret change, not with a re-send of the same value', async () => {
    const { mcp } = make();
    await mcp.add({ ...stdio, envNames: [] });
    await mcp.update('spotify', { enabled: true });
    const r1 = mcp.launch()!.revision;
    await mcp.update('spotify', { allowedTools: ['x'] });
    expect(mcp.launch()!.revision).not.toBe(r1);
    await mcp.update('spotify', { envNames: ['K'] });
    mcp.setSecret('spotify', 'K', 'a');
    const r3 = mcp.launch()!.revision;
    mcp.setSecret('spotify', 'K', 'a');
    expect(mcp.launch()!.revision).toBe(r3);
    mcp.setSecret('spotify', 'K', 'b');
    expect(mcp.launch()!.revision).not.toBe(r3);
  });

  it('loads nothing and says why when the CLI lacks --permission-prompt-tool', async () => {
    const { mcp } = make({ supported: false });
    await mcp.add({ ...stdio, envNames: [] });
    await mcp.update('spotify', { enabled: true });
    expect(mcp.launch()).toBeUndefined();
    expect(mcp.promptLine()).toBeUndefined();
    const s = mcp.state();
    expect(s.supported).toBe(false);
    expect(s.reason).toBe(NOT_SUPPORTED_REASON);
    expect(s.servers[0]?.state).toBe('indisponivel');
  });

  it('an API brain loads the servers without the CLI probe, and the state follows the brain that runs', async () => {
    let api = false;
    const { mcp } = make({ supported: false, apiActive: () => api });
    await mcp.add({ ...stdio, envNames: [] });
    await mcp.update('spotify', { enabled: true });
    mcp.setBrowserEndpoint('http://127.0.0.1:5123/mcp', 'a'.repeat(32));
    expect(mcp.launch()).toBeUndefined();
    expect(mcp.state().supported).toBe(false);
    api = true;
    expect(mcp.launch()!.servers.map((x) => x.key)).toEqual(['ext-spotify', 'navegador']);
    expect(mcp.state()).toMatchObject({ supported: true, servers: [{ state: 'pronto' }] });
    expect(mcp.state().reason).toBeUndefined();
    // the card tool of the `jarbas` endpoint stays tied to the CLI probe
    expect(mcp.cliSupported).toBe(false);
    expect(mcp.promptLine({ api: true })).toContain('o print das telas não chega');
    expect(mcp.promptLine()).not.toContain('o print das telas não chega');
  });

  it('the prompt line names the connections only (tool names are untrusted)', async () => {
    const { mcp } = make();
    await mcp.add({ ...stdio, envNames: [] });
    await mcp.update('spotify', { enabled: true });
    const line = mcp.promptLine()!;
    expect(line).toContain('ext-spotify');
    expect(line).toContain('cartão');
  });
});

describe('test (tool listing)', () => {
  it('lists sanitized tool names and descriptions through the prober, with the secrets as its env', async () => {
    let seen: unknown;
    const { mcp } = make({
      prober: async (entry) => {
        seen = entry;
        return [
          { name: 'list_items', description: 'Lists\u0007 the   items.\nSecond' },
          { name: 'bad name!', description: 'x' },
          { name: 'delete_item', description: 'd'.repeat(1000) },
        ];
      },
    });
    await mcp.add(stdio);
    await expect(mcp.test('spotify')).rejects.toThrow('segredos');
    mcp.setSecret('spotify', 'API_TOKEN', SECRET);
    const r = await mcp.test('spotify');
    expect(r.tools.map((t) => t.name)).toEqual(['list_items', 'delete_item']);
    expect(r.tools[0]?.description).toBe('Lists the items. Second');
    expect(r.tools[1]?.description.length).toBeLessThanOrEqual(300);
    expect((seen as { secrets: object }).secrets).toEqual({ API_TOKEN: SECRET });
  });

  it('reports a failure with a fixed reason (never the error text) and audits no secret', async () => {
    const { mcp, audits } = make({
      prober: async () => {
        throw new Error(`boom ${SECRET}`);
      },
    });
    await mcp.add({ ...stdio, envNames: [] });
    const err = (await mcp.test('spotify').catch((e: Error) => e)) as Error;
    expect(err.message).toContain('não foi possível');
    expect(err.message).not.toContain(SECRET);
    expect(JSON.stringify(audits)).not.toContain(SECRET);
  });

  it('runs the real MCP client against a tiny fake stdio server (the secret reaches its environment)', async () => {
    const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-mcp-server.mjs');
    const { mcp } = make();
    await mcp.add({ name: 'fake', transport: 'stdio', command: NODE, args: [fixture], envNames: ['FAKE_TOKEN'] });
    mcp.setSecret('fake', 'FAKE_TOKEN', 'abc');
    const r = await mcp.test('fake');
    expect(r.tools.map((t) => t.name)).toEqual(['list_items', 'delete_item']);
    expect(r.tools[0]?.description).toBe('Lists the items. Second line');
  }, 30_000);
});

describe('classify / isReadOnlyTool', () => {
  it('execute / sql / deploy / grant / upload / push are click-only; write words are never read-only', () => {
    for (const t of ['execute_sql', 'exec_command', 'run_sql_query', 'deploy_site', 'grant_access', 'upload_file', 'git_push']) expect(classify(t, false)?.kind, t).toBe('destructive');
    for (const t of ['get_page', 'list_items', 'search_threads', 'fetch_url', 'read_file']) expect(isReadOnlyTool(t), t).toBe(true);
    for (const t of ['update_row', 'write_file', 'put_item', 'patch_doc', 'play_track', 'get_and_update_row', 'list_and_delete', 'delete_message', 'transfer_funds', 'execute_sql', 'Unknown']) expect(isReadOnlyTool(t), t).toBe(false);
  });

  it('deleting, sending and spending names are click-only; reading and playing ones are not', () => {
    for (const t of ['delete_event', 'removePlaylist', 'send_email', 'events.deleted', 'create_payment_charge']) expect(classify(t, false)?.kind, t).toBe('destructive');
    for (const t of ['list_items', 'get_playlist', 'search_tracks', 'play_track', 'display_item', 'get_admin_info']) expect(classify(t, false), t).toBeUndefined();
  });
  it('Portuguese names too: apagar / enviar / pagar are click-only; ler and somar are not', () => {
    for (const t of ['apagar_nota', 'excluir_evento', 'enviar_mensagem', 'pagar_conta', 'publicar_post', 'remover_item']) expect(classify(t, false)?.kind, t).toBe('destructive');
    for (const t of ['ler_nota', 'somar', 'listar_notas', 'tocar_faixa']) expect(classify(t, false), t).toBeUndefined();
  });
  it('reading mail is not sending: a read prefix with only mail nouns is read-only; send verbs still click-only', () => {
    for (const t of ['get_gmail_message_content', 'search_gmail_messages', 'get_gmail_messages_content_batch', 'list_email_folders', 'read_dm', 'get_order_status']) {
      expect(classify(t, false), t).toBeUndefined();
      expect(isReadOnlyTool(t), t).toBe(true);
    }
    for (const t of ['send_gmail_message', 'get_and_send_message', 'list_and_delete_messages', 'message_user', 'email_contact', 'forward_email_share']) expect(classify(t, false)?.kind, t).toBe('destructive');
    expect(isReadOnlyTool('draft_gmail_message')).toBe(false);
  });
  it('hidden characters make the request unreadable (click-only)', () => {
    expect(classify('list_items', true)?.kind).toBe('unparseable');
    expect(describeInput({ q: 'a\u202eb' }).hidden).toBe(true);
    expect(describeInput({ q: 'plain' })).toEqual({ summaryInput: '{"q":"plain"}', hidden: false });
  });
  it('caps the one-line summary at 300 characters', () => {
    expect(describeInput({ q: 'x'.repeat(2000) }).summaryInput.length).toBeLessThanOrEqual(300);
  });
});

describe('approve (the --permission-prompt-tool contract)', () => {
  function setup(timeoutMs = 80) {
    const x = make();
    const pushed: ServerMessage[] = [];
    const requests = new BrainRequests({
      broadcast: (m) => void pushed.push(m),
      audit: (a, act, d) => void x.audits.push({ actor: a, action: act, detail: d }),
      timeoutMs,
    });
    return { ...x, requests, pushed, ctl: new AbortController() };
  }
  type S = ReturnType<typeof setup>;
  const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0]!.text) as { behavior: string; updatedInput?: unknown; message?: string };
  const ready = async (s: S) => {
    await s.mcp.add({ ...stdio, envNames: [] });
    await s.mcp.update('spotify', { enabled: true, allowedTools: ['list_items'] });
  };
  const ask = (s: S, tool: string, input: unknown = {}) => s.mcp.approve({ tool_name: `mcp__ext-spotify__${tool}`, input }, s.requests, s.ctl.signal);

  it('shows a card for a tool that is not always-allowed and allows it only after the click', async () => {
    const s = setup();
    await ready(s);
    const p = ask(s, 'play_track', { id: 7 });
    await tick();
    const card = s.requests.list()[0]!;
    expect(card).toMatchObject({ action: 'mcp_tool', summary: 'Usar spotify: play_track\n{"id":7}' });
    expect(card.risk).toBeUndefined();
    // not known to be read-only: careful (arming and the number in the UI; a bare "sim" never answers it)
    expect(card.careful).toBe(true);
    s.requests.answer(card.id, true);
    expect(parse(await p)).toEqual({ behavior: 'allow', updatedInput: { id: 7 } });
    expect(s.audits.find((a) => a.action === 'brain_mcp_tool')?.detail).toEqual({ server: 'spotify', tool: 'play_track', outcome: 'approved' });
  });

  it('a tool whose name reads as a read has no care flag; an execute / transfer tool is not "sem risco"', async () => {
    const s = setup();
    await ready(s);
    const read = ask(s, 'search_tracks', { q: 'a' });
    await tick();
    const card = s.requests.list()[0]!;
    expect(card.careful).toBeUndefined();
    expect(card.risk).toBeUndefined();
    s.requests.answer(card.id, true);
    await read;
    for (const tool of ['execute_sql', 'transfer_funds']) {
      const p = ask(s, tool, { q: 'x' });
      await tick();
      const c = s.requests.list()[0]!;
      expect(c.risk !== undefined || c.careful === true, tool).toBe(true);
      s.requests.answer(c.id, false);
      await p;
    }
  });

  it('an always-allowed tool is allowed without a card; with skipAllowed (router: high risk) it opens a card, and destructive stays click-only', async () => {
    const s = setup();
    await ready(s);
    expect(parse(await ask(s, 'list_items')).behavior).toBe('allow');
    expect(s.requests.list()).toEqual([]);
    const p = s.mcp.approve({ tool_name: 'mcp__ext-spotify__list_items', input: {} }, s.requests, s.ctl.signal, { skipAllowed: true });
    await tick();
    const card = s.requests.list()[0]!;
    expect(card).toMatchObject({ action: 'mcp_tool' });
    s.requests.answer(card.id, true);
    expect(parse(await p).behavior).toBe('allow');
    expect(s.audits.filter((a) => a.action === 'brain_mcp_tool').map((a) => a.detail.outcome)).toEqual(['allowed_rule', 'approved']);
    // a destructive name is click-only whatever the flag says
    const d = s.mcp.approve({ tool_name: 'mcp__ext-spotify__delete_playlist', input: {} }, s.requests, s.ctl.signal, { skipAllowed: true });
    await tick();
    const dc = s.requests.list()[0]!;
    expect(s.requests.answerTypedResult(dc.number!, true)?.applied).toBe(false);
    s.requests.answer(dc.id, true);
    expect(parse(await d).behavior).toBe('allow');
  });

  it('denies on refusal and on timeout', async () => {
    const s = setup();
    await ready(s);
    const p = ask(s, 'play_track');
    await tick();
    s.requests.answer(s.requests.list()[0]!.id, false);
    expect(parse(await p).behavior).toBe('deny');
    expect(parse(await ask(s, 'play_track')).behavior).toBe('deny'); // nobody answers: the card expires
    expect(s.audits.filter((a) => a.action === 'brain_mcp_tool').map((a) => a.detail.outcome)).toEqual(['refused', 'refused']);
  });

  it('a destructive-looking tool is click-only: typed and spoken confirmations are refused', async () => {
    const s = setup();
    await ready(s);
    const p = ask(s, 'delete_playlist', { id: 1 });
    await tick();
    const card = s.requests.list()[0]!;
    expect(card.risk?.kind).toBe('destructive');
    expect(s.requests.answerTypedResult(card.number!, true)?.applied).toBe(false);
    expect(s.requests.answerTypedResult(card.number!, true, 'voice')?.applied).toBe(false);
    s.requests.answer(card.id, true);
    expect(parse(await p).behavior).toBe('allow');
  });

  it('decides the same way for an API brain (no CLI probe), and denies once the brain is not an API one', async () => {
    let api = true;
    const x = make({ supported: false, apiActive: () => api });
    const requests = new BrainRequests({ broadcast: () => {}, audit: () => {}, timeoutMs: 80 });
    const ctl = new AbortController();
    await x.mcp.add({ ...stdio, envNames: [] });
    await x.mcp.update('spotify', { enabled: true, allowedTools: ['list_items'] });
    const call = (tool: string) => x.mcp.approve({ tool_name: `mcp__ext-spotify__${tool}`, input: {} }, requests, ctl.signal);
    expect(parse(await call('list_items')).behavior).toBe('allow');
    const p = call('delete_playlist');
    await tick();
    expect(requests.list()[0]!.risk?.kind).toBe('destructive');
    requests.answer(requests.list()[0]!.id, false);
    expect(parse(await p).behavior).toBe('deny');
    api = false;
    expect(parse(await call('list_items')).behavior).toBe('deny');
  });

  it('a plain tool accepts the typed "confirmo N" like any other card', async () => {
    const s = setup();
    await ready(s);
    const p = ask(s, 'play_track');
    await tick();
    expect(s.requests.answerTypedResult(s.requests.list()[0]!.number!, true)?.applied).toBe(true);
    expect(parse(await p).behavior).toBe('allow');
  });

  it('always-allowed tools need no card; unknown, disabled or malformed requests are denied without one', async () => {
    const s = setup();
    await ready(s);
    expect(parse(await ask(s, 'list_items', { a: 1 }))).toEqual({ behavior: 'allow', updatedInput: { a: 1 } });
    for (const bad of [{ tool_name: 'mcp__ext-nope__x', input: {} }, { tool_name: 'mcp__jarbas__listar', input: {} }, { tool_name: 'Bash', input: {} }, { tool_name: 5 }, 'x', null, { tool_name: 'mcp__ext-spotify__a', input: [] }]) {
      expect(parse(await s.mcp.approve(bad, s.requests, s.ctl.signal)).behavior).toBe('deny');
    }
    await s.mcp.update('spotify', { enabled: false });
    expect(parse(await ask(s, 'list_items')).behavior).toBe('deny');
    expect(s.requests.list()).toEqual([]);
  });

  it('input text never reaches the audit', async () => {
    const s = setup();
    await ready(s);
    const p = ask(s, 'play_track', { q: SECRET });
    await tick();
    s.requests.answer(s.requests.list()[0]!.id, true);
    await p;
    expect(JSON.stringify(s.audits)).not.toContain(SECRET);
  });

  it('waits for another pending card instead of failing at once', async () => {
    const s = setup(5000);
    await ready(s);
    const other = s.requests.ask({ action: 'run_command', summary: 'x' });
    const p = ask(s, 'play_track');
    await tick();
    s.requests.answer(s.requests.list()[0]!.id, false); // the other card
    await other;
    await tick(700);
    const card = s.requests.list()[0]!;
    expect(card.action).toBe('mcp_tool');
    s.requests.answer(card.id, true);
    expect(parse(await p).behavior).toBe('allow');
  });
});

describe('navegador (embedded browser endpoint)', () => {
  const TOKEN = '0123456789abcdef0123456789abcdef';
  const URL_OK = 'http://127.0.0.1:5123/mcp';

  it('adds the navegador server with a Bearer header and allows its tools without a card; the audit has no token', () => {
    const { mcp, audits, logs } = make();
    expect(mcp.launch()).toBeUndefined();
    mcp.setBrowserEndpoint(URL_OK, TOKEN);
    const l = mcp.launch()!;
    expect(l.servers).toEqual([{ key: 'navegador', entry: { type: 'http', url: URL_OK, headers: { Authorization: `Bearer ${TOKEN}` } } }]);
    expect(l.allowedTools).toEqual([
      ...['abrir', 'ver', 'clicar', 'digitar', 'tecla', 'rolar', 'voltar'].map((t) => `mcp__navegador__navegador_${t}`),
      ...['ver', 'clicar', 'digitar', 'tecla', 'rolar', 'janelas', 'focar', 'preencher', 'ocioso', 'tela'].map((t) => `mcp__navegador__pc_${t}`),
      // the camera: the gate is the user's own switch in the Voz dialog, not a card
      'mcp__navegador__camera_olhar',
    ]);
    expect(l.revision).not.toContain(TOKEN);
    expect(JSON.stringify({ audits, logs, state: mcp.state() })).not.toContain(TOKEN);
    expect(audits.at(-1)).toMatchObject({ action: 'browser_endpoint_set', detail: { port: 5123 } });
    expect(mcp.promptLine()).toContain('navegador_ver');
    expect(mcp.promptLine()).toContain('camera_olhar');
    expect(mcp.promptLine()).toMatch(/nunca por conta própria/);
    expect(mcp.promptLine()).toMatch(/não confiável/);
  });

  it('coexists with user connections and the revision follows the endpoint', async () => {
    const { mcp } = make();
    await mcp.add(stdio);
    mcp.setSecret('spotify', 'API_TOKEN', SECRET);
    await mcp.update('spotify', { enabled: true, allowedTools: ['list_items'] });
    mcp.setBrowserEndpoint(URL_OK, TOKEN);
    const l = mcp.launch()!;
    expect(l.servers.map((x) => x.key)).toEqual(['ext-spotify', 'navegador']);
    expect(l.allowedTools).toContain('mcp__ext-spotify__list_items');
    expect(mcp.promptLine()).toContain('ext-spotify');
    const r = l.revision;
    mcp.setBrowserEndpoint(URL_OK, TOKEN);
    expect(mcp.launch()!.revision).toBe(r);
    mcp.setBrowserEndpoint('http://127.0.0.1:5124/mcp', TOKEN);
    expect(mcp.launch()!.revision).not.toBe(r);
  });

  it('refuses a host other than 127.0.0.1, a bad scheme, credentials, a missing port and a bad token', () => {
    const { mcp } = make();
    for (const u of ['http://localhost:5000/mcp', 'http://10.0.0.5:5000/mcp', 'https://127.0.0.1:5000/mcp', 'http://u:p@127.0.0.1:5000/mcp', 'http://127.0.0.1/mcp', 'nope']) {
      expect(() => mcp.setBrowserEndpoint(u, TOKEN), u).toThrow();
    }
    expect(() => mcp.setBrowserEndpoint(URL_OK, 'xyz')).toThrow();
    expect(mcp.launch()).toBeUndefined();
  });

  it('is not served when the claude has no --permission-prompt-tool', () => {
    const { mcp } = make({ supported: false });
    mcp.setBrowserEndpoint(URL_OK, TOKEN);
    expect(mcp.launch()).toBeUndefined();
  });

  it('the slug navegador is reserved for user connections', async () => {
    const { mcp } = make();
    await expect(mcp.add({ ...stdio, name: 'navegador' })).rejects.toThrow();
  });
});
