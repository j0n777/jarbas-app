import { describe, expect, it } from 'vitest';
import { HUD_REQUEST_TYPES, RENDERER_TYPES_FOR, allowsHudRequest, allowsMessage } from '../../src/main/windows/routing';
import { HUD_SYNC } from '../../src/renderer/pages/hud/host';
import { type MainToRenderer, RendererToMain, type RendererToMain as R } from '../../src/shared/ipc';

const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg: msg as never });

describe('HUD routing: minimal, read-only', () => {
  it('the HUD sends only request, output:sync, session_focus, hud_close and island_collapse', () => {
    expect([...RENDERER_TYPES_FOR.hud].sort()).toEqual(['hud_close', 'island_collapse', 'output:sync', 'request', 'session_focus']);
  });
  it('session_focus is the only message that changes anything (it only brings a window forward)', () => {
    for (const t of ['layout:save', 'pick-folder', 'voice_set', 'mode_set', 'backup_run', 'routines_set', 'dialog_open', 'frame_control', 'hud_set', 'hud_toggle', 'effects3d_set', 'first_run_set']) {
      expect(RENDERER_TYPES_FOR.hud.has(t as R['type']), t).toBe(false);
    }
  });
  it('requests: only the list_* reads; everything that mutates is refused', () => {
    expect([...HUD_REQUEST_TYPES].sort()).toEqual(['bridge_waits', 'list_brain_requests', 'list_permission_cards', 'list_projects', 'list_sessions', 'list_tasks']);
    for (const t of ['list_sessions', 'list_tasks', 'list_projects']) expect(allowsHudRequest(t), t).toBe(true);
    for (const t of ['spawn_session', 'send_keys', 'stop_session', 'resolve_brain_request', 'decide_permission', 'brain_say', 'create_task', 'set_autonomy', 'get_autonomy', 'reopen_session', 'set_mission_approval', 'set_mission_decider']) expect(allowsHudRequest(t), t).toBe(false);
  });
  it('the page asks the daemon exactly for what main allows', () => {
    expect([...HUD_SYNC].sort()).toEqual([...HUD_REQUEST_TYPES].sort());
  });
  it('what the HUD receives: its own stats, look and palm; never the dialogs or window messages', () => {
    for (const m of [{ type: 'hud_stats', stats: { cpu: 1, memUsedPct: 1, memUsedMb: 1, memTotalMb: 2 } }, { type: 'hud_look', x: 0.5 }, { type: 'hud_palm' }] as MainToRenderer[]) expect(allowsMessage('hud', m), m.type).toBe(true);
    expect(allowsMessage('hud', push({ type: 'session_update', session: {} }))).toBe(true);
    expect(allowsMessage('hud', { type: 'hud_state', state: { enabled: true, display: 'auto', displays: [], visible: true, single: false } })).toBe(false);
    expect(allowsMessage('hud', { type: 'open_dialog', kind: 'tasks' })).toBe(false);
    expect(allowsMessage('hud', { type: 'focus_session', sessionId: 'a' })).toBe(false);
  });
  it('the stats, look and palm go to the HUD only; hud_state to the pages that show the dialog; focus_session to the canvas', () => {
    const stats: MainToRenderer = { type: 'hud_stats', stats: { cpu: 1, memUsedPct: 1, memUsedMb: 1, memTotalMb: 2 } };
    for (const m of [stats, { type: 'hud_look', x: 0 }, { type: 'hud_palm' }] as MainToRenderer[]) for (const k of ['canvas', 'dock', 'aura', 'session', 'dialogs'] as const) expect(allowsMessage(k, m), `${k}:${m.type}`).toBe(false);
    const st: MainToRenderer = { type: 'hud_state', state: { enabled: true, display: 'auto', displays: [], visible: true, single: false } };
    expect(allowsMessage('canvas', st)).toBe(true);
    expect(allowsMessage('dialogs', st)).toBe(true);
    for (const k of ['dock', 'aura', 'session'] as const) expect(allowsMessage(k, st), k).toBe(false);
    expect(allowsMessage('canvas', { type: 'focus_session', sessionId: 'a' })).toBe(true);
  });
  it('the schema validates hud_set (at least one field; a display is auto or an id) and rejects extras', () => {
    expect(RendererToMain.safeParse({ type: 'hud_set', enabled: true }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'hud_set', display: 'auto' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'hud_set', display: 2 }).success).toBe(true);
    // real Windows display ids (seen on a two-monitor PC): far above a million, one above 2^31
    for (const id of [318067992, 3898724026]) expect(RendererToMain.safeParse({ type: 'hud_set', display: id }).success, String(id)).toBe(true);
    for (const bad of [{ type: 'hud_set' }, { type: 'hud_set', display: 'x' }, { type: 'hud_set', display: -1 }, { type: 'hud_set', enabled: true, extra: 1 }]) expect(RendererToMain.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(RendererToMain.safeParse({ type: 'hud_toggle' }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'hud_close' }).success).toBe(true);
  });
  it('hud_world reaches the islands and the HUD: never the dialogs, aura or a session window; no page can push it', () => {
    const m: MainToRenderer = { type: 'hud_world', world: { omega: 3, headlines: [], stale: false } };
    for (const k of ['hud', 'island', 'canvas', 'dock'] as const) expect(allowsMessage(k, m), k).toBe(true);
    for (const k of ['dialogs', 'aura', 'session'] as const) expect(allowsMessage(k, m, 's1'), k).toBe(false);
    expect(RendererToMain.safeParse({ type: 'hud_world' }).success).toBe(false);
  });

  it('world_watch is the canvas and the dock only; the dock may also run and stop a saved routine, nothing else of routines', () => {
    expect(RendererToMain.safeParse({ type: 'world_watch', on: true }).success).toBe(true);
    for (const bad of [{ type: 'world_watch' }, { type: 'world_watch', on: 'yes' }, { type: 'world_watch', on: true, url: 'x' }]) expect(RendererToMain.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    for (const k of ['canvas', 'dock', 'dialogs', 'hud', 'island', 'session', 'aura'] as const) expect(RENDERER_TYPES_FOR[k].has('world_watch'), k).toBe(k === 'canvas' || k === 'dock');
    for (const t of ['routines_run', 'routines_stop'] as const) expect(RENDERER_TYPES_FOR.dock.has(t), t).toBe(true);
    for (const t of ['routines_set', 'routines_delete', 'spotify_search'] as const) expect(RENDERER_TYPES_FOR.dock.has(t), t).toBe(false);
  });
});

describe('the music search of the "Rotinas" dialog', () => {
  it('is sent only by the windows that host the dialog, and answered only to them', () => {
    const msg = { type: 'spotify_search', id: 'a1', query: 'aquarela' };
    expect(RendererToMain.safeParse(msg).success).toBe(true);
    expect(RendererToMain.safeParse({ ...msg, query: '--help' }).success).toBe(false);
    for (const kind of ['canvas', 'dialogs', 'dock', 'hud', 'session', 'aura'] as const) expect(RENDERER_TYPES_FOR[kind].has('spotify_search'), kind).toBe(kind === 'canvas' || kind === 'dialogs');
    const answer: MainToRenderer = { type: 'spotify_results', id: 'a1', result: { status: 'ok', tracks: [] } };
    for (const kind of ['canvas', 'dialogs', 'dock', 'hud', 'session', 'aura'] as const) expect(allowsMessage(kind, answer, 's1'), kind).toBe(kind === 'canvas' || kind === 'dialogs');
  });
});
