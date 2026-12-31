import type { MainToRenderer, RendererToMain } from '../../shared/ipc';

/**
 * Plan 3E: one Bridge, several windows (spec §1/§4). Pure: which renderer messages each window kind may send, how a
 * request is tagged with its window so the answer finds its way back, and which main → renderer messages each kind
 * receives. The aura is not on this channel at all (aura-ipc.ts, read-only).
 */
export type WindowKind = 'canvas' | 'dock' | 'aura' | 'session' | 'dialogs' | 'hud' | 'island';
export const WINDOW_KINDS: readonly WindowKind[] = ['canvas', 'dock', 'aura', 'session', 'dialogs', 'hud', 'island'];

type R = RendererToMain['type'];
const VOICE: R[] = ['voice_set', 'voice_download', 'voice_stop_speaking', 'voice_setup'];
const ROUTINES: R[] = ['routines_set', 'routines_delete', 'routines_run', 'routines_stop', 'spotify_search'];
/** Camera vision's two switches (camera, and "olhar pela câmera"; the Voz dialog: canvas and dialogs windows only; the dock, HUD and session windows cannot turn either on). */
const VISION: R[] = ['vision_set', 'vision_look_set'];
const BACKUP: R[] = ['backup_run', 'backup_auto_set', 'backup_auto_folder', 'restore_pick', 'restore_confirm', 'restore_cancel', 'restore_aside_delete'];
/** The "Sessões externas" dialog's main-handled messages (only the windows that show the dialogs). */
const EXTERNAL: R[] = ['chat_export_pick', 'external_copy', 'external_open_chat'];
/** Item 0: the first run's dialog (shown by the canvas and by the dialogs window; the dock only opens it through `dialog_open`). */
const FIRST_RUN: R[] = ['first_run_set'];
/** "Modelo local" (the Cérebro dialog's section): the canvas and the dialogs window only. */
const LOCAL_MODEL: R[] = ['local_model_refresh', 'local_model_download', 'local_model_cancel', 'local_model_remove', 'local_model_use', 'local_model_unfiltered'];

/** "Painel (HUD)": the dialog's choice and its show/hide button (the canvas and the dialogs window; the dock has no such item). */
const HUD_SETTINGS: R[] = ['hud_set', 'hud_toggle'];
// "Celular": only the windows that host the dialog
const REMOTE: R[] = ['remote_get', 'remote_enable', 'remote_disable', 'remote_unserve', 'remote_pair_start', 'remote_pair_cancel', 'remote_pair_decide', 'remote_device_remove', 'remote_risk_set'];

/** What each window kind may send (checked in main before Bridge.handleRenderer; the schemas stay strict after it). */
export const RENDERER_TYPES_FOR: Record<WindowKind, ReadonlySet<R>> = {
  canvas: new Set<R>(['request', 'layout:save', 'layout:load', 'pick-folder', 'pairing:start', 'daemon:retry', 'output:sync', ...VOICE, ...VISION, ...ROUTINES, ...BACKUP, ...EXTERNAL, ...FIRST_RUN, ...LOCAL_MODEL, 'mode_set', 'close_to_tray_set', 'pc_engine_set', 'effects3d_set', 'island_on_minimize_set', 'island_collapse', 'app_quit', 'frame_control', 'browser_decision', 'world_watch', ...HUD_SETTINGS, ...REMOTE]),
  dock: new Set<R>(['request', 'pairing:start', 'daemon:retry', 'voice_set', 'voice_stop_speaking', 'mode_set', 'app_quit', 'dialog_open', 'dock_resize', 'session_focus', 'pc_decision', 'pc_stop', 'island_collapse', 'world_watch', 'routines_run', 'routines_stop']),
  aura: new Set<R>(),
  session: new Set<R>(['request', 'output:sync', 'session:whoami']),
  dialogs: new Set<R>(['request', 'pick-folder', 'pairing:start', 'daemon:retry', ...VOICE, ...VISION, ...ROUTINES, ...BACKUP, ...EXTERNAL, ...FIRST_RUN, ...LOCAL_MODEL, 'mode_set', 'close_to_tray_set', 'pc_engine_set', 'effects3d_set', 'island_on_minimize_set', 'dialog_visible', 'session_focus', ...HUD_SETTINGS, ...REMOTE]),
  // the command panel is read-only plus focus: its read-only lists, the sessions' recent output, a click on a session and its own Esc
  hud: new Set<R>(['request', 'output:sync', 'session_focus', 'hud_close', 'island_collapse']),
  // island mode: its cards' answers, the mic, running a saved routine by id and its Parar, bringing a session to the front
  // and its own window; nothing else
  island: new Set<R>(['request', 'voice_set', 'routines_run', 'routines_stop', 'session_focus', 'island_restore', 'island_size', 'island_hit', 'island_drag']),
};

/**
 * The daemon requests the island may send: the lists behind its cards, counters and views, and the two answers of the cards
 * it shows (the daemon validates each again; a destructive one still needs the card's real click).
 */
export const ISLAND_REQUEST_TYPES: ReadonlySet<string> = new Set(['list_sessions', 'list_projects', 'list_brain_requests', 'list_permission_cards', 'list_memory_proposals', 'list_tasks', 'brain_confirm', 'answer_permission_card']);
export const allowsIslandRequest = (type: string): boolean => ISLAND_REQUEST_TYPES.has(type);

/**
 * The daemon requests the HUD may send: the lists it shows (sessions, projects for their names, the pending cards, the
 * tasks). Nothing here changes anything; every other request type is refused for this window.
 */
export const HUD_REQUEST_TYPES: ReadonlySet<string> = new Set(['list_sessions', 'list_projects', 'list_brain_requests', 'list_permission_cards', 'list_tasks', 'bridge_waits']);
export const allowsHudRequest = (type: string): boolean => HUD_REQUEST_TYPES.has(type);

/**
 * The daemon requests the dock may send: the store's re-lists, and the answers of the cards and toasts its bar shows.
 * Everything else it offers is a message to main (dialog_open, session_focus…); the dialogs window does the rest.
 */
export const DOCK_REQUEST_TYPES: ReadonlySet<string> = new Set([
  'list_sessions', 'list_projects', 'list_brain_requests', 'list_permission_cards', 'health', 'list_messages', 'list_memories', 'list_memory_proposals',
  'list_tasks', 'get_autonomy', 'get_vault_settings', 'vault_status', 'list_reflections', 'list_skill_proposals', 'list_skills',
  'bridge_waits', 'bridge_cancel', 'brain_confirm', 'resolve_memory_proposal', 'answer_permission_card', 'answer_rule_suggestion', 'undo_memory_auto', 'undo_skill_auto',
]);
export const allowsDockRequest = (type: string): boolean => DOCK_REQUEST_TYPES.has(type);

/**
 * The daemon requests a session window may send (M2: it renders untrusted pty output, so it gets the least it needs):
 * the page store's list (gone/ready; main filters the answer to the window's own session), the projects and autonomy
 * (the chip: a registered project's own level needs the project list), the terminal's keys and size, the strip's Parar,
 * the title bar's rename.
 */
/**
 * Fase 4: the changes panel of a session window is READ-ONLY (status and diff of its own session). Commit, draft, push and PR
 * belong to the canvas only: this page renders untrusted pty output, so it can neither ask for a card nor confirm one.
 */
const GIT_READ_REQUESTS = ['git_status', 'git_diff'] as const;
export const SESSION_REQUEST_TYPES: ReadonlySet<string> = new Set(['list_sessions', 'list_projects', 'get_autonomy', 'send_keys', 'resize_session', 'stop_session', 'remove_worktree', 'rename_session', ...GIT_READ_REQUESTS]);
/** Of those, the ones that act on a session: only on the window's own (main's registry, never the page's word). */
const SESSION_SCOPED: ReadonlySet<string> = new Set(['send_keys', 'resize_session', 'stop_session', 'remove_worktree', 'rename_session', ...GIT_READ_REQUESTS]);

/** Whether a session window showing `windowSessionId` may send this daemon request. */
export function allowsSessionRequest(windowSessionId: string, req: { type: string; sessionId?: string }): boolean {
  if (!SESSION_REQUEST_TYPES.has(req.type)) return false;
  return !SESSION_SCOPED.has(req.type) || req.sessionId === windowSessionId;
}

/**
 * A `list_sessions` answer as a session window receives it: only its own session (`windowSessionId`, main's registry),
 * without `initialPrompt` — other sessions' titles, roots and prompts never reach a page that renders untrusted output.
 * Anything that is not an array (an error result) is returned as is.
 */
export function ownSessionList(result: unknown, windowSessionId: string): unknown {
  if (!Array.isArray(result)) return result;
  return result.flatMap((s: unknown) => {
    if (typeof s !== 'object' || s === null || (s as { id?: unknown }).id !== windowSessionId) return [];
    const { initialPrompt: _prompt, ...rest } = s as Record<string, unknown>;
    return [rest];
  });
}

/**
 * A list answer as the HUD receives it: every session (the panel shows them all), but without the `initialPrompt` field.
 * This is list hygiene (the HUD does not need that field), NOT confidentiality: the HUD legitimately shows sessions' recent
 * output, which can quote the prompt. Anything that is not an array (an error result) passes as is.
 */
export function hudSessionList(result: unknown): unknown {
  if (!Array.isArray(result)) return result;
  return result.map((s: unknown) => {
    if (typeof s !== 'object' || s === null || !('initialPrompt' in s)) return s;
    const { initialPrompt: _prompt, ...rest } = s as Record<string, unknown>;
    return rest;
  });
}

/** A main → renderer message as the HUD receives it: a `session_update` push loses the `initialPrompt` field (list hygiene, not confidentiality); anything else is untouched. */
export function hudPush(msg: MainToRenderer): MainToRenderer {
  if (msg.type !== 'push' || msg.msg.type !== 'session_update') return msg;
  const { initialPrompt: _prompt, ...session } = msg.msg.session;
  return { ...msg, msg: { ...msg.msg, session } };
}

/** `w<contentsId>:` (the page's first load) or `w<contentsId>.<generation>:` (a later load of the same window). */
const TAG = /^w(\d+)(?:\.(\d+))?:(.+)$/;
/** The id schema's bound (shared/ipc.ts `id`): a tagged id must still fit it, or the Bridge's own parse refuses it unanswered. */
export const MAX_TAGGED_ID = 64;

const tagged = (id: string, contentsId: number, gen: number): string => (gen === 0 ? `w${contentsId}:${id}` : `w${contentsId}.${gen}:${id}`);

/**
 * A request (or folder pick) from window `contentsId`, page load `gen`: its id carries both, so the answer goes back to
 * that window alone, and only while it still shows the same load of its page (an answer to a previous load is dropped).
 */
export function tagRequest(msg: RendererToMain, contentsId: number, gen = 0): RendererToMain {
  if (msg.type === 'request' || msg.type === 'pick-folder') return { ...msg, id: tagged(msg.id, contentsId, gen) };
  return msg;
}

/** Whether the message's id, once tagged with its window and load, still fits the id schema (messages without an id: true). */
export function tagFits(msg: RendererToMain, contentsId: number, gen = 0): boolean {
  if (msg.type !== 'request' && msg.type !== 'pick-folder') return true;
  return tagged(msg.id, contentsId, gen).length <= MAX_TAGGED_ID;
}

/** A Bridge answer: its window, the page load it was asked from, and the renderer's own id; undefined when not routable. */
export function routeResponse(msg: MainToRenderer): { to: number; gen: number; msg: MainToRenderer } | undefined {
  if (msg.type !== 'response') return undefined;
  const m = TAG.exec(msg.id);
  if (!m) return undefined;
  return { to: Number(m[1]), gen: m[2] === undefined ? 0 : Number(m[2]), msg: { ...msg, id: m[3]! } };
}

type M = MainToRenderer['type'];
const SHARED: M[] = ['conn', 'pairing', 'push', 'voice_state', 'vision_state', 'routines_state', 'backup_state', 'external_state', 'appearance', 'first_run_state'];
const DOCK = new Set<M>([...SHARED, 'notice', 'voice_utterance', 'voice_utterance_result', 'pc_state', 'open_menu', 'hud_world']);
const DIALOGS = new Set<M>([...SHARED, 'routines_refused', 'focus_task', 'open_dialog', 'close_dialog', 'hud_state', 'local_model_state', 'spotify_results', 'remote_state']);
const NOT_CANVAS = new Set<M>(['open_dialog', 'close_dialog', 'session_id', 'pc_state', 'hud_stats', 'hud_look', 'hud_palm']);
/** The pushes the HUD renders: sessions (and their output), the pending cards, the tasks, the conversation and the bridge waits (read-only: it cannot cancel). */
const HUD_PUSHES = new Set(['event', 'session_update', 'brain_request', 'brain_request_resolved', 'permission_card', 'permission_card_resolved', 'task_update', 'brain_message', 'brain_status', 'bridge_wait']);
/** What the HUD gets besides pushes: connection, voice and camera state, routines, the spoken lines, the saved Efeitos 3D, its own stats and camera signals. */
const HUD = new Set<M>(['conn', 'pairing', 'appearance', 'voice_state', 'vision_state', 'routines_state', 'voice_utterance', 'voice_utterance_result', 'output:snapshot', 'hud_stats', 'hud_world', 'hud_look', 'hud_palm']);

const ISLAND = new Set<M>(['conn', 'appearance', 'voice_state', 'voice_utterance', 'voice_utterance_result', 'routines_state', 'hud_world']);
/** The pushes the island renders: the sessions, the tasks, the cards, the conversation's caption and the notices. No output. */
const ISLAND_PUSHES = new Set(['session_update', 'brain_request', 'brain_request_resolved', 'permission_card', 'permission_card_resolved', 'brain_message', 'brain_status', 'memory_proposal', 'memory_proposal_resolved', 'paired_client', 'task_update']);

/** Whether a main → renderer message (never a `response`: those are routed) reaches a window of this kind. */
export function allowsMessage(kind: WindowKind, msg: MainToRenderer, sessionId?: string): boolean {
  // the brain's proposed commit message fills the Mudanças panel of the main window: no other window gets it
  if (msg.type === 'push' && msg.msg.type === 'git_proposal') return kind === 'canvas';
  // the brain's abrir_tela opens a dialog: only the windows that host them (the canvas / island window and the dialogs window), never the dock, the HUD or a session
  if (msg.type === 'push' && msg.msg.type === 'open_screen') return kind === 'canvas' || kind === 'dialogs';
  // the session board carries every session's title and folder: only the windows that draw the list
  if (msg.type === 'push' && msg.msg.type === 'session_board_update') return kind === 'canvas' || kind === 'dialogs';
  switch (kind) {
    case 'aura':
      return false;
    case 'canvas':
      return !NOT_CANVAS.has(msg.type);
    case 'dock':
      return DOCK.has(msg.type);
    case 'dialogs':
      return DIALOGS.has(msg.type);
    case 'hud':
      return msg.type === 'push' ? HUD_PUSHES.has(msg.msg.type) : HUD.has(msg.type);
    case 'island':
      return msg.type === 'push' ? ISLAND_PUSHES.has(msg.msg.type) : ISLAND.has(msg.type);
    case 'session': {
      if (msg.type === 'conn' || msg.type === 'appearance') return true;
      if (msg.type === 'session_id' || msg.type === 'output:snapshot') return msg.sessionId === sessionId;
      if (msg.type !== 'push') return false;
      const m = msg.msg;
      if (m.type === 'event') return m.stored.sessionId === sessionId;
      if (m.type === 'session_update') return m.session.id === sessionId;
      return m.type === 'autonomy_update';
    }
  }
}
