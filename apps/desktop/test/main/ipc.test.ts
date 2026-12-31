import { DEFAULT_VOICE_SETTINGS } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT, Layout, MainToRenderer, RENDERER_REQUEST_TYPES, RendererRequest, RendererToMain } from '../../src/shared/ipc';

describe('RendererToMain', () => {
  it('accepts every allowed request type', () => {
    const samples: unknown[] = [
      { type: 'list_sessions' },
      { type: 'list_projects' },
      { type: 'list_brain_requests' },
      { type: 'spawn_session', spec: { kind: 'pty', preset: 'shell', projectRoot: 'C:\\p', title: 't' } },
      { type: 'send_keys', sessionId: 's', data: 'x' },
      { type: 'send_input', sessionId: 's', text: 'hi' },
      { type: 'stop_session', sessionId: 's' },
      { type: 'remove_worktree', sessionId: 's' },
      { type: 'reopen_session', sessionId: 's' },
      { type: 'git_status', sessionId: 's' },
      { type: 'git_diff', sessionId: 's', paths: ['a.txt'] },
      { type: 'git_draft_message', sessionId: 's' },
      { type: 'git_commit', sessionId: 's', message: 'm', paths: ['a.txt'] },
      { type: 'git_push', sessionId: 's', cardId: 'c', direto: true },
      { type: 'git_pr', sessionId: 's', title: 't', body: 'b', draft: true, cardId: 'c' },
      { type: 'resize_session', sessionId: 's', cols: 80, rows: 24 },
      { type: 'replay', sinceSeq: 0 },
      { type: 'brain_say', text: 'oi' },
      { type: 'brain_stop' },
      { type: 'brain_reset' },
      { type: 'brain_confirm', requestId: 'r', approve: true },
      { type: 'register_project', root: 'C:\\p', name: 'p' },
      { type: 'get_rules', projectRoot: 'C:\\p' },
      { type: 'set_rules', projectRoot: 'C:\\p', allowCommands: ['npm test'] },
      { type: 'health' },
      { type: 'pair_confirm', code: '123456' },
      { type: 'list_messages' },
      { type: 'search_messages', query: 'x' },
      { type: 'delete_conversation', id: 'c1' },
      { type: 'delete_all_history' },
      { type: 'new_conversation' },
      { type: 'list_memories', includeSuperseded: true },
      { type: 'add_memory', category: 'fato', text: 'x' },
      { type: 'update_memory', id: 1, text: 'x' },
      { type: 'delete_memory', id: 1 },
      { type: 'list_memory_proposals' },
      { type: 'resolve_memory_proposal', id: 1, approve: true },
      { type: 'get_soul' },
      { type: 'set_soul', text: 'x' },
      { type: 'list_tasks', includeArchived: true },
      { type: 'get_task', id: 1 },
      { type: 'create_task', title: 'x', projectRoot: 'C:\\p' },
      { type: 'update_task', id: 1, status: 'concluida' },
      { type: 'add_task_note', id: 1, text: 'x' },
      { type: 'archive_task', id: 1, archived: true },
      { type: 'delete_task', id: 1 },
      { type: 'link_session', taskId: 1, sessionId: 's' },
      { type: 'unlink_session', taskId: 1, sessionId: 's' },
      { type: 'export_obsidian', folder: 'C:\\cofre', windows: [{ sessionId: 's', x: 0, y: 0, w: 720, h: 420 }] },
      { type: 'get_autonomy' },
      { type: 'set_autonomy', projectRoot: null, level: 'perguntar' },
      { type: 'set_mission_approval', projectRoot: 'C:\\p', enabled: true },
      { type: 'set_mission_decider', decider: { kind: 'hermes', profile: 'default' } },
      { type: 'set_voice_risk', enabled: true },
      { type: 'list_external_sessions', provider: 'claude' },
      { type: 'import_session', provider: 'claude', externalId: '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d', title: 't' },
      { type: 'handoff_summary', provider: 'claude-chat', externalId: 'c1' },
      { type: 'get_accounts', refresh: true },
      { type: 'open_account_login', provider: 'codex' },
      { type: 'get_external_index' },
      { type: 'set_external_index', mode: 'folders', folders: ['C:\\p'] },
      { type: 'rename_session', sessionId: 's', title: 'E-book' },
      { type: 'rename_external_session', provider: 'claude', externalId: '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d', name: 'Landing' },
      { type: 'answer_permission_card', requestId: 'c1', decision: 'once' },
      { type: 'list_permission_cards' },
      { type: 'remove_learned_rule', projectRoot: 'C:\\p', ruleId: 'abc' },
      { type: 'answer_rule_suggestion', suggestionId: 's1', accept: false },
      { type: 'get_permission_style' },
      { type: 'set_permission_style', style: 'balanced' },
      { type: 'get_brain_model' },
      { type: 'set_brain_model', model: 'sonnet' },
      { type: 'get_brain_settings' },
      { type: 'set_brain_settings', provider: 'custom', apiModel: { provider: 'custom', model: 'm-a' }, customUrl: 'http://127.0.0.1:11434/v1' },
      { type: 'brain_set_key', provider: 'openai', value: 'sk-test' },
      { type: 'brain_test', provider: 'openai' },
      { type: 'get_router_settings' },
      { type: 'set_router_settings', enabled: true, threshold: 0.9, quickModel: 'x/y:free', dailyCapUsd: 0.1 },
      { type: 'mcp_list' },
      { type: 'mcp_add', server: { name: 'spotify', transport: 'stdio', command: 'C:\\x\\node.exe', args: ['s.js'], envNames: ['API_TOKEN'] } },
      { type: 'mcp_update', id: 'spotify', patch: { enabled: true, allowedTools: ['list_items'] } },
      { type: 'mcp_remove', id: 'spotify' },
      { type: 'mcp_set_secret', id: 'spotify', name: 'API_TOKEN', value: 'v' },
      { type: 'mcp_test', id: 'spotify' },
      { type: 'get_vault_settings' },
      { type: 'set_vault_settings', settings: { folder: 'C:\cofre', scope: 'jarbas', memoriaAuto: 'automatica' } },
      { type: 'vault_status' },
      { type: 'vault_refresh_map' },
      { type: 'list_reflections' },
      { type: 'reflect_now', source: { kind: 'task', id: 1 } },
      { type: 'create_task_from_reflection', id: 1 },
      { type: 'list_skill_proposals' },
      { type: 'dismiss_skill_proposal', id: 1 },
      { type: 'undo_memory_auto', proposalId: 1 },
      { type: 'list_memory_discards' },
      { type: 'restore_memory_discard', id: 1 },
      { type: 'undo_skill_auto', name: 'eco' },
      { type: 'list_skills' },
      { type: 'bridge_waits' },
      { type: 'bridge_cancel', id: 'w1' },
      { type: 'get_skill', name: 'eco' },
      { type: 'set_skill_flags', name: 'eco', disponivelParaSessoes: false },
      { type: 'remove_skill', name: 'eco' },
      { type: 'restore_skill_version', name: 'eco', sha12: 'a'.repeat(12) },
      { type: 'preview_skill_proposal', id: 1, draft: { description: 'd', body: 'b' } },
      { type: 'skill_preview', previewId: 'p1' },
      { type: 'skill_approve', previewId: 'p1', contentSha256: 'a'.repeat(64) },
      { type: 'list_skill_sources' },
      { type: 'add_skill_source', source: { kind: 'github', owner: 'acme', repo: 'skills', ref: 'main' } },
      { type: 'remove_skill_source', sourceId: 1 },
      { type: 'browse_skill_source', sourceId: 1, query: 'eco' },
      { type: 'preview_skill_from_source', sourceId: 1, path: 'skills/eco/SKILL.md', commitSha: 'a'.repeat(40) },
      { type: 'check_skill_update', name: 'eco' },
      { type: 'run_skill', name: 'eco', projectRoot: 'C:\\p', args: 'resuma' },
      { type: 'bridges_state' },
      { type: 'bridge_waits' },
      { type: 'bridge_cancel', id: 'w1' },
      { type: 'hermes_profiles' },
      { type: 'hermes_sessions', profile: 'trabalho', limit: 30 },
      { type: 'hermes_ask', profile: 'trabalho', text: 'linha 1\nlinha 2', sessao: 'nova' },
      { type: 'grok_status' },
      { type: 'grok_settings_set', patch: { enabled: true, webhookUrl: 'https://bot.example/hook', callbackPort: 8765, callbackBase: null } },
      { type: 'grok_set_key', value: 'chave-de-teste' },
      { type: 'grok_send', text: 'linha 1\nlinha 2' },
      { type: 'grok_replies' },
      { type: 'grok_read', requestId: 'r1' },
      { type: 'get_session_board' },
      { type: 'board_group_create', name: 'Loja', emoji: '🛍️' },
      { type: 'board_group_update', groupId: 'g1', collapsed: true },
      { type: 'board_group_delete', groupId: 'g1' },
      { type: 'board_group_order', groupIds: ['g1'] },
      { type: 'board_items_set', refs: [{ source: 'claude', id: 'x' }], pinned: true },
      { type: 'board_propose', mode: 'folder' },
      { type: 'board_apply', proposalId: 'p1' },
      { type: 'board_undo' },
      { type: 'board_offer_later' },
      { type: 'muse_status' },
      { type: 'muse_set_enabled', enabled: true },
      { type: 'muse_ask', text: 'oi', newThread: true },
    ];
    for (const req of samples) expect(RendererToMain.safeParse({ type: 'request', id: 'r1', req }).success, JSON.stringify(req)).toBe(true);
    expect(new Set(samples.map((s) => (s as { type: string }).type))).toEqual(new Set(RENDERER_REQUEST_TYPES));
  });

  it('rejects a set_autonomy whose acknowledgeRisk is not a boolean, or with an extra key', () => {
    for (const req of [
      { type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: 'true' },
      { type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: 1 },
      { type: 'set_autonomy', projectRoot: null, level: 'autonomo_total', acknowledgeRisk: true, confirmed: true },
    ]) {
      expect(RendererToMain.safeParse({ type: 'request', id: 'r1', req }).success, JSON.stringify(req)).toBe(false);
    }
  });

  it('set_mission_approval takes a project and a boolean, nothing else', () => {
    for (const req of [
      { type: 'set_mission_approval', projectRoot: null, enabled: true },
      { type: 'set_mission_approval', projectRoot: 'C:\\p', enabled: 'true' },
      { type: 'set_mission_approval', projectRoot: 'C:\\p', enabled: true, confirmed: true },
      { type: 'set_mission_decider', decider: { kind: 'codex' } },
      { type: 'set_voice_risk', enabled: 'true' },
      { type: 'set_voice_risk', enabled: true, confirmed: true },
      // a card answer by voice is main's own: the renderer has no such request
      { type: 'voice_card_answer', number: 1, yes: true, form: 'bound' },
      { type: 'set_mission_decider', decider: { kind: 'hermes', profile: '../x' } },
    ]) {
      expect(RendererToMain.safeParse({ type: 'request', id: 'r1', req }).success, JSON.stringify(req)).toBe(false);
    }
  });

  it('the renderer cannot attach a routine catalog to brain_say (main does), nor claim an origin', () => {
    for (const req of [{ type: 'brain_say', text: 'oi', routines: [{ id: 'a', phrase: 'b' }] }, { type: 'brain_say', text: 'oi', origin: 'voice' }]) {
      expect(RendererRequest.safeParse(req).success, JSON.stringify(req)).toBe(false);
    }
    expect(RendererRequest.safeParse({ type: 'brain_say', text: 'oi' }).success).toBe(true);
  });

  it('the renderer cannot label a run_skill as a routine run (via is main own)', () => {
    expect(RendererRequest.safeParse({ type: 'run_skill', name: 'eco', projectRoot: 'C:\\p', via: 'rotina' }).success).toBe(false);
    expect(RendererRequest.safeParse({ type: 'run_skill', name: 'eco', projectRoot: 'C:\\p' }).success).toBe(true);
  });

  it('rejects request types the renderer must never send', () => {
    for (const type of ['shutdown', 'pair_request', 'respond_permission', 'remove_project', 'nope']) {
      const req = type === 'respond_permission' ? { type, sessionId: 's', requestId: 'r', decision: { behavior: 'allow' } } : { type };
      expect(RendererToMain.safeParse({ type: 'request', id: 'r1', req }).success, type).toBe(false);
      expect(RendererRequest.safeParse(req).success, type).toBe(false);
    }
  });

  it('rejects malformed envelopes and payloads', () => {
    const bad: unknown[] = [
      null,
      'request',
      { type: 'request', req: { type: 'health' } }, // no id
      { type: 'request', id: '', req: { type: 'health' } },
      { type: 'request', id: 'x'.repeat(200), req: { type: 'health' } },
      { type: 'request', id: 'r', req: { type: 'send_keys', sessionId: 's', data: '' } },
      { type: 'request', id: 'r', req: { type: 'pair_confirm', code: '12345' } },
      { type: 'request', id: 'r', req: { type: 'resize_session', sessionId: 's', cols: 1, rows: 24 } },
      { type: 'layout:save', layout: { version: 2 } },
      { type: 'pick-folder' }, // no id
      { type: 'unknown-channel' },
      // Plan 3E retired the translucent option: its messages stay rejected
      { type: 'appearance_set', translucent: true },
      { type: 'window_control', action: 'close' },
    ];
    for (const m of bad) expect(RendererToMain.safeParse(m).success, JSON.stringify(m)).toBe(false);
  });

  it('accepts the non-request channels', () => {
    for (const m of [{ type: 'layout:load' }, { type: 'layout:save', layout: DEFAULT_LAYOUT }, { type: 'pick-folder', id: 'f1' }, { type: 'pairing:start' }, { type: 'daemon:retry' }]) {
      expect(RendererToMain.safeParse(m).success, JSON.stringify(m)).toBe(true);
    }
  });
});

describe("frame_control (the frameless canvas window's own buttons)", () => {
  it('accepts exactly minimize, toggle_maximize and close, strict', () => {
    for (const action of ['minimize', 'toggle_maximize', 'close']) expect(RendererToMain.safeParse({ type: 'frame_control', action }).success, action).toBe(true);
    expect(RendererToMain.safeParse({ type: 'frame_control', action: 'maximize' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'frame_control' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'frame_control', action: 'close', force: true }).success).toBe(false);
    expect(RENDERER_REQUEST_TYPES).not.toContain('frame_control');
  });
});

describe('MainToRenderer', () => {
  it('accepts the documented messages', () => {
    const ok: unknown[] = [
      { type: 'push', msg: { type: 'brain_status', status: 'idle' } },
      { type: 'conn', state: 'open' },
      { type: 'conn', state: 'error', detail: 'x' },
      { type: 'response', id: 'r1', ok: true, result: [1, 2] },
      { type: 'response', id: 'r1', ok: false, error: 'no' },
      { type: 'layout', layout: DEFAULT_LAYOUT },
      { type: 'pairing', state: 'needed' },
      { type: 'pairing', state: 'waiting', expiresAt: 123 },
    ];
    for (const m of ok) expect(MainToRenderer.safeParse(m).success, JSON.stringify(m)).toBe(true);
  });

  it('never carries response-type server messages as pushes, nor unknown states', () => {
    expect(MainToRenderer.safeParse({ type: 'push', msg: { type: 'response', reqId: 'c1', result: { controlToken: 'x' } } }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'push', msg: { type: 'error_response', reqId: 'c1', error: 'x' } }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'conn', state: 'weird' }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'pairing', state: 'weird' }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'token', token: 'x' }).success).toBe(false);
  });
});

describe('Layout', () => {
  it('bounds sizes and window count', () => {
    expect(Layout.safeParse(DEFAULT_LAYOUT).success).toBe(true);
    expect(Layout.safeParse({ ...DEFAULT_LAYOUT, zoom: 0 }).success).toBe(false);
    expect(Layout.safeParse({ ...DEFAULT_LAYOUT, zoom: Number.NaN }).success).toBe(false);
    expect(Layout.safeParse({ ...DEFAULT_LAYOUT, windows: { s: { x: 0, y: 0, w: 1e9, h: 100 } } }).success).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`s${i}`, { x: 0, y: 0, w: 100, h: 100 }]));
    expect(Layout.safeParse({ ...DEFAULT_LAYOUT, windows: many }).success).toBe(false);
  });
});

describe('voice IPC (Plan 3B)', () => {
  const state = {
    phase: 'sleeping',
    mic: 'watching',
    enabled: true,
    muted: false,
    engines: { whisper: 'ready', piper: 'ready', wake: 'missing' },
    settings: DEFAULT_VOICE_SETTINGS,
    items: [],
    devices: { inputs: [], outputs: [] },
  };

  it('main → renderer: voice_state, voice_utterance and its result', () => {
    expect(MainToRenderer.safeParse({ type: 'voice_state', state }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'voice_state', state: { ...state, lastError: 'send_failed' } }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'voice_state', state: { ...state, phase: 'x' } }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'voice_state', state: { ...state, items: [{ id: 'whisper-cpu', engine: 'whisper', label: 'w', bytes: 1, state: 'unavailable', optional: false }] } }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'voice_utterance', ref: 'voice:1', text: 'abre o terminal' }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'voice_utterance', ref: 'voice:1', text: 'x'.repeat(20_001) }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'voice_utterance_result', ref: 'voice:1', ok: true, notice: 'pedido #3 confirmado' }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'voice_utterance_result', ref: 'voice:1', ok: false, error: 'x', extra: 1 }).success).toBe(false);
  });

  it('renderer → main: only voice_set / voice_download / voice_stop_speaking / voice_setup, strict', () => {
    const ok = (m: unknown) => RendererToMain.safeParse(m).success;
    expect(ok({ type: 'voice_set', enabled: true })).toBe(true);
    expect(ok({ type: 'voice_set', muted: true })).toBe(true);
    expect(ok({ type: 'voice_set', settings: { whisperModel: 'medium' } })).toBe(true);
    expect(ok({ type: 'voice_set', restart: true })).toBe(true);
    expect(ok({ type: 'voice_set' })).toBe(false);
    expect(ok({ type: 'voice_set', settings: { whisperModel: 'tiny' } })).toBe(false);
    expect(ok({ type: 'voice_set', settings: { autonomy: 'autonomo_total' } })).toBe(false);
    expect(ok({ type: 'voice_set', enabled: true, path: 'C:\\x' })).toBe(false);
    expect(ok({ type: 'voice_download', item: 'ggml-small' })).toBe(true);
    expect(ok({ type: 'voice_download', item: '../../x' })).toBe(false);
    expect(ok({ type: 'voice_download', url: 'https://evil.example/x' })).toBe(false);
    expect(ok({ type: 'voice_stop_speaking' })).toBe(true);
    expect(ok({ type: 'voice_transcribe', pcm: [] })).toBe(false);
    expect(ok({ type: 'voice_setup', action: 'record' })).toBe(true);
    expect(ok({ type: 'voice_setup', action: 'open', step: 'train' })).toBe(true);
    expect(ok({ type: 'voice_setup', action: 'train', userDir: 'C:\\x' })).toBe(false);
  });

  it('the renderer can never claim a spoken origin nor send voice_event to the daemon', () => {
    const req = (r: unknown) => RendererToMain.safeParse({ type: 'request', id: 'x', req: r }).success;
    expect(req({ type: 'brain_say', text: 'confirmo 3' })).toBe(true);
    expect(req({ type: 'brain_say', text: 'confirmo 3', origin: 'voice' })).toBe(false);
    expect(req({ type: 'brain_say', text: 'confirmo 3', origin: 'typed' })).toBe(false);
    expect(req({ type: 'voice_event', event: 'wake', detail: { by: 'clap' } })).toBe(false);
    expect((RENDERER_REQUEST_TYPES as readonly string[]).includes('voice_event')).toBe(false);
  });
});

describe('Plan 3R: routines messages (renderer ↔ main only, never the daemon)', () => {
  const routine = { id: 'r-1', name: 'Bom dia', enabled: true, trigger: { kind: 'phrase', text: 'bom dia Jarbas' }, actions: [{ kind: 'briefing' }] };
  it('routines_set / routines_delete / routines_run are accepted; they are not daemon requests', () => {
    expect(RendererToMain.safeParse({ type: 'routines_set', routine }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'routines_delete', id: 'r-1' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'routines_run', id: 'r-1' }).success).toBe(true);
    expect(RENDERER_REQUEST_TYPES as readonly string[]).not.toContain('routines_set');
    expect(RendererRequest.safeParse({ type: 'routines_set', routine }).success).toBe(false);
  });
  it('routines messages are strict: lastRunAt, an unknown action kind and nine actions are refused', () => {
    expect(RendererToMain.safeParse({ type: 'routines_set', routine: { ...routine, lastRunAt: 1 } }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'routines_set', routine: { ...routine, actions: [{ kind: 'send_input', sessionId: 's', text: 'x' }] } }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'routines_set', routine: { ...routine, actions: [{ kind: 'shell', command: 'dir' }] } }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'routines_set', routine: { ...routine, actions: Array.from({ length: 9 }, () => ({ kind: 'briefing' })) } }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'routines_run', id: 'R 1' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'routines_delete' }).success).toBe(false);
  });
  it('main → renderer: routines_state and focus_task, strict', () => {
    expect(MainToRenderer.safeParse({ type: 'routines_state', state: { routines: [routine], running: 'r-1' } }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'routines_state', state: { routines: [routine], text: 'x' } }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'focus_task', taskId: 3 }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'focus_task', taskId: 0 }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'focus_task', taskId: 3, text: 'x' }).success).toBe(false);
  });
});

describe('Plan 3S-1: backup messages (renderer ↔ main only, never the daemon)', () => {
  it('the seven dialog messages are accepted and strict; they are not daemon requests', () => {
    for (const m of [
      { type: 'backup_run', recordings: false },
      { type: 'backup_auto_set', enabled: true },
      { type: 'backup_auto_folder' },
      { type: 'restore_pick' },
      { type: 'restore_confirm', pendingId: '0123456789abcdef', word: 'restaurar' },
      { type: 'restore_cancel' },
      { type: 'restore_aside_delete' },
    ]) {
      expect(RendererToMain.safeParse(m).success, m.type).toBe(true);
      expect(RendererRequest.safeParse(m).success, m.type).toBe(false);
    }
    expect(RendererToMain.safeParse({ type: 'backup_run', recordings: false, folder: 'c:\\x' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'restore_pick', folder: 'c:\\x' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'restore_confirm', pendingId: '0123456789abcdef', word: 'sim' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'restore_confirm', pendingId: '0123456789abcdef' }).success).toBe(false);
    // the second, explicit click after a rollback_incomplete
    expect(RendererToMain.safeParse({ type: 'restore_aside_delete', confirm: true }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'restore_aside_delete', confirm: 1 }).success).toBe(false);
  });
  it('snapshot_db and audit_event never come from the renderer', () => {
    expect(RENDERER_REQUEST_TYPES as readonly string[]).not.toContain('snapshot_db');
    expect(RENDERER_REQUEST_TYPES as readonly string[]).not.toContain('audit_event');
    expect(RendererRequest.safeParse({ type: 'snapshot_db' }).success).toBe(false);
    expect(RendererRequest.safeParse({ type: 'audit_event', event: 'restore_done', detail: {} }).success).toBe(false);
  });
  it('3S-2: the renderer lists, imports and summarizes external sessions; register_chat_export is main only; chat_export_pick carries nothing', () => {
    for (const t of ['list_external_sessions', 'import_session', 'handoff_summary']) expect(RENDERER_REQUEST_TYPES as readonly string[]).toContain(t);
    expect(RENDERER_REQUEST_TYPES as readonly string[]).not.toContain('register_chat_export');
    expect(RendererRequest.safeParse({ type: 'register_chat_export', replace: true, conversations: [] }).success).toBe(false);
    expect(RendererRequest.safeParse({ type: 'import_session', provider: 'claude', externalId: '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d' }).success).toBe(true);
    expect(RendererRequest.safeParse({ type: 'import_session', provider: 'claude', externalId: '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d', file: 'c:\\x' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'chat_export_pick' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'chat_export_pick', path: 'c:\\c.json' }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'external_state', state: { chatExport: { busy: false, conversations: 2, at: 1 } } }).success).toBe(true);
  });
  it('Item 0: first_run_set carries one of two actions; first_run_state carries one of three statuses; the login takes a provider only', () => {
    expect(RendererToMain.safeParse({ type: 'first_run_set', action: 'skip' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'first_run_set', action: 'complete' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'first_run_set', action: 'reset' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'first_run_set', action: 'skip', status: 'done' }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'first_run_state', state: { status: 'pending' } }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'first_run_state', state: { status: 'x' } }).success).toBe(false);
    expect(RendererRequest.safeParse({ type: 'open_account_login', provider: 'codex' }).success).toBe(true);
    expect(RendererRequest.safeParse({ type: 'open_account_login', provider: 'codex', command: 'calc' }).success).toBe(false);
    expect(RendererRequest.safeParse({ type: 'open_account_login', provider: 'powershell' }).success).toBe(false);
  });
  it('3S-2: copy / open carry a fixed target and a UUID only (never a text, a URL or a path); spawn/create_task origins are ids only', () => {
    const id = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
    expect(RendererToMain.safeParse({ type: 'external_copy', target: 'claude_resume', externalId: id }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'external_copy', target: 'codex_resume', externalId: id }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'external_copy', target: 'claude_chat_link', externalId: id }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'external_copy', target: 'free_text', externalId: id }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'external_copy', target: 'claude_resume', externalId: `${id} & calc` }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'external_copy', target: 'claude_resume', externalId: id, text: 'x' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'external_open_chat', externalId: id }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'external_open_chat', externalId: id, url: 'https://evil.example' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'external_open_chat', externalId: 'https://claude.ai/chat/x' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'external_open_chat', externalId: 'c:\\x' }).success).toBe(false);
    const spec = { kind: 'pty', preset: 'claude', projectRoot: 'D:/p', title: 't' };
    expect(RendererRequest.safeParse({ type: 'spawn_session', spec, origin: { provider: 'claude', externalId: id } }).success).toBe(true);
    expect(RendererRequest.safeParse({ type: 'spawn_session', spec, origin: { provider: 'claude', externalId: id, title: 'forjado' } }).success).toBe(false);
    expect(RendererRequest.safeParse({ type: 'create_task', title: 't', origin: { provider: 'claude-chat', externalId: id } }).success).toBe(true);
    expect(RendererRequest.safeParse({ type: 'create_task', title: 't', origin: { provider: 'claude-chat', externalId: id, url: 'https://evil.example' } }).success).toBe(false);
  });
  it('main → renderer: backup_state, strict', () => {
    expect(MainToRenderer.safeParse({ type: 'backup_state', state: { auto: { enabled: false }, asides: 0 } }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'backup_state', state: { auto: { enabled: false }, asides: 0 }, text: 'x' }).success).toBe(false);
    expect(MainToRenderer.safeParse({ type: 'backup_state', state: { auto: { enabled: false } } }).success).toBe(false);
  });
});
