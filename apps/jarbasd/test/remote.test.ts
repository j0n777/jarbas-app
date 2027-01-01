import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { type BrainRequest, ClientMessage, type PermissionCard, REMOTE_PC_ONLY, REMOTE_TEXT_MAX, ServerMessage, type SessionInfo, type Task } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { REMOTE_ALLOWED, REMOTE_BAD_TEXT, REMOTE_BY_BUTTON, REMOTE_NOT_AGENT, REMOTE_PUSHES, REMOTE_TOO_LONG, REMOTE_WAITING, remotePush } from '../src/remote-access';
import { connect, type TestClient } from './helpers/client';
import { FakeBrain } from './helpers/fake-brain';

/*
 * The phone's credential, through the real daemon and real WebSockets: what it may send, what it receives, and every way of
 * going around those limits. The gateway is not trusted, so nothing here depends on it.
 */
const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function boot(o: { fetch?: typeof fetch } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-remote-')));
  dirs.push(base);
  const project = path.join(base, 'proj');
  fs.mkdirSync(project);
  const brains: FakeBrain[] = [];
  const factory = new FakeAdapterFactory({ echo: true });
  const d = await startDaemon({
    dataDir: path.join(base, 'data'),
    factories: { pty: factory },
    ...(o.fetch ? { router: { fetch: o.fetch } } : {}),
    brain: {
      promptTool: true,
      createProvider: (cfg) => {
        const b = new FakeBrain(cfg);
        brains.push(b);
        return b;
      },
    },
    closingTurnTimeoutMs: 1000,
    notify: async () => {},
  });
  daemons.push(d);
  const open = async (token: string) => {
    const c = await connect(d.port, token);
    clients.push(c);
    return c;
  };
  const ctl = await open(d.controlToken);
  const { token } = (await ctl.request({ type: 'remote_access_open' })) as { token: string };
  const phone = await open(token);
  await ctl.request({ type: 'register_project', root: project, name: 'loja' });
  const spawn = (preset: string, initialPrompt?: string) =>
    d.manager.spawn({ kind: 'pty', preset, projectRoot: project, title: preset, ...(initialPrompt !== undefined ? { initialPrompt } : {}) }, { actor: 'user' });
  /** A turn that ended: the brain only writes to an idle session. */
  const idle = (s: SessionInfo) => d.manager.hookStop(s.id, { hook_event_name: 'Stop' });
  const sent = (id: string) => factory.created.find((a) => a.info.id === id)!.sent;
  let calls = 0;
  /** A permission request of a session, and the card it opens. */
  const ask = async (s: SessionInfo, tool: string, input: Record<string, unknown>) => {
    const decision = d.manager.hookPreToolUse(s.id, { tool_name: tool, tool_input: input, hook_event_name: 'PreToolUse', tool_use_id: `t${calls++}`, cwd: project });
    const card = await vi.waitFor(async () => {
      const [c] = (await phone.request({ type: 'list_permission_cards' })) as PermissionCard[];
      if (!c) throw new Error('no card');
      return c;
    });
    return { decision, card };
  };
  const risk = (on: boolean) => ctl.request({ type: 'set_remote_risk', on });
  return { d, ctl, phone, token, open, project, brains, factory, spawn, idle, sent, ask, risk };
}

/** A tool call of the brain, over its own MCP endpoint. */
function brainTool(brain: FakeBrain, name: string, args: Record<string, unknown>): Promise<string> {
  const [server] = Object.values((JSON.parse(brain.mcpAtStart!) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> }).mcpServers);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return new Promise((resolve, reject) => {
    const req = http.request(
      server!.url,
      { method: 'POST', headers: { ...server!.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': String(Buffer.byteLength(body)) } },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => resolve(out));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('every message and push is classified', () => {
  const FORBIDDEN_MESSAGES = [
    'remote_access_open', 'remote_access_close', 'set_remote_risk', 'get_remote_risk',
    'spawn_session', 'remove_worktree', 'reopen_session', 'git_status', 'git_diff', 'git_draft_message', 'git_commit', 'git_push', 'git_pr', 'respond_permission',
    'replay', 'register_project', 'remove_project', 'get_rules', 'set_rules', 'send_keys', 'shutdown', 'brain_reset', 'resize_session', 'pair_request', 'pair_confirm',
    'search_messages', 'delete_conversation', 'delete_all_history', 'new_conversation', 'list_memories', 'add_memory', 'update_memory', 'delete_memory',
    'list_memory_proposals', 'resolve_memory_proposal', 'get_soul', 'set_soul', 'get_task', 'update_task', 'archive_task', 'delete_task', 'add_task_note', 'link_session',
    'unlink_session', 'export_obsidian', 'get_autonomy', 'set_autonomy', 'set_mission_approval', 'set_mission_decider', 'set_voice_risk', 'voice_card_answer',
    'voice_event', 'snapshot_db', 'audit_event', 'list_external_sessions', 'get_accounts', 'open_account_login', 'get_external_index', 'set_external_index',
    'rename_session', 'rename_external_session', 'import_session', 'handoff_summary', 'register_chat_export', 'remove_learned_rule', 'answer_rule_suggestion',
    'get_permission_style', 'set_permission_style', 'get_brain_model', 'set_brain_model', 'get_brain_settings', 'set_brain_settings', 'brain_set_key', 'brain_test',
    'get_router_settings', 'set_router_settings', 'mcp_list', 'mcp_add', 'mcp_update', 'mcp_remove', 'mcp_set_secret', 'mcp_test', 'browser_endpoint_set',
    'get_vault_settings', 'set_vault_settings', 'vault_status', 'vault_refresh_map', 'list_reflections', 'reflect_now', 'create_task_from_reflection',
    'list_skill_proposals', 'dismiss_skill_proposal', 'undo_memory_auto', 'list_memory_discards', 'restore_memory_discard', 'list_skills', 'get_skill',
    'set_skill_flags', 'remove_skill', 'restore_skill_version', 'undo_skill_auto', 'preview_skill_proposal', 'skill_preview', 'skill_approve', 'list_skill_sources',
    'add_skill_source', 'remove_skill_source', 'browse_skill_source', 'preview_skill_from_source', 'check_skill_update', 'run_skill', 'bridges_state', 'bridge_waits',
    'bridge_cancel', 'hermes_profiles', 'hermes_sessions', 'hermes_ask', 'grok_status', 'grok_settings_set', 'grok_set_key', 'grok_send', 'grok_replies', 'grok_read',
    'muse_status', 'muse_set_enabled', 'muse_ask',
    // the session board is organized on the PC
    'get_session_board', 'board_group_create', 'board_group_update', 'board_group_delete', 'board_group_order', 'board_items_set', 'board_propose', 'board_apply', 'board_undo', 'board_offer_later',
  ];
  /** Replies to the connection's own requests, not pushes. */
  const REPLIES = ['hello', 'response', 'error_response'];
  const NEVER_PUSHED = [
    'event', 'brain_tool', 'paired_client', 'memory_update', 'memory_proposal', 'memory_proposal_resolved', 'autonomy_update', 'rule_suggestion', 'vault_update',
    'reflection_update', 'memory_auto_saved', 'memory_discarded', 'skill_auto_created', 'skill_update', 'monitor_notice', 'git_proposal', 'open_screen', 'bridge_wait', 'grok_reply',
    'session_board_update',
  ];

  it('each ClientMessage type is either allowed to the phone or forbidden to it', () => {
    const types = ClientMessage.options.map((o) => o.shape.type.value);
    expect([...REMOTE_ALLOWED, ...FORBIDDEN_MESSAGES].sort()).toEqual([...types].sort());
  });

  it('each ServerMessage type is a push the phone gets, one it never gets, or a reply', () => {
    const types = ServerMessage.options.map((o) => o.shape.type.value);
    expect([...REMOTE_PUSHES, ...NEVER_PUSHED, ...REPLIES].sort()).toEqual([...types].sort());
  });
});

describe('the credential', () => {
  it('opening again or closing kills the old one and its connections; only control may do either', async () => {
    const t = await boot();
    const hello = await t.phone.waitFor((m) => m.type === 'hello');
    expect(hello).toMatchObject({ capability: 'remote' });
    for (const type of ['remote_access_open', 'remote_access_close', 'get_remote_risk'] as const) await expect(t.phone.request({ type })).rejects.toThrow('forbidden');
    await expect(t.phone.request({ type: 'set_remote_risk', on: true })).rejects.toThrow('forbidden');
    const reader = await t.open(t.d.readToken);
    await expect(reader.request({ type: 'remote_access_open' })).rejects.toThrow('forbidden');

    const gone = new Promise((r) => t.phone.raw.once('close', r));
    const { token } = (await t.ctl.request({ type: 'remote_access_open' })) as { token: string };
    await gone;
    await expect(connect(t.d.port, t.token)).rejects.toThrow('HTTP 401');
    const second = await t.open(token);
    const goneToo = new Promise((r) => second.raw.once('close', r));
    await t.ctl.request({ type: 'remote_access_close' });
    await goneToo;
    await expect(connect(t.d.port, token)).rejects.toThrow('HTTP 401');
  });

  it('at most 4 connections, and a smaller message budget', async () => {
    const t = await boot();
    for (let i = 0; i < 3; i++) await t.open(t.token);
    await expect(connect(t.d.port, t.token)).rejects.toThrow('HTTP 429');
    const closed = new Promise<number>((r) => t.phone.raw.once('close', r));
    for (let i = 0; i < 80; i++) t.phone.sendRaw(JSON.stringify({ type: 'health', reqId: `f${i}` }));
    expect(await closed).toBe(1008);
  });
});

describe('what the phone receives', () => {
  it('no terminal output, memory or other control-only push; no starting request of a session', async () => {
    const t = await boot();
    const s = await t.spawn('claude', 'resumo secreto');
    await t.ctl.request({ type: 'add_memory', category: 'projeto', text: 'uma memória' });
    await t.ctl.waitFor((m) => m.type === 'memory_update');
    await t.ctl.request({ type: 'set_autonomy', projectRoot: null, level: 'perguntar' });
    await t.d.manager.send(s.id, 'oi', 'user');
    await t.ctl.waitFor((m) => m.type === 'event');
    const listed = (await t.phone.request({ type: 'list_sessions' })) as SessionInfo[];
    expect(listed.map((x) => x.id)).toEqual([s.id]);
    await t.phone.waitFor((m) => m.type === 'session_update');
    expect(JSON.stringify(t.phone.messages)).not.toContain('resumo secreto');
    const pushes = t.phone.messages.filter((m) => !['hello', 'response', 'error_response'].includes(m.type));
    for (const m of pushes) expect(REMOTE_PUSHES.has(m.type), m.type).toBe(true);
  });

  it('messages of the open conversation only', async () => {
    const t = await boot();
    await t.ctl.request({ type: 'brain_say', text: 'conversa antiga' });
    await t.ctl.request({ type: 'new_conversation' });
    await t.phone.request({ type: 'brain_say', text: 'conversa nova' });
    const page = JSON.stringify(await t.phone.request({ type: 'list_messages' }));
    expect(page).toContain('conversa nova');
    expect(page).not.toContain('conversa antiga');
    expect(page).not.toContain('resumo');
  });
});

describe('a rotated conversation', () => {
  it('reaches the phone without its summary', () => {
    const closed = { id: 'c1', startedAt: 1, endedAt: 2, endReason: 'manual' as const, summary: 'resumo secreto' };
    const push = remotePush({ type: 'conversation_update', change: { kind: 'rotated', closed } });
    expect(JSON.stringify(push)).not.toContain('resumo secreto');
    expect(push).toBeDefined();
  });
});

describe('brain_say from the phone', () => {
  it("is 'remote' whatever it claims, and never confirms nor refuses anything", async () => {
    const t = await boot();
    const s = await t.spawn('shell'); // the brain always asks before writing to a shell
    t.idle(s);
    await t.phone.request({ type: 'brain_say', text: 'oi', origin: 'typed', routines: [{ id: 'r1', phrase: 'oi' }], skipRouter: true });
    expect(t.brains[0]!.saidRaw.at(-1)).toMatch(/^\[sistema Jarbas: canal texto \(celular\)/);
    const result = brainTool(t.brains[0]!, 'send_to_session', { sessionId: s.id, text: 'rode os testes' });
    const push = await t.phone.waitFor((m) => m.type === 'brain_request');
    const request = (push as { request: BrainRequest }).request;
    const before = t.brains[0]!.said.length;
    for (const text of [`confirmo ${request.number}`, `recuso ${request.number}`, `confirmo ${request.number} destrutivo`, 'sim', 'não', 'permite', 'Autorizo o pedido 1']) {
      for (const origin of ['typed', 'voice', undefined] as const) {
        expect(await t.phone.request({ type: 'brain_say', text, ...(origin ? { origin } : {}) }), text).toEqual({ notice: REMOTE_BY_BUTTON });
      }
    }
    expect(t.brains[0]!.said).toHaveLength(before);
    expect(await t.phone.request({ type: 'list_brain_requests' })).toHaveLength(1);
    expect(t.sent(s.id)).toEqual([]);
    await t.phone.request({ type: 'brain_confirm', requestId: request.id, approve: false });
    await result;
  });

  it('refuses a long text and control characters', async () => {
    const t = await boot();
    await expect(t.phone.request({ type: 'brain_say', text: 'a'.repeat(REMOTE_TEXT_MAX + 1) })).rejects.toThrow(REMOTE_TOO_LONG);
    await expect(t.phone.request({ type: 'brain_say', text: 'oi\u001b[2J' })).rejects.toThrow(REMOTE_BAD_TEXT);
    expect(t.brains).toHaveLength(0);
  });
});

describe('permission cards from the phone', () => {
  it('once and deny only, never a rule, never counted towards the offer', async () => {
    const t = await boot();
    const s = await t.spawn('claude');
    for (let i = 0; i < 4; i++) {
      const { decision, card } = await t.ask(s, 'Bash', { command: 'pnpm test' });
      for (const always of ['always_exact', 'always_prefix'] as const) {
        await expect(t.phone.request({ type: 'answer_permission_card', requestId: card.id, decision: always })).rejects.toThrow(REMOTE_PC_ONLY);
      }
      await t.phone.request({ type: 'answer_permission_card', requestId: card.id, decision: 'once' });
      expect((await decision).decision).toBe('allow');
    }
    expect(await t.ctl.request({ type: 'get_rules', projectRoot: t.project })).toEqual({ allowCommands: [], learned: [] });
    expect(t.d.audit.list().map((a) => a.action)).not.toContain('rule_suggested');
  });

  it('a card with risk needs the switch; outside the project, the agent config and unreadable stay on the PC', async () => {
    const t = await boot();
    const s = await t.spawn('claude');
    const answer = async (tool: string, input: Record<string, unknown>, allowed: boolean) => {
      const { decision, card } = await t.ask(s, tool, input);
      const once = t.phone.request({ type: 'answer_permission_card', requestId: card.id, decision: 'once' });
      if (allowed) {
        await once;
        expect((await decision).decision, JSON.stringify(input)).toBe('allow');
      } else {
        await expect(once, JSON.stringify(input)).rejects.toThrow(REMOTE_PC_ONLY);
        await t.phone.request({ type: 'answer_permission_card', requestId: card.id, decision: 'deny' });
        expect((await decision).decision).toBe('deny');
      }
    };
    await answer('Bash', { command: 'rm -rf src' }, false);
    await answer('mcp__loja__apagar_pedido', {}, false);
    await t.risk(true);
    await answer('Bash', { command: 'rm -rf src' }, true);
    await answer('mcp__loja__apagar_pedido', {}, true);
    await answer('Bash', { command: 'rm -rf ../fora' }, false);
    await answer('Bash', { command: 'rm -rf .claude' }, false);
    // an option the phone does not show is decided on the PC, whatever the command
    await answer('Bash', { command: 'npm test', dangerouslyDisableSandbox: true }, false);
    await answer('Bash', { command: 'npm test', description: 'testes', timeout: 60000 }, true);
    await answer('Bash', { command: 'iex $env:X' }, false);
    await answer('Write', { file_path: path.join(t.project, '.claude', 'settings.json'), content: '{}' }, false);
    await answer('Write', { file_path: path.join(t.project, '..', 'fora.txt'), content: 'x' }, false);
    await answer('Read', { file_path: path.join(t.project, '..', 'fora.txt') }, false);
  });
});

describe('brain requests from the phone', () => {
  it('a request with risk is approved only with the switch on; refusing always works', async () => {
    const t = await boot();
    const s = await t.spawn('shell'); // the brain always asks before writing to a shell
    await t.phone.request({ type: 'brain_say', text: 'oi' });
    const request = async (text: string) => {
      const before = t.phone.messages.filter((m) => m.type === 'brain_request').length;
      t.idle(s);
      const result = brainTool(t.brains[0]!, 'send_to_session', { sessionId: s.id, text });
      await vi.waitFor(() => expect(t.phone.messages.filter((m) => m.type === 'brain_request')).toHaveLength(before + 1));
      const [r] = (await t.phone.request({ type: 'list_brain_requests' })) as BrainRequest[];
      return { result, id: r!.id, risk: r!.risk };
    };
    const a = await request('rm -rf src');
    expect(a.risk?.kind).toBe('destructive');
    await expect(t.phone.request({ type: 'brain_confirm', requestId: a.id, approve: true })).rejects.toThrow(REMOTE_PC_ONLY);
    await t.phone.request({ type: 'brain_confirm', requestId: a.id, approve: false });
    await a.result;
    expect(t.sent(s.id)).toEqual([]);
    await t.risk(true);
    const b = await request('rm -rf .claude');
    await expect(t.phone.request({ type: 'brain_confirm', requestId: b.id, approve: true })).rejects.toThrow(REMOTE_PC_ONLY);
    await t.phone.request({ type: 'brain_confirm', requestId: b.id, approve: false });
    await b.result;
    const u = await request('iex $env:X');
    expect(u.risk?.kind).toBe('unparseable');
    await expect(t.phone.request({ type: 'brain_confirm', requestId: u.id, approve: true })).rejects.toThrow(REMOTE_PC_ONLY);
    await t.phone.request({ type: 'brain_confirm', requestId: u.id, approve: false });
    await u.result;
    const c = await request('rm -rf src');
    await t.phone.request({ type: 'brain_confirm', requestId: c.id, approve: true });
    await c.result;
    expect(t.sent(s.id)).toEqual(['rm -rf src']);
  });
});

describe('typing from the phone', () => {
  it('only a live agent session, one plain line', async () => {
    const t = await boot();
    const shell = await t.spawn('shell');
    const hermes = await t.spawn('hermes');
    const s = await t.spawn('claude');
    for (const x of [shell, hermes]) await expect(t.phone.request({ type: 'send_input', sessionId: x.id, text: 'dir' })).rejects.toThrow(REMOTE_NOT_AGENT);
    for (const text of ['um\ndois', 'um\r', '\u0003', 'x\u001b[A', '!rm -rf .', ' /permissions', '# lembre disto', '&  faça', 'a'.repeat(REMOTE_TEXT_MAX + 1), '   ']) {
      await expect(t.phone.request({ type: 'send_input', sessionId: s.id, text }), JSON.stringify(text)).rejects.toThrow(REMOTE_BAD_TEXT);
    }
    await expect(t.phone.request({ type: 'send_keys', sessionId: s.id, data: '\r' })).rejects.toThrow('forbidden');
    t.idle(s);
    await t.phone.request({ type: 'send_input', sessionId: s.id, text: '  rode os testes ' });
    expect(t.sent(s.id)).toEqual(['rode os testes']);
    expect(t.sent(shell.id)).toEqual([]);
    const rows = t.d.audit.list().filter((a) => a.action === 'send_input' || a.action === 'remote_send_input');
    expect(JSON.stringify(rows)).not.toContain('rode os testes');
    await t.phone.request({ type: 'stop_session', sessionId: s.id });
    await expect(t.phone.request({ type: 'send_input', sessionId: s.id, text: 'oi' })).rejects.toThrow(REMOTE_NOT_AGENT);
  });

  it('refused with no finished turn: a fresh session, a Codex whose hooks never ran', async () => {
    const t = await boot();
    for (const preset of ['claude', 'codex', 'antigravity']) {
      const s = await t.spawn(preset);
      await expect(t.phone.request({ type: 'send_input', sessionId: s.id, text: '1' }), preset).rejects.toThrow(REMOTE_WAITING);
      expect(t.sent(s.id)).toEqual([]);
    }
  });

  it('one line per finished turn: anything that begins after the Stop closes it again', async () => {
    const t = await boot();
    const s = await t.spawn('claude');
    const type = () => t.phone.request({ type: 'send_input', sessionId: s.id, text: 'oi' });
    const tool = { tool_name: 'Read', tool_input: { file_path: path.join(t.project, 'a.txt') }, cwd: t.project };
    const begins: Record<string, () => unknown> = {
      'a prompt typed on the PC': () => t.d.manager.hookUserPromptSubmit(s.id, { hook_event_name: 'UserPromptSubmit' }),
      'a tool asked': () => t.d.manager.hookPreToolUse(s.id, { ...tool, hook_event_name: 'PreToolUse' }),
      'a tool ran': () => t.d.manager.hookPostToolUse(s.id, { ...tool, hook_event_name: 'PostToolUse' }),
      'a tool failed': () => t.d.manager.hookPostToolUseFailure(s.id, { ...tool, hook_event_name: 'PostToolUseFailure' }),
      'a batch ended': () => t.d.manager.hookPostToolBatch(s.id, { hook_event_name: 'PostToolBatch' }),
      'a message sent': () => t.d.manager.send(s.id, 'outra', 'user'),
      'a menu typed on the PC': () => t.d.manager.sendKeys(s.id, '/model', 'user'),
      'the adapter asking': () => t.factory.created.find((a) => a.info.id === s.id)!.emit({ type: 'permission_request', request: { id: 'p1', tool: 'Read', input: {}, summary: 'Read' } }),
    };
    for (const [what, begin] of Object.entries(begins)) {
      t.idle(s);
      await begin();
      await expect(type(), what).rejects.toThrow(REMOTE_WAITING);
    }
    // the reports the desktop's terminal writes by itself (focus, cursor position) begin nothing
    t.idle(s);
    await t.d.manager.sendKeys(s.id, '\u001b[I', 'user');
    await t.d.manager.sendKeys(s.id, '\u001b[O\u001b[12;3R', 'user');
    await type();
    await expect(type(), 'the line itself began a turn').rejects.toThrow(REMOTE_WAITING);
  });

  it('a screen that opens after the Stop with no hook (Codex hook review) refuses', async () => {
    const t = await boot();
    const s = await t.spawn('codex');
    t.idle(s);
    t.factory.created.find((a) => a.info.id === s.id)!.emit({ type: 'output', stream: 'stdout', text: 'Hooks need review' });
    await expect(t.phone.request({ type: 'send_input', sessionId: s.id, text: '1' })).rejects.toThrow(REMOTE_WAITING);
  });

  it('refused while a card is open, even if a Stop arrives meanwhile', async () => {
    const t = await boot();
    const s = await t.spawn('claude');
    const type = () => t.phone.request({ type: 'send_input', sessionId: s.id, text: '1' });
    const open = await t.ask(s, 'Bash', { command: 'pnpm test' });
    t.idle(s);
    await expect(type()).rejects.toThrow(REMOTE_WAITING);
    await t.phone.request({ type: 'answer_permission_card', requestId: open.card.id, decision: 'deny' });
    await open.decision;
  });

  it('a question on screen refuses; cancelled with Esc, it recovers at the next finished turn', async () => {
    const t = await boot();
    const s = await t.spawn('claude');
    const type = () => t.phone.request({ type: 'send_input', sessionId: s.id, text: '1' });
    t.idle(s);
    const q = await t.ask(s, 'AskUserQuestion', { questions: [] });
    await t.ctl.request({ type: 'answer_permission_card', requestId: q.card.id, decision: 'once' });
    await q.decision;
    await expect(type()).rejects.toThrow(REMOTE_WAITING);
    await t.d.manager.sendKeys(s.id, '\u001b', 'user');
    await expect(type()).rejects.toThrow(REMOTE_WAITING);
    t.idle(s);
    await type();
    expect(t.sent(s.id)).toEqual(['1']);
  });
});

describe('tasks from the phone', () => {
  it('a title and nothing else', async () => {
    const t = await boot();
    await expect(t.phone.request({ type: 'create_task', title: 'x', notes: ['n'] })).rejects.toThrow('forbidden');
    await expect(t.phone.request({ type: 'create_task', title: 'x', projectRoot: t.project })).rejects.toThrow('forbidden');
    await expect(t.phone.request({ type: 'create_task', title: 'x\ny' })).rejects.toThrow(REMOTE_BAD_TEXT);
    const task = (await t.phone.request({ type: 'create_task', title: 'comprar café' })) as Task;
    expect(((await t.phone.request({ type: 'list_tasks', includeArchived: true })) as Task[]).map((x) => x.id)).toEqual([task.id]);
    expect(JSON.stringify(t.d.audit.list())).not.toContain('comprar café');
  });
});

type PhoneCard = PermissionCard;

describe('what the phone sees before approving', () => {
  const cards = async (c: TestClient) => (await c.request({ type: 'list_permission_cards' })) as PhoneCard[];
  const pushedCards = (c: TestClient) => c.messages.filter((m) => m.type === 'permission_card').map((m) => (m as { card: PhoneCard }).card);

  it('the whole command, listed and pushed, to the phone only', async () => {
    const t = await boot();
    const s = await t.spawn('claude');
    const command = `echo ${'a'.repeat(1500)} fim`;
    const { card, decision } = await t.ask(s, 'Bash', { command });
    expect(card.summary).toHaveLength(1000);
    expect(card.phone).toEqual({ mayApprove: true, body: command, truncated: false });
    expect(pushedCards(t.phone)[0]!.phone).toEqual(card.phone);
    expect((await cards(t.ctl))[0]!.phone).toBeUndefined();
    expect(pushedCards(t.ctl)[0]!.phone).toBeUndefined();
    await t.phone.request({ type: 'answer_permission_card', requestId: card.id, decision: 'once' });
    await decision;
  });

  it('a body too long to show whole cannot be approved', async () => {
    const t = await boot();
    const s = await t.spawn('claude');
    await t.risk(true);
    // with the switch on, nothing but its length keeps this one from being approved
    const { card, decision } = await t.ask(s, 'mcp__loja__enviar', { texto: 'a'.repeat(9000) });
    expect(card.phone).toMatchObject({ mayApprove: false, truncated: true });
    expect(card.phone!.body).toHaveLength(8000);
    await expect(t.phone.request({ type: 'answer_permission_card', requestId: card.id, decision: 'once' })).rejects.toThrow(REMOTE_PC_ONLY);
    await t.phone.request({ type: 'answer_permission_card', requestId: card.id, decision: 'deny' });
    expect((await decision).decision).toBe('deny');
  });

  it('turning the risk switch pushes the cards again to the phone, with the new verdict', async () => {
    const t = await boot();
    const s = await t.spawn('claude');
    const { card, decision } = await t.ask(s, 'Bash', { command: 'rm -rf src' });
    expect(card.phone!.mayApprove).toBe(false);
    await t.risk(true);
    await vi.waitFor(() => expect(pushedCards(t.phone).at(-1)!.phone!.mayApprove).toBe(true));
    await t.risk(false);
    await vi.waitFor(() => expect(pushedCards(t.phone).at(-1)!.phone!.mayApprove).toBe(false));
    expect(pushedCards(t.ctl)).toHaveLength(1);
    await t.phone.request({ type: 'answer_permission_card', requestId: card.id, decision: 'deny' });
    await decision;
  });

  /** A request of the brain as the phone receives it. */
  async function brainRequest(t: Awaited<ReturnType<typeof boot>>, name: string, args: Record<string, unknown>) {
    const result = brainTool(t.brains[0]!, name, args);
    const [request] = await vi.waitFor(async () => {
      const list = (await t.phone.request({ type: 'list_brain_requests' })) as BrainRequest[];
      expect(list).toHaveLength(1);
      return list;
    });
    const confirm = (approve: boolean) => t.phone.request({ type: 'brain_confirm', requestId: request!.id, approve });
    return { result, request: request!, confirm };
  }
  async function refusedOnThePhone(t: Awaited<ReturnType<typeof boot>>, name: string, args: Record<string, unknown>, action: string) {
    const r = await brainRequest(t, name, args);
    expect(r.request.action).toBe(action);
    expect(r.request.phone!.mayApprove).toBe(false);
    await expect(r.confirm(true)).rejects.toThrow(REMOTE_PC_ONLY);
    await r.confirm(false);
    await r.result;
  }

  it('a new connection and a command with risk are never approved there, switch or not', async () => {
    const t = await boot();
    await t.risk(true);
    await t.phone.request({ type: 'brain_say', text: 'oi' });
    await refusedOnThePhone(t, 'propor_conexao', { nome: 'casa', comando: 'node', args: [] }, 'connect_mcp');
    await refusedOnThePhone(t, 'executar_comando', { comando: 'Remove-Item -Recurse nao-existe-jarbas', pasta: t.project }, 'run_command');
  });

  it('an address the request had to cut is not approved there', async () => {
    const t = await boot();
    await t.phone.request({ type: 'brain_say', text: 'oi' });
    // http asks first; this daemon has no PC port, so nothing is ever opened
    const r = await brainRequest(t, 'abrir_link', { url: `http://exemplo.invalid/${'a'.repeat(400)}` });
    expect(r.request.action).toBe('open_link');
    expect(r.request.phone).toMatchObject({ mayApprove: false, truncated: true });
    await r.confirm(false);
    await r.result;
  });

  it('turning the risk switch pushes the open requests again too', async () => {
    const t = await boot();
    const s = await t.spawn('shell');
    await t.phone.request({ type: 'brain_say', text: 'oi' });
    t.idle(s);
    const r = await brainRequest(t, 'send_to_session', { sessionId: s.id, text: 'rm -rf src' });
    const pushed = () => t.phone.messages.filter((m) => m.type === 'brain_request').map((m) => (m as { request: BrainRequest }).request.phone!.mayApprove);
    expect(pushed()).toEqual([false]);
    await t.risk(true);
    await vi.waitFor(() => expect(pushed()).toEqual([false, true]));
    await r.confirm(false);
    await r.result;
  });

  it("a tool's input is shown whole, and past the limit it is not approved", async () => {
    const t = await boot();
    await t.ctl.request({ type: 'mcp_add', server: { name: 'spotify', transport: 'stdio', command: process.execPath, args: ['x.js'], envNames: [] } });
    await t.ctl.request({ type: 'mcp_update', id: 'spotify', patch: { enabled: true } });
    await t.phone.request({ type: 'brain_say', text: 'oi' });
    const ask = (q: string) => ['aprovar_ferramenta', { tool_name: 'mcp__ext-spotify__play_track', input: { q } }] as const;
    const short = `${'a'.repeat(900)}-fim`;
    const r = await brainRequest(t, ...ask(short));
    expect(r.request.summary).not.toContain('-fim');
    expect(r.request.phone).toMatchObject({ mayApprove: true, truncated: false });
    expect(r.request.phone!.body).toContain(short);
    expect(((await t.ctl.request({ type: 'list_brain_requests' })) as BrainRequest[])[0]!.phone).toBeUndefined();
    await r.confirm(true);
    await r.result;
    const long = await brainRequest(t, ...ask('a'.repeat(9000)));
    expect(long.request.phone).toMatchObject({ mayApprove: false, truncated: true });
    await expect(long.confirm(true)).rejects.toThrow(REMOTE_PC_ONLY);
    await long.confirm(false);
    await long.result;
  });
});

describe('a credential that dies mid-request', () => {
  it('closed while the router is judging: the message never reaches the brain', async () => {
    let judging = false;
    let release = () => {};
    const t = await boot({
      fetch: (async () => {
        judging = true;
        await new Promise<void>((r) => (release = r));
        return new Response('', { status: 500 }); // the router gives up: the message would go on to the brain
      }) as unknown as typeof fetch,
    });
    await t.ctl.request({ type: 'brain_set_key', provider: 'openrouter', value: 'sk-or-test-0000000000000000' });
    await t.ctl.request({ type: 'set_router_settings', enabled: true });
    t.phone.request({ type: 'brain_say', text: 'apague tudo' }).catch(() => {});
    await vi.waitFor(() => expect(judging).toBe(true));
    await t.ctl.request({ type: 'remote_access_close' });
    release();
    await new Promise((r) => setTimeout(r, 300));
    expect(t.brains.flatMap((b) => b.said)).toEqual([]);
  });
});
