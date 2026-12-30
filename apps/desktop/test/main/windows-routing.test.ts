import { describe, expect, it } from 'vitest';
import { ISLAND_REQUEST_TYPES, DOCK_REQUEST_TYPES, MAX_TAGGED_ID, RENDERER_TYPES_FOR, SESSION_REQUEST_TYPES, WINDOW_KINDS, allowsDockRequest, allowsIslandRequest, allowsMessage, allowsSessionRequest, hudPush, hudSessionList, ownSessionList, routeResponse, tagFits, tagRequest } from '../../src/main/windows/routing';
import type { UiEffect } from '../../src/renderer/state/types';
import { type MainToRenderer, RENDERER_REQUEST_TYPES, RendererToMain as R2M, type RendererToMain } from '../../src/shared/ipc';

describe('tagFits (Task 8 amendment 3: a tagged id still fits the id schema, so the Bridge answers every request)', () => {
  it('the bound is the schema\'s; a fitting tagged request parses, one char more is refused before tagging', () => {
    const fits = 'a'.repeat(MAX_TAGGED_ID - 'w123:'.length);
    const ok: RendererToMain = { type: 'request', id: fits, req: { type: 'health' } };
    expect(tagFits(ok, 123)).toBe(true);
    expect(R2M.safeParse(tagRequest(ok, 123)).success).toBe(true);
    const long: RendererToMain = { type: 'pick-folder', id: `${fits}b` };
    expect(tagFits(long, 123)).toBe(false);
    expect(R2M.safeParse(tagRequest(long, 123)).success).toBe(false);
    expect(tagFits({ type: 'output:sync' }, 123)).toBe(true);
    // the page-load generation counts too
    const g = 'a'.repeat(MAX_TAGGED_ID - 'w123.7:'.length);
    expect(tagFits({ type: 'pick-folder', id: g }, 123, 7)).toBe(true);
    expect(tagFits({ type: 'pick-folder', id: `${g}x` }, 123, 7)).toBe(false);
  });
});

describe('page-load generation in the tag (fix round 1 M2: an answer to a previous load of the page never matches)', () => {
  it('generation 0 keeps the plain tag; a later load carries it; routeResponse gives it back', () => {
    expect(tagRequest({ type: 'request', id: 'state:5', req: { type: 'health' } }, 7, 0)).toMatchObject({ id: 'w7:state:5' });
    expect(tagRequest({ type: 'request', id: 'state:5', req: { type: 'health' } }, 7, 3)).toMatchObject({ id: 'w7.3:state:5' });
    expect(routeResponse({ type: 'response', id: 'w7.3:state:5', ok: true })).toEqual({ to: 7, gen: 3, msg: { type: 'response', id: 'state:5', ok: true } });
    expect(routeResponse({ type: 'response', id: 'w7:state:5', ok: true })).toEqual({ to: 7, gen: 0, msg: { type: 'response', id: 'state:5', ok: true } });
    expect(routeResponse({ type: 'response', id: 'w7.:x', ok: true })?.to).not.toBe(7);
  });
});

describe('tagRequest / routeResponse (Review Focus 1: a response goes only to the window that asked)', () => {
  it('prefixes request and pick-folder ids with the sender; leaves everything else alone', () => {
    expect(tagRequest({ type: 'request', id: 'ui:1', req: { type: 'health' } }, 7)).toEqual({ type: 'request', id: 'w7:ui:1', req: { type: 'health' } });
    expect(tagRequest({ type: 'pick-folder', id: 'ui:2' }, 7)).toEqual({ type: 'pick-folder', id: 'w7:ui:2' });
    const m: RendererToMain = { type: 'output:sync' };
    expect(tagRequest(m, 7)).toBe(m);
  });

  it('routes a tagged response back to its window with the original id; untagged or non-response → undefined', () => {
    expect(routeResponse({ type: 'response', id: 'w7:ui:1', ok: true, result: 1 })).toEqual({ to: 7, gen: 0, msg: { type: 'response', id: 'ui:1', ok: true, result: 1 } });
    expect(routeResponse({ type: 'response', id: 'w12:e2e:abc:def', ok: false, error: 'x' })).toEqual({ to: 12, gen: 0, msg: { type: 'response', id: 'e2e:abc:def', ok: false, error: 'x' } });
    expect(routeResponse({ type: 'response', id: 'ui:1', ok: true })).toBeUndefined();
    expect(routeResponse({ type: 'response', id: 'w:ui:1', ok: true })).toBeUndefined();
    expect(routeResponse({ type: 'conn', state: 'open' })).toBeUndefined();
  });
});

describe('RENDERER_TYPES_FOR (spec §4: each window kind sends only its own messages)', () => {
  it('the aura sends nothing; the dock cannot save layouts, pick folders or run backups; a session window only requests, syncs output and asks who it is', () => {
    expect(WINDOW_KINDS).toEqual(['canvas', 'dock', 'aura', 'session', 'dialogs', 'hud', 'island']);
    expect(RENDERER_TYPES_FOR.aura.size).toBe(0);
    expect([...RENDERER_TYPES_FOR.session].sort()).toEqual(['output:sync', 'request', 'session:whoami']);
    for (const t of ['layout:save', 'layout:load', 'pick-folder', 'backup_run', 'restore_confirm', 'session:whoami', 'dialog_visible', 'routines_set', 'voice_setup']) {
      expect(RENDERER_TYPES_FOR.dock.has(t as RendererToMain['type']), t).toBe(false);
    }
    for (const t of ['request', 'pairing:start', 'daemon:retry', 'voice_set', 'voice_stop_speaking', 'mode_set', 'dialog_open', 'dock_resize', 'session_focus']) {
      expect(RENDERER_TYPES_FOR.dock.has(t as RendererToMain['type']), t).toBe(true);
    }
    for (const t of ['dialog_open', 'dock_resize', 'session:whoami', 'layout:save', 'output:sync']) {
      expect(RENDERER_TYPES_FOR.dialogs.has(t as RendererToMain['type']), t).toBe(false);
    }
    for (const t of ['request', 'pick-folder', 'voice_setup', 'routines_run', 'backup_run', 'restore_confirm', 'chat_export_pick', 'external_copy', 'external_open_chat', 'mode_set', 'dialog_visible', 'session_focus', 'pairing:start']) {
      expect(RENDERER_TYPES_FOR.dialogs.has(t as RendererToMain['type']), t).toBe(true);
    }
    // the clipboard and the browser: only the windows that show the "Sessões externas" dialog
    for (const t of ['external_copy', 'external_open_chat'] as const) {
      expect(RENDERER_TYPES_FOR.canvas.has(t), t).toBe(true);
      expect(RENDERER_TYPES_FOR.dock.has(t), t).toBe(false);
      expect(RENDERER_TYPES_FOR.session.has(t), t).toBe(false);
      expect(RENDERER_TYPES_FOR.aura.has(t), t).toBe(false);
    }
    for (const t of ['dialog_open', 'dialog_visible', 'dock_resize', 'session_focus', 'session:whoami']) {
      expect(RENDERER_TYPES_FOR.canvas.has(t as RendererToMain['type']), t).toBe(false);
    }
    expect(RENDERER_TYPES_FOR.canvas.has('layout:save')).toBe(true);
    expect(RENDERER_TYPES_FOR.canvas.has('frame_control')).toBe(true);
    for (const k of ['dock', 'aura', 'session', 'dialogs'] as const) expect(RENDERER_TYPES_FOR[k].has('frame_control'), k).toBe(false);
    expect(RENDERER_TYPES_FOR.canvas.has('mode_set')).toBe(true);
  });
});

describe('allowsSessionRequest (M2: a session window renders untrusted output, so it may only drive its own session)', () => {
  it('the minimal set the session page uses: its list, the projects and autonomy (the chip), keys, size and stop', () => {
    expect([...SESSION_REQUEST_TYPES].sort()).toEqual([
      'get_autonomy', 'git_diff', 'git_status', 'list_projects', 'list_sessions', 'remove_worktree', 'rename_session', 'resize_session', 'send_keys', 'stop_session',
    ]);
  });

  it('session-scoped requests only for the window\'s own session; read-only list/autonomy allowed; everything else refused', () => {
    expect(allowsSessionRequest('s1', { type: 'send_keys', sessionId: 's1' })).toBe(true);
    expect(allowsSessionRequest('s1', { type: 'send_keys', sessionId: 's2' })).toBe(false);
    expect(allowsSessionRequest('s1', { type: 'send_keys' })).toBe(false);
    expect(allowsSessionRequest('s1', { type: 'resize_session', sessionId: 's1' })).toBe(true);
    expect(allowsSessionRequest('s1', { type: 'resize_session', sessionId: 's2' })).toBe(false);
    expect(allowsSessionRequest('s1', { type: 'stop_session', sessionId: 's1' })).toBe(true);
    expect(allowsSessionRequest('s1', { type: 'stop_session', sessionId: 's2' })).toBe(false);
    expect(allowsSessionRequest('s1', { type: 'remove_worktree', sessionId: 's1' })).toBe(true);
    expect(allowsSessionRequest('s1', { type: 'remove_worktree', sessionId: 's2' })).toBe(false);
    // the title bar's pencil: only its own session
    expect(allowsSessionRequest('s1', { type: 'rename_session', sessionId: 's1' })).toBe(true);
    expect(allowsSessionRequest('s1', { type: 'rename_session', sessionId: 's2' })).toBe(false);
    expect(allowsSessionRequest('s1', { type: 'rename_session' })).toBe(false);
    // Fase 4: a session window reads the status and diff of its own session only ...
    for (const type of ['git_status', 'git_diff']) {
      expect(allowsSessionRequest('s1', { type, sessionId: 's1' }), type).toBe(true);
      expect(allowsSessionRequest('s1', { type, sessionId: 's2' }), type).toBe(false);
      expect(allowsSessionRequest('s1', { type }), type).toBe(false);
    }
    // ... and never writes: it renders untrusted pty output, so it can neither ask for a push/PR card nor confirm one
    for (const type of ['git_draft_message', 'git_commit', 'git_push', 'git_pr']) {
      expect(allowsSessionRequest('s1', { type, sessionId: 's1' }), `${type} (own session)`).toBe(false);
      expect(allowsSessionRequest('s1', { type, sessionId: 's2' }), type).toBe(false);
      expect(allowsSessionRequest('s1', { type }), type).toBe(false);
    }
    // reopening is the canvas's to do: a session window (untrusted output) can not, not even for its own session
    expect(allowsSessionRequest('s1', { type: 'reopen_session', sessionId: 's1' })).toBe(false);
    expect(allowsSessionRequest('s1', { type: 'reopen_session', sessionId: 's2' })).toBe(false);
    expect(allowsSessionRequest('s1', { type: 'reopen_session' })).toBe(false);
    expect(allowsSessionRequest('s1', { type: 'list_sessions' })).toBe(true);
    expect(allowsSessionRequest('s1', { type: 'get_autonomy' })).toBe(true);
    expect(allowsSessionRequest('s1', { type: 'list_projects' })).toBe(true);
    for (const type of ['brain_confirm', 'spawn_session', 'set_rules', 'list_messages', 'send_input', 'replay', 'brain_say', 'health', 'pair_confirm']) {
      expect(allowsSessionRequest('s1', { type, sessionId: 's1' }), type).toBe(false);
    }
  });
});

describe('ownSessionList (m1: a session window sees only its own session in a list answer)', () => {
  it('keeps the window\'s session, drops the others and initialPrompt; non-arrays pass through', () => {
    const list = [{ id: 's1', title: 'a', initialPrompt: 'p1' }, { id: 's2', title: 'b', initialPrompt: 'p2' }, null, 'x'];
    expect(ownSessionList(list, 's1')).toEqual([{ id: 's1', title: 'a' }]);
    expect(ownSessionList(list, 's3')).toEqual([]);
    expect(ownSessionList(undefined, 's1')).toBeUndefined();
    expect(ownSessionList({ id: 's1' }, 's1')).toEqual({ id: 's1' });
  });
});

describe('hudSessionList / hudPush (the HUD sees every session, without the initialPrompt field: list hygiene, not confidentiality)', () => {
  it('drops initialPrompt from each session of a list, keeps the rest; non-arrays and non-objects pass through', () => {
    const list = [{ id: 's1', title: 'a', initialPrompt: 'p1' }, { id: 's2', title: 'b' }, null, 'x'];
    expect(hudSessionList(list)).toEqual([{ id: 's1', title: 'a' }, { id: 's2', title: 'b' }, null, 'x']);
    expect(hudSessionList(undefined)).toBeUndefined();
    expect(hudSessionList({ id: 's1', initialPrompt: 'p' })).toEqual({ id: 's1', initialPrompt: 'p' });
  });
  it('a session_update push loses initialPrompt; other messages are returned as they are', () => {
    const upd = { type: 'push', msg: { type: 'session_update', session: { id: 's1', title: 't', initialPrompt: 'p' } } } as never;
    expect(hudPush(upd)).toEqual({ type: 'push', msg: { type: 'session_update', session: { id: 's1', title: 't' } } });
    const other = { type: 'push', msg: { type: 'brain_status', status: 'idle' } } as never;
    expect(hudPush(other)).toBe(other);
    const conn = { type: 'conn', state: 'open' } as never;
    expect(hudPush(conn)).toBe(conn);
  });
});

describe('allowsMessage (fan-out per window kind)', () => {
  const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg: msg as never });
  const event = (sessionId: string) => push({ type: 'event', stored: { seq: 1, sessionId, ts: 1, event: { type: 'status', status: 'running' } } });
  const update = (id: string) => push({ type: 'session_update', session: { id, nodeId: 'n', role: 'worker', status: 'running', createdAt: 1, updatedAt: 1, kind: 'pty', preset: 'shell', projectRoot: 'C:\\p', title: 't' } });
  const voice: MainToRenderer = { type: 'voice_state', state: { phase: 'listening', mic: 'listening', enabled: true, muted: false, engines: { whisper: 'ready', piper: 'ready', wake: 'ready' }, settings: {} as never, items: [], devices: { inputs: [], outputs: [] } } };

  it('the aura gets nothing on the renderer channel', () => {
    for (const m of [{ type: 'conn', state: 'open' } as const, voice, event('a')]) expect(allowsMessage('aura', m)).toBe(false);
  });

  it('the canvas gets everything but the system-mode-only messages', () => {
    expect(allowsMessage('canvas', { type: 'layout', layout: { version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} } })).toBe(true);
    expect(allowsMessage('canvas', { type: 'focus_task', taskId: 1 })).toBe(true);
    expect(allowsMessage('canvas', voice)).toBe(true);
    expect(allowsMessage('canvas', { type: 'open_dialog', kind: 'voice' })).toBe(false);
    expect(allowsMessage('canvas', { type: 'close_dialog' })).toBe(false);
    expect(allowsMessage('canvas', { type: 'session_id', sessionId: 'a' })).toBe(false);
  });

  it('the dock: connection, pairing, pushes, voice, routines, backup, external and the mode; never layout, output or dialogs', () => {
    for (const m of [{ type: 'conn', state: 'open' } as const, { type: 'pairing', state: 'needed' } as const, event('a'), voice, { type: 'voice_utterance', ref: 'r', text: 'oi' } as const, { type: 'routines_state', state: { routines: [] } } as MainToRenderer, { type: 'appearance', mode: 'system' } as const]) {
      expect(allowsMessage('dock', m)).toBe(true);
    }
    for (const m of [{ type: 'layout', layout: { version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} } } as const, { type: 'output:snapshot', sessionId: 'a', seq: 1, text: 'x' } as const, { type: 'focus_task', taskId: 1 } as const, { type: 'open_dialog', kind: 'voice' } as const, { type: 'session_id', sessionId: 'a' } as const]) {
      expect(allowsMessage('dock', m)).toBe(false);
    }
  });

  it('the dialogs window: like the dock plus focus_task and open/close_dialog; never output', () => {
    expect(allowsMessage('dialogs', { type: 'focus_task', taskId: 1 })).toBe(true);
    expect(allowsMessage('dialogs', { type: 'open_dialog', kind: 'tasks' })).toBe(true);
    expect(allowsMessage('dialogs', { type: 'close_dialog' })).toBe(true);
    expect(allowsMessage('dialogs', voice)).toBe(true);
    expect(allowsMessage('dialogs', { type: 'output:snapshot', sessionId: 'a', seq: 1, text: 'x' })).toBe(false);
    expect(allowsMessage('dialogs', { type: 'session_id', sessionId: 'a' })).toBe(false);
  });

  it('Item 0: first_run_state reaches the canvas, the dock and the dialogs window, never a session window nor the aura; only canvas and dialogs send first_run_set', () => {
    const m: MainToRenderer = { type: 'first_run_state', state: { status: 'pending' } };
    for (const k of ['canvas', 'dock', 'dialogs'] as const) expect(allowsMessage(k, m), k).toBe(true);
    for (const k of ['session', 'aura'] as const) expect(allowsMessage(k, m, 'a'), k).toBe(false);
    for (const k of ['canvas', 'dialogs'] as const) expect(RENDERER_TYPES_FOR[k].has('first_run_set'), k).toBe(true);
    for (const k of ['dock', 'session', 'aura'] as const) expect(RENDERER_TYPES_FOR[k].has('first_run_set'), k).toBe(false);
  });

  it('git_proposal (the brain proposed a commit message) reaches the main window alone: not the dock, the dialogs, the HUD, a session window or the aura', () => {
    const proposal = push({ type: 'git_proposal', sessionId: 'a', message: 'feat: x' });
    expect(allowsMessage('canvas', proposal)).toBe(true);
    for (const k of ['dock', 'dialogs', 'hud', 'aura'] as const) expect(allowsMessage(k, proposal), k).toBe(false);
    expect(allowsMessage('session', proposal, 'a')).toBe(false);
    // other pushes are untouched by it
    expect(allowsMessage('dock', push({ type: 'autonomy_update', state: { global: 'perguntar', projects: [] } }))).toBe(true);
  });

  it('a session window: only its own events, updates, output snapshot and id, plus the connection, the mode and autonomy', () => {
    expect(allowsMessage('session', event('a'), 'a')).toBe(true);
    expect(allowsMessage('session', event('b'), 'a')).toBe(false);
    expect(allowsMessage('session', update('a'), 'a')).toBe(true);
    expect(allowsMessage('session', update('b'), 'a')).toBe(false);
    expect(allowsMessage('session', { type: 'output:snapshot', sessionId: 'a', seq: 1, text: 'x' }, 'a')).toBe(true);
    expect(allowsMessage('session', { type: 'output:snapshot', sessionId: 'b', seq: 1, text: 'x' }, 'a')).toBe(false);
    expect(allowsMessage('session', { type: 'session_id', sessionId: 'a' }, 'a')).toBe(true);
    expect(allowsMessage('session', { type: 'session_id', sessionId: 'b' }, 'a')).toBe(false);
    expect(allowsMessage('session', { type: 'conn', state: 'open' }, 'a')).toBe(true);
    expect(allowsMessage('session', { type: 'appearance', mode: 'system' }, 'a')).toBe(true);
    expect(allowsMessage('session', push({ type: 'autonomy_update', state: { global: 'perguntar', projects: [] } }), 'a')).toBe(true);
    expect(allowsMessage('session', push({ type: 'brain_request', request: { id: 'r', action: 'spawn_session', summary: 's', createdAt: 1, expiresAt: 2 } }), 'a')).toBe(false);
    expect(allowsMessage('session', voice, 'a')).toBe(false);
    expect(allowsMessage('session', { type: 'voice_utterance', ref: 'r', text: 'oi' }, 'a')).toBe(false);
    expect(allowsMessage('session', { type: 'layout', layout: { version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} } }, 'a')).toBe(false);
  });
});

describe('the dock request allowlist: only what the dock bar and its store send', () => {
  // every re-list the store may run (a new UiEffect fails to compile here until it is decided)
  const SYNC: Record<UiEffect['type'], true> = {
    list_sessions: true, list_projects: true, list_brain_requests: true, list_permission_cards: true, health: true, list_messages: true, list_memories: true,
    list_memory_proposals: true, list_tasks: true, get_autonomy: true, get_vault_settings: true, vault_status: true, list_reflections: true, list_skill_proposals: true, list_skills: true, bridge_waits: true,
  };
  // the cards and toasts the bar shows, and "Cancelar" on a bridge wait
  const CARDS = ['bridge_cancel', 'brain_confirm', 'resolve_memory_proposal', 'answer_permission_card', 'answer_rule_suggestion', 'undo_memory_auto', 'undo_skill_auto'];

  it('admits the store re-list and the card answers', () => {
    for (const t of [...Object.keys(SYNC), ...CARDS]) expect(allowsDockRequest(t), t).toBe(true);
    expect([...DOCK_REQUEST_TYPES].sort()).toEqual([...Object.keys(SYNC), ...CARDS].sort());
  });

  it('refuses everything else the renderer can name', () => {
    const allowed = new Set([...Object.keys(SYNC), ...CARDS]);
    const others = RENDERER_REQUEST_TYPES.filter((t) => !allowed.has(t));
    for (const t of ['spawn_session', 'send_keys', 'send_input', 'stop_session', 'brain_say', 'register_project', 'set_rules', 'git_push', 'delete_all_history']) expect(others, t).toContain(t);
    for (const t of others) expect(allowsDockRequest(t), t).toBe(false);
  });
});

describe('set_mission_approval: the same windows as set_autonomy', () => {
  it('only the canvas and dialogs windows; never the dock, a session window, the HUD or the aura', () => {
    for (const k of ['canvas', 'dialogs'] as const) expect(RENDERER_TYPES_FOR[k].has('request'), k).toBe(true);
    for (const type of ['set_autonomy', 'set_mission_approval', 'set_mission_decider', 'set_voice_risk']) {
      expect(allowsDockRequest(type), type).toBe(false);
      expect(allowsSessionRequest('s1', { type, sessionId: 's1' }), type).toBe(false);
    }
    expect(RENDERER_TYPES_FOR.aura.size).toBe(0);
  });
});

describe('island (island mode): the narrowest window that can still answer a card', () => {
  it('sends only its requests, the mute, the routine stop and its own window messages', () => {
    expect([...RENDERER_TYPES_FOR.island].sort()).toEqual(['island_drag', 'island_hit', 'island_restore', 'island_size', 'request', 'routines_run', 'routines_stop', 'session_focus', 'voice_set']);
    for (const t of ['output:sync', 'layout:save', 'pick-folder', 'mode_set', 'app_quit', 'dialog_open', 'frame_control', 'pc_decision', 'browser_decision', 'island_collapse']) {
      expect(RENDERER_TYPES_FOR.island.has(t as RendererToMain['type']), t).toBe(false);
    }
    expect(allowsIslandRequest('answer_permission_card')).toBe(true);
    expect(allowsIslandRequest('send_message')).toBe(false);
    expect(allowsIslandRequest('create_session')).toBe(false);
  });

  it('asks only for its lists and the two card answers: nothing about settings, autonomy, the vault, output or destructive work', () => {
    expect([...ISLAND_REQUEST_TYPES].sort()).toEqual(['answer_permission_card', 'brain_confirm', 'list_brain_requests', 'list_memory_proposals', 'list_permission_cards', 'list_projects', 'list_sessions', 'list_tasks']);
    for (const t of ['send_keys', 'stop_session', 'remove_worktree', 'spawn_session', 'get_autonomy', 'set_autonomy', 'get_vault_settings', 'vault_status', 'list_memories', 'list_messages', 'update_task', 'delete_task', 'resolve_memory_proposal', 'bridge_cancel', 'git_diff']) {
      expect(allowsIslandRequest(t), t).toBe(false);
    }
  });

  it('runs a saved routine and focuses a session, and can edit neither nor change any setting', () => {
    const has = (t: string) => RENDERER_TYPES_FOR.island.has(t as RendererToMain['type']);
    expect(has('routines_run')).toBe(true);
    expect(has('session_focus')).toBe(true);
    for (const t of ['routines_set', 'routines_delete', 'spotify_search', 'effects3d_set', 'close_to_tray_set', 'pc_engine_set', 'island_on_minimize_set', 'hud_set', 'hud_toggle', 'vision_set', 'backup_run', 'restore_confirm', 'first_run_set', 'local_model_use', 'pairing:start', 'voice_setup']) {
      expect(has(t), t).toBe(false);
    }
    expect(R2M.safeParse({ type: 'routines_run', id: 'rotina-bom-dia', actions: [] }).success).toBe(false);
  });

  it('the island_* messages belong to it alone; only canvas, dock and HUD can collapse', () => {
    for (const kind of WINDOW_KINDS) {
      expect(RENDERER_TYPES_FOR[kind].has('island_restore'), kind).toBe(kind === 'island');
      expect(RENDERER_TYPES_FOR[kind].has('island_collapse'), kind).toBe(['canvas', 'dock', 'hud'].includes(kind));
    }
  });

  it('receives the card, session and voice pushes and no terminal output', () => {
    const got = (msg: unknown) => allowsMessage('island', msg as MainToRenderer);
    for (const type of ['permission_card', 'brain_request', 'session_update', 'brain_message', 'task_update']) expect(got({ type: 'push', msg: { type } }), type).toBe(true);
    for (const type of ['event', 'rule_suggestion', 'git_proposal', 'open_screen', 'conversation_update']) expect(got({ type: 'push', msg: { type } }), type).toBe(false);
    for (const type of ['voice_state', 'routines_state', 'conn', 'hud_world']) expect(got({ type }), type).toBe(true);
    for (const type of ['pc_state', 'open_menu', 'hud_state', 'hud_stats', 'hud_look', 'output:snapshot', 'local_model_state', 'backup_state', 'first_run_state']) expect(got({ type }), type).toBe(false);
  });
});

describe('island messages (schema)', () => {
  it('refuses out-of-range sizes and drags and any extra field', () => {
    expect(R2M.safeParse({ type: 'island_size', height: 200 }).success).toBe(true);
    expect(R2M.safeParse({ type: 'island_size', height: 0 }).success).toBe(false);
    expect(R2M.safeParse({ type: 'island_drag', dx: 1e9, done: false }).success).toBe(false);
    expect(R2M.safeParse({ type: 'island_restore', then: 'settings' }).success).toBe(false);
    expect(R2M.safeParse({ type: 'island_hit', on: true, x: 1 }).success).toBe(false);
  });
});
