import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { ClientMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { readRuntimeFile } from '../src/runtime-file';
import { PAIRED_ALERT, PAIR_INVALID, PAIR_LOCKED } from '../src/pairing';
import { REMOTE_ALLOWED } from '../src/remote-access';
import { BRAIN_UNAVAILABLE, READ_ALLOWED, isControlOnlyPush } from '../src/server';
import { type ClientRequest, connect } from './helpers/client';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function boot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-cap-'));
  dirs.push(base);
  const project = path.join(base, 'proj');
  fs.mkdirSync(project);
  const notifications: { title: string; body: string }[] = [];
  const factory = new FakeAdapterFactory({ echo: true });
  const d = await startDaemon({
    dataDir: path.join(base, 'data'),
    factories: { pty: factory },
    // never a real OS notification in tests
    notify: async (n) => {
      notifications.push(n);
    },
  });
  daemons.push(d);
  /** The 6-digit code from the last notification (the only place it is ever shown). */
  const lastCode = () => /(\d{3}) (\d{3})/.exec(notifications.at(-1)?.body ?? '')!.slice(1).join('');
  return { d, base, project, factory, notifications, lastCode, dataDir: path.join(base, 'data') };
}

/** Pairs through the read token and returns the new control token. */
async function pair(d: RunningDaemon, lastCode: () => string): Promise<string> {
  const reader = await connect(d.port, d.readToken);
  await reader.request({ type: 'pair_request' });
  const { controlToken } = (await reader.request({ type: 'pair_confirm', code: lastCode() })) as { controlToken: string };
  reader.close();
  return controlToken;
}

describe('capability tiers', () => {
  it('never writes a control token (initial or issued by pairing) to disk', async () => {
    const { d, dataDir, lastCode } = await boot();
    const paired = await pair(d, lastCode);
    const runtime = readRuntimeFile(dataDir)!;
    expect(runtime.readToken).toBe(d.readToken);
    const everything = fs.readdirSync(dataDir, { recursive: true }) as string[];
    for (const rel of everything) {
      const full = path.join(dataDir, rel);
      if (!fs.statSync(full).isFile()) continue;
      const bytes = fs.readFileSync(full);
      expect(bytes.includes(d.controlToken)).toBe(false);
      expect(bytes.includes(paired)).toBe(false);
    }
  });

  it('pairing: the code from the OS notification yields a token that works as control on the WebSocket', async () => {
    const { d, project, notifications, lastCode } = await boot();
    const reader = await connect(d.port, d.readToken);
    const { expiresAt } = (await reader.request({ type: 'pair_request' })) as { expiresAt: number };
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(notifications).toHaveLength(1);
    // the code never travels on the wire: only in the notification
    expect(JSON.stringify(reader.messages)).not.toContain(lastCode());
    const { controlToken } = (await reader.request({ type: 'pair_confirm', code: lastCode() })) as { controlToken: string };
    expect(controlToken).not.toBe(d.controlToken);
    expect(controlToken).not.toBe(d.readToken);
    const ctl = await connect(d.port, controlToken);
    expect(await ctl.waitFor((m) => m.type === 'hello')).toMatchObject({ capability: 'control', protocolVersion: 9 });
    const s = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: project, title: 't' } })) as { id: string };
    expect(s.id).toBeTruthy();
    const actions = d.audit.list().map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['pair_request', 'pair_success']));
    reader.close();
    ctl.close();
  });

  it('pairing success: OS alert + control-only paired_client push (read clients do not get it)', async () => {
    const { d, notifications, lastCode } = await boot();
    const ctl = await connect(d.port, d.controlToken);
    const watcher = await connect(d.port, d.readToken);
    const reader = await connect(d.port, d.readToken);
    await ctl.waitFor((m) => m.type === 'hello');
    await watcher.waitFor((m) => m.type === 'hello');
    await reader.request({ type: 'pair_request' });
    const before = Date.now();
    await reader.request({ type: 'pair_confirm', code: lastCode() });
    const push = (await ctl.waitFor((m) => m.type === 'paired_client')) as { type: 'paired_client'; at: number };
    expect(push.at).toBeGreaterThanOrEqual(before - 1000);
    expect(push.at).toBeLessThanOrEqual(Date.now());
    expect(notifications.at(-1)!.body).toBe(PAIRED_ALERT);
    await new Promise((r) => setTimeout(r, 100));
    expect(watcher.messages.some((m) => m.type === 'paired_client')).toBe(false);
    expect(reader.messages.some((m) => m.type === 'paired_client')).toBe(false);
    for (const c of [ctl, watcher, reader]) c.close();
  });

  it('pairing: a burst of 400 parallel pair_request over the read token shows one notification', async () => {
    const { d, notifications } = await boot();
    const reader = await connect(d.port, d.readToken);
    // below the connection's message budget (500): a bigger flood is closed by the server before any pairing logic runs
    const results = (await Promise.all(Array.from({ length: 400 }, () => reader.request({ type: 'pair_request' })))) as { expiresAt: number }[];
    expect(notifications).toHaveLength(1);
    expect(new Set(results.map((r) => r.expiresAt)).size).toBe(1);
    reader.close();
  });

  it('pairing: 5 wrong codes lock it (uniform error before that), even for the right code', async () => {
    const { d, lastCode } = await boot();
    const reader = await connect(d.port, d.readToken);
    await reader.request({ type: 'pair_request' });
    const wrong = lastCode() === '000000' ? '000001' : '000000';
    for (let i = 0; i < 4; i++) await expect(reader.request({ type: 'pair_confirm', code: wrong })).rejects.toThrow(PAIR_INVALID);
    await expect(reader.request({ type: 'pair_confirm', code: wrong })).rejects.toThrow(PAIR_LOCKED);
    await expect(reader.request({ type: 'pair_confirm', code: lastCode() })).rejects.toThrow(PAIR_LOCKED);
    await expect(reader.request({ type: 'pair_request' })).rejects.toThrow(PAIR_LOCKED);
    expect(d.audit.list().map((a) => a.action)).toContain('pair_locked');
    reader.close();
  });

  it('resize_session reaches the adapter with control and is denied to read', async () => {
    const { d, project, factory } = await boot();
    const ctl = await connect(d.port, d.controlToken);
    const s = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: project, title: 't' } })) as { id: string };
    await ctl.request({ type: 'resize_session', sessionId: s.id, cols: 120, rows: 40 });
    expect(factory.created.at(-1)!.resizes).toEqual([{ cols: 120, rows: 40 }]);
    const reader = await connect(d.port, d.readToken);
    await expect(reader.request({ type: 'resize_session', sessionId: s.id, cols: 100, rows: 30 })).rejects.toThrow('forbidden');
    await expect(ctl.request({ type: 'resize_session', sessionId: s.id, cols: 9, rows: 30 })).rejects.toThrow('invalid message');
    await expect(ctl.request({ type: 'resize_session', sessionId: 'nope', cols: 100, rows: 30 })).rejects.toThrow();
    expect(factory.created.at(-1)!.resizes).toHaveLength(1);
    reader.close();
    ctl.close();
  });

  it('lets the read token observe but not act', async () => {
    const { d, project } = await boot();
    const reader = await connect(d.port, d.readToken);
    const hello = await reader.waitFor((m) => m.type === 'hello');
    expect(hello).toMatchObject({ capability: 'read', protocolVersion: 9 });
    expect(await reader.request({ type: 'list_sessions' })).toEqual([]);
    await expect(reader.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: project, title: 't' } })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'respond_permission', sessionId: 'x', requestId: 'y', decision: { behavior: 'allow' } })).rejects.toThrow('forbidden');
    await expect(reader.request({ type: 'shutdown' })).rejects.toThrow('forbidden');
    reader.close();
  });

  it('lets the control token act, register projects and manage rules', async () => {
    const { d, project } = await boot();
    const ctl = await connect(d.port, d.controlToken);
    expect(await ctl.waitFor((m) => m.type === 'hello')).toMatchObject({ capability: 'control' });
    const p = (await ctl.request({ type: 'register_project', root: project, name: 'Proj' })) as { name: string; displayRoot: string };
    expect(p.name).toBe('Proj');
    expect(p.displayRoot).toBe(path.resolve(project));
    expect(await ctl.request({ type: 'list_projects' })).toEqual([p]);
    await ctl.request({ type: 'set_rules', projectRoot: project, allowCommands: ['pnpm test'] });
    expect(await ctl.request({ type: 'get_rules', projectRoot: project })).toEqual({ allowCommands: ['pnpm test'], learned: [] });
    const page = (await ctl.request({ type: 'replay', sinceSeq: 0 })) as { events: unknown[]; hasMore: boolean };
    expect(page.hasMore).toBe(false);
    ctl.close();
  });

  it('refuses to register the data dir or a filesystem root as a project', async () => {
    const { d, dataDir } = await boot();
    const ctl = await connect(d.port, d.controlToken);
    await expect(ctl.request({ type: 'register_project', root: dataDir, name: 'x' })).rejects.toThrow();
    await expect(ctl.request({ type: 'register_project', root: path.parse(dataDir).root, name: 'x' })).rejects.toThrow();
    ctl.close();
  });

  it('denies every non-read message to the read token, and allows exactly the read set', async () => {
    const { d, project } = await boot();
    const reader = await connect(d.port, d.readToken);
    await reader.waitFor((m) => m.type === 'hello');
    const samples: Record<ClientMessage['type'], ClientRequest> = {
      list_sessions: { type: 'list_sessions' },
      set_mission_approval: { type: 'set_mission_approval', projectRoot: project, enabled: true },
      set_mission_decider: { type: 'set_mission_decider', decider: null },
      set_voice_risk: { type: 'set_voice_risk', enabled: true },
      voice_card_answer: { type: 'voice_card_answer', number: 1, yes: true, form: 'bound' },
      spawn_session: { type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: project, title: 't' } },
      send_input: { type: 'send_input', sessionId: 'x', text: 'hi' },
      send_keys: { type: 'send_keys', sessionId: 'x', data: 'hi' },
      stop_session: { type: 'stop_session', sessionId: 'x' },
      remove_worktree: { type: 'remove_worktree', sessionId: 'x' },
      reopen_session: { type: 'reopen_session', sessionId: 'x' },
      git_status: { type: 'git_status', sessionId: 'x' },
      git_diff: { type: 'git_diff', sessionId: 'x' },
      git_draft_message: { type: 'git_draft_message', sessionId: 'x' },
      git_commit: { type: 'git_commit', sessionId: 'x', message: 'm' },
      git_push: { type: 'git_push', sessionId: 'x' },
      git_pr: { type: 'git_pr', sessionId: 'x', title: 't', body: 'b' },
      respond_permission: { type: 'respond_permission', sessionId: 'x', requestId: 'y', decision: { behavior: 'allow' } },
      replay: { type: 'replay', sinceSeq: 0 },
      health: { type: 'health' },
      list_projects: { type: 'list_projects' },
      register_project: { type: 'register_project', root: project, name: 'p' },
      remove_project: { type: 'remove_project', root: project },
      get_rules: { type: 'get_rules', projectRoot: project },
      set_rules: { type: 'set_rules', projectRoot: project, allowCommands: ['rm -rf /'] },
      shutdown: { type: 'shutdown' },
      brain_say: { type: 'brain_say', text: 'oi' },
      brain_stop: { type: 'brain_stop' },
      brain_confirm: { type: 'brain_confirm', requestId: 'y', approve: true },
      list_brain_requests: { type: 'list_brain_requests' },
      brain_reset: { type: 'brain_reset' },
      resize_session: { type: 'resize_session', sessionId: 'x', cols: 80, rows: 24 },
      pair_request: { type: 'pair_request' },
      pair_confirm: { type: 'pair_confirm', code: '123456' },
      list_messages: { type: 'list_messages' },
      search_messages: { type: 'search_messages', query: 'x' },
      delete_conversation: { type: 'delete_conversation', id: 'c' },
      delete_all_history: { type: 'delete_all_history' },
      new_conversation: { type: 'new_conversation' },
      list_memories: { type: 'list_memories' },
      add_memory: { type: 'add_memory', category: 'fato', text: 'x' },
      update_memory: { type: 'update_memory', id: 1, text: 'x' },
      delete_memory: { type: 'delete_memory', id: 1 },
      list_memory_proposals: { type: 'list_memory_proposals' },
      resolve_memory_proposal: { type: 'resolve_memory_proposal', id: 1, approve: true },
      get_soul: { type: 'get_soul' },
      set_soul: { type: 'set_soul', text: 'x' },
      list_tasks: { type: 'list_tasks' },
      get_task: { type: 'get_task', id: 1 },
      create_task: { type: 'create_task', title: 'x' },
      update_task: { type: 'update_task', id: 1, status: 'concluida' },
      archive_task: { type: 'archive_task', id: 1, archived: true },
      delete_task: { type: 'delete_task', id: 1 },
      add_task_note: { type: 'add_task_note', id: 1, text: 'x' },
      link_session: { type: 'link_session', taskId: 1, sessionId: 'x' },
      unlink_session: { type: 'unlink_session', taskId: 1, sessionId: 'x' },
      export_obsidian: { type: 'export_obsidian', folder: project },
      get_autonomy: { type: 'get_autonomy' },
      set_autonomy: { type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true },
      voice_event: { type: 'voice_event', event: 'wake', detail: { by: 'word' } },
      snapshot_db: { type: 'snapshot_db' },
      audit_event: { type: 'audit_event', event: 'backup_created', detail: { bytes: 1, files: 1, recordings: false } },
      list_external_sessions: { type: 'list_external_sessions' },
      import_session: { type: 'import_session', provider: 'claude', externalId: '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d' },
      handoff_summary: { type: 'handoff_summary', provider: 'claude', externalId: '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d' },
      register_chat_export: { type: 'register_chat_export', replace: true, conversations: [] },
      get_accounts: { type: 'get_accounts' },
      open_account_login: { type: 'open_account_login', provider: 'codex' },
      get_external_index: { type: 'get_external_index' },
      set_external_index: { type: 'set_external_index', mode: 'all' },
      get_session_board: { type: 'get_session_board' },
      board_group_create: { type: 'board_group_create', name: 'g', emoji: '📁' },
      board_group_update: { type: 'board_group_update', groupId: 'x', name: 'g' },
      board_group_delete: { type: 'board_group_delete', groupId: 'x' },
      board_group_order: { type: 'board_group_order', groupIds: ['x'] },
      board_items_set: { type: 'board_items_set', refs: [{ source: 'jarbas', id: 'x' }], pinned: true },
      board_propose: { type: 'board_propose', mode: 'folder' },
      board_apply: { type: 'board_apply', proposalId: 'x' },
      board_undo: { type: 'board_undo' },
      board_offer_later: { type: 'board_offer_later' },
      rename_session: { type: 'rename_session', sessionId: 'x', title: 'E-book' },
      rename_external_session: { type: 'rename_external_session', provider: 'claude', externalId: '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d', name: 'E-book' },
      answer_permission_card: { type: 'answer_permission_card', requestId: 'c1', decision: 'once' },
      list_permission_cards: { type: 'list_permission_cards' },
      remote_access_open: { type: 'remote_access_open' },
      remote_access_close: { type: 'remote_access_close' },
      set_remote_risk: { type: 'set_remote_risk', on: true },
      get_remote_risk: { type: 'get_remote_risk' },
      remove_learned_rule: { type: 'remove_learned_rule', projectRoot: '/p', ruleId: 'abc' },
      answer_rule_suggestion: { type: 'answer_rule_suggestion', suggestionId: 's', accept: true },
      get_permission_style: { type: 'get_permission_style' },
      set_permission_style: { type: 'set_permission_style', style: 'auto' },
      get_brain_model: { type: 'get_brain_model' },
      set_brain_model: { type: 'set_brain_model', model: 'haiku' },
      get_brain_settings: { type: 'get_brain_settings' },
      set_brain_settings: { type: 'set_brain_settings', provider: 'openai' },
      brain_set_key: { type: 'brain_set_key', provider: 'openai', value: 'sk-test' },
      brain_test: { type: 'brain_test', provider: 'openai' },
      get_router_settings: { type: 'get_router_settings' },
      set_router_settings: { type: 'set_router_settings', enabled: true },
      mcp_list: { type: 'mcp_list' },
      mcp_add: { type: 'mcp_add', server: { name: 'x', transport: 'stdio', command: '/bin/x', args: [], envNames: [] } },
      mcp_update: { type: 'mcp_update', id: 'x', patch: { enabled: true } },
      mcp_remove: { type: 'mcp_remove', id: 'x' },
      mcp_set_secret: { type: 'mcp_set_secret', id: 'x', name: 'K', value: 'v' },
      mcp_test: { type: 'mcp_test', id: 'x' },
      browser_endpoint_set: { type: 'browser_endpoint_set', url: 'http://127.0.0.1:5000/mcp', token: '0123456789abcdef0123456789abcdef' },
      get_vault_settings: { type: 'get_vault_settings' },
      set_vault_settings: { type: 'set_vault_settings', settings: { scope: 'vault' } },
      vault_status: { type: 'vault_status' },
      vault_refresh_map: { type: 'vault_refresh_map' },
      list_reflections: { type: 'list_reflections' },
      reflect_now: { type: 'reflect_now', source: { kind: 'task', id: 1 } },
      create_task_from_reflection: { type: 'create_task_from_reflection', id: 1 },
      list_skill_proposals: { type: 'list_skill_proposals' },
      dismiss_skill_proposal: { type: 'dismiss_skill_proposal', id: 1 },
      undo_memory_auto: { type: 'undo_memory_auto', proposalId: 1 },
      list_memory_discards: { type: 'list_memory_discards' },
      restore_memory_discard: { type: 'restore_memory_discard', id: 1 },
      undo_skill_auto: { type: 'undo_skill_auto', name: 'publicar-landing' },
      list_skills: { type: 'list_skills' },
      get_skill: { type: 'get_skill', name: 'eco' },
      set_skill_flags: { type: 'set_skill_flags', name: 'eco', automatica: true },
      remove_skill: { type: 'remove_skill', name: 'eco' },
      restore_skill_version: { type: 'restore_skill_version', name: 'eco', sha12: 'abcdef012345' },
      preview_skill_proposal: { type: 'preview_skill_proposal', id: 1 },
      skill_preview: { type: 'skill_preview', previewId: 'p1' },
      skill_approve: { type: 'skill_approve', previewId: 'p1', contentSha256: 'a'.repeat(64) },
      list_skill_sources: { type: 'list_skill_sources' },
      add_skill_source: { type: 'add_skill_source', source: { kind: 'github', owner: 'acme', repo: 'skills', ref: 'main' } },
      remove_skill_source: { type: 'remove_skill_source', sourceId: 1 },
      browse_skill_source: { type: 'browse_skill_source', sourceId: 1 },
      preview_skill_from_source: { type: 'preview_skill_from_source', sourceId: 1, path: 'skills/eco/SKILL.md', commitSha: 'a'.repeat(40) },
      check_skill_update: { type: 'check_skill_update', name: 'eco' },
      run_skill: { type: 'run_skill', name: 'eco', projectRoot: '/p' },
      bridges_state: { type: 'bridges_state' },
      bridge_waits: { type: 'bridge_waits' },
      bridge_cancel: { type: 'bridge_cancel', id: 'w' },
      hermes_profiles: { type: 'hermes_profiles' },
      hermes_sessions: { type: 'hermes_sessions', profile: 'default' },
      hermes_ask: { type: 'hermes_ask', profile: 'default', text: 'oi' },
      grok_status: { type: 'grok_status' },
      grok_settings_set: { type: 'grok_settings_set', patch: { enabled: true } },
      grok_set_key: { type: 'grok_set_key', value: 'k' },
      grok_send: { type: 'grok_send', text: 'oi' },
      grok_replies: { type: 'grok_replies' },
      grok_read: { type: 'grok_read', requestId: 'r' },
      muse_status: { type: 'muse_status' },
      muse_set_enabled: { type: 'muse_set_enabled', enabled: true },
      muse_ask: { type: 'muse_ask', text: 'oi' },
    };
    // Item 0: the six new messages are control-only
    for (const t of ['get_accounts', 'open_account_login', 'get_external_index', 'set_external_index', 'rename_session', 'rename_external_session'] as const) expect(READ_ALLOWED.has(t)).toBe(false);
    expect([...READ_ALLOWED].sort()).toEqual(['health', 'list_external_sessions', 'list_projects', 'list_sessions', 'pair_confirm', 'pair_request', 'replay']);
    const types = ClientMessage.options.map((o) => o.shape.type.value);
    // A new message type without a sample (or a stale sample) fails here.
    expect(Object.keys(samples).sort()).toEqual([...types].sort());
    expect(types).toContain('brain_say');
    const forbidden = types.filter((t) => !READ_ALLOWED.has(t)).map((t) => samples[t]);
    // every brain message is control-only (pending confirmations show what the brain wants to do)
    expect(forbidden.map((r) => r.type)).toEqual(
      expect.arrayContaining([
        'brain_say', 'brain_stop', 'brain_confirm', 'list_brain_requests', 'brain_reset', 'resize_session',
        'list_messages', 'search_messages', 'delete_conversation', 'delete_all_history', 'new_conversation',
        'list_memories', 'add_memory', 'update_memory', 'delete_memory', 'list_memory_proposals', 'resolve_memory_proposal',
        'get_soul', 'set_soul',
        'list_tasks', 'get_task', 'create_task', 'update_task', 'archive_task', 'delete_task', 'link_session', 'unlink_session', 'add_task_note',
        'export_obsidian', 'get_autonomy', 'set_autonomy',
        'answer_permission_card', 'list_permission_cards', 'remove_learned_rule', 'answer_rule_suggestion', 'get_permission_style', 'set_permission_style',
        'get_brain_model', 'set_brain_model', 'get_brain_settings', 'set_brain_settings', 'brain_set_key', 'brain_test',
        'get_router_settings', 'set_router_settings',
        'mcp_list', 'mcp_add', 'mcp_update', 'mcp_remove', 'mcp_set_secret', 'mcp_test', 'browser_endpoint_set',
        'voice_event',
        'snapshot_db', 'audit_event',
        'import_session', 'handoff_summary', 'register_chat_export',
        'list_skills', 'get_skill', 'set_skill_flags', 'remove_skill', 'restore_skill_version', 'preview_skill_proposal', 'skill_preview', 'skill_approve',
        'list_skill_sources', 'add_skill_source', 'remove_skill_source', 'browse_skill_source', 'preview_skill_from_source', 'check_skill_update', 'run_skill',
        'bridges_state', 'bridge_waits', 'bridge_cancel', 'hermes_profiles', 'hermes_sessions', 'hermes_ask',
        'grok_status', 'grok_settings_set', 'grok_set_key', 'grok_send', 'grok_replies', 'grok_read', 'muse_status', 'muse_set_enabled', 'muse_ask',
      ]),
    );
    for (const req of forbidden) await expect(reader.request(req), req.type).rejects.toThrow('forbidden');
    // the phone's credential: every message outside its closed list is refused too, whatever it carries
    const issuer = await connect(d.port, d.controlToken);
    const { token } = (await issuer.request({ type: 'remote_access_open' })) as { token: string };
    issuer.close();
    // a fresh connection every 50: the phone's message budget is small
    const outside = types.filter((x) => !REMOTE_ALLOWED.has(x));
    for (let i = 0; i < outside.length; i += 50) {
      const phone = await connect(d.port, token);
      for (const t of outside.slice(i, i + 50)) await expect(phone.request(samples[t]), t).rejects.toThrow('forbidden');
      phone.close();
    }
    expect(await reader.request({ type: 'list_projects' })).toEqual([]);
    expect(await reader.request({ type: 'replay', sinceSeq: 0 })).toMatchObject({ hasMore: false });
    expect(await reader.request({ type: 'health' })).toMatchObject({ protocolVersion: 9 });
    // Nothing the reader tried had any effect.
    const ctl = await connect(d.port, d.controlToken);
    expect(await ctl.request({ type: 'list_sessions' })).toEqual([]);
    await ctl.request({ type: 'register_project', root: project, name: 'p' });
    expect(await ctl.request({ type: 'get_rules', projectRoot: project })).toEqual({ allowCommands: [], learned: [] });
    expect(d.audit.list().map((a) => a.action)).not.toContain('set_rules');
    reader.close();
    ctl.close();
  });

  it('memory and conversation pushes are control-only, like the brain pushes (read gains nothing new)', () => {
    for (const t of ['memory_update', 'memory_proposal', 'memory_proposal_resolved', 'conversation_update', 'task_update', 'autonomy_update', 'brain_message', 'paired_client', 'permission_card', 'permission_card_resolved', 'rule_suggestion', 'vault_update', 'reflection_update', 'memory_auto_saved', 'skill_update', 'session_board_update'] as const) {
      expect(isControlOnlyPush(t), t).toBe(true);
    }
    for (const t of ['event', 'session_update', 'hello', 'response', 'error_response'] as const) expect(isControlOnlyPush(t), t).toBe(false);
  });

  it('skill messages: a control client gets the skill base and the (empty) list of sources; an unknown source or skill is a clear error', async () => {
    const { d } = await boot();
    const ctl = await connect(d.port, d.controlToken);
    expect(await ctl.request({ type: 'list_skills' })).toEqual([]);
    await expect(ctl.request({ type: 'skill_approve', previewId: 'p', contentSha256: 'a'.repeat(64) })).rejects.toThrow('a prévia expirou ou não existe');
    expect(await ctl.request({ type: 'list_skill_sources' })).toEqual([]);
    await expect(ctl.request({ type: 'browse_skill_source', sourceId: 1 })).rejects.toThrow('fonte desconhecida');
    ctl.close();
  });

  it('answers brain messages with a clear error while the brain is unavailable', async () => {
    const { d } = await boot();
    const ctl = await connect(d.port, d.controlToken);
    await expect(ctl.request({ type: 'brain_say', text: 'oi' })).rejects.toThrow(BRAIN_UNAVAILABLE);
    await expect(ctl.request({ type: 'brain_stop' })).rejects.toThrow(BRAIN_UNAVAILABLE);
    // Without a brain there is nothing to confirm either.
    await expect(ctl.request({ type: 'brain_confirm', requestId: 'y', approve: true })).rejects.toThrow(BRAIN_UNAVAILABLE);
    ctl.close();
  });

  it('audits project and rule changes made with the control token', async () => {
    const { d, project } = await boot();
    const ctl = await connect(d.port, d.controlToken);
    await ctl.request({ type: 'register_project', root: project, name: 'Proj' });
    await ctl.request({ type: 'set_rules', projectRoot: project, allowCommands: ['pnpm test'] });
    await ctl.request({ type: 'remove_project', root: project });
    expect(await ctl.request({ type: 'list_projects' })).toEqual([]);
    const actions = d.audit.list().filter((a) => a.actor === 'user').map((a) => a.action);
    expect(actions).toEqual(['register_project', 'set_rules', 'remove_project']);
    ctl.close();
  });

  it('forwards raw keys to the session with the control token', async () => {
    const { d, project } = await boot();
    const ctl = await connect(d.port, d.controlToken);
    const info = (await ctl.request({ type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: project, title: 't' } })) as { id: string };
    await ctl.request({ type: 'send_keys', sessionId: info.id, data: '\u0003' });
    expect(d.audit.list().find((a) => a.action === 'send_keys')).toBeDefined();
    ctl.close();
  });
});
