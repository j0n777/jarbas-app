/**
 * Typed IPC between the renderer and the main process. Both directions are validated with these schemas (preload
 * before sending and on receipt, main on receipt and before emitting). Shared by main, preload and renderer (types).
 *
 * Never import Node or Electron modules here: the preload bundles this file into a sandboxed script.
 */
import {
  BackupAutoFolderRequest,
  BackupAutoSetRequest,
  BackupRunRequest,
  BackupState,
  ChatExportPickRequest,
  ClientMessage,
  type ClientMessageInput,
  ExternalCopyRequest,
  ExternalOpenChatRequest,
  ExternalState,
  FirstRunSetRequest,
  FirstRunState,
  RestoreAsideDeleteRequest,
  RestoreCancelRequest,
  RestoreConfirmRequest,
  RestorePickRequest,
  RoutinesDeleteRequest,
  RoutinesRunRequest,
  RoutinesSetRequest,
  RoutinesStopRequest,
  RoutinesState,
  SpotifySearchRequest,
  SpotifySearchResult,
  ServerMessage,
  VOICE_TEXT_MAX,
  VoiceDownloadRequest,
  VoiceSetRequest,
  VoiceSetupRequest,
  VoiceState,
  VoiceStopSpeakingRequest,
} from '@jarbas/protocol';
import { z } from 'zod';
import { RemoteUiMessages, RemoteView } from './remote-ipc';
import { VisionState } from './vision-ipc';

/** The only Electron IPC channels in use. */
export const IPC_RENDERER_TO_MAIN = 'jarbas:r2m';
export const IPC_MAIN_TO_RENDERER = 'jarbas:m2r';

/**
 * Daemon requests the renderer may make. Deliberately absent: `shutdown` (main only, on quit), `pair_request` (main,
 * via `pairing:start`), `respond_permission` (Claude asks are answered inside the terminal), `remove_project`, and
 * `voice_event` (Plan 3B: main's VoiceService reports voice events through its own client only — never add it here;
 * its schema carries a refinement, so it has no `.omit()` and would also break the derivation below). Plan 3S-1:
 * `snapshot_db` and `audit_event` are main's BackupService's own (its control client only) — never add them here.
 * Plan 3S-2: `register_chat_export` is main's ChatExportService's own (its control client, after the native file
 * picker; the renderer never sends a path nor the parsed conversations) — never add it here.
 */
export const RENDERER_REQUEST_TYPES = [
  'list_sessions',
  'list_projects',
  'list_brain_requests',
  'spawn_session',
  'send_keys',
  'send_input',
  'stop_session',
  // Fase 4 (additive, control only): removes the isolated branch of a stopped session (the daemon refuses while work is pending).
  'remove_worktree',
  // "Reabrir" of a terminal lost on restart (additive, control only): the daemon picks the folder (its worktree when it can vouch for it).
  'reopen_session',
  // Fase 4 (additive, control only): the diff panel and Commit / Push / PR of a session's folder (push and PR answer a card first; the daemon checks the card's id).
  'git_status',
  'git_diff',
  'git_draft_message',
  'git_commit',
  'git_push',
  'git_pr',
  'resize_session',
  'replay',
  'brain_say',
  'brain_stop',
  'brain_reset',
  'brain_confirm',
  'register_project',
  'get_rules',
  'set_rules',
  'health',
  'pair_confirm',
  // Plan 3M-1 (protocol v5, control only): history, memories, proposals and the Alma.
  'list_messages',
  'search_messages',
  'delete_conversation',
  'delete_all_history',
  'new_conversation',
  'list_memories',
  'add_memory',
  'update_memory',
  'delete_memory',
  'list_memory_proposals',
  'resolve_memory_proposal',
  'get_soul',
  'set_soul',
  // Plan 3M-2 (protocol v5 part 2, control only): tasks and the Obsidian export (a folder from the native picker only).
  'list_tasks',
  'get_task',
  'create_task',
  'update_task',
  'archive_task',
  'delete_task',
  'add_task_note',
  'link_session',
  'unlink_session',
  'export_obsidian',
  // Plan 3M-3 (protocol v5 part 3, control only): autonomy levels. Raising to "Autônomo total" also needs main's native
  // confirmation (Bridge.confirmAutonomy).
  'get_autonomy',
  'set_autonomy',
  // "Aprovação por missão" per project (control only): the user's switch in the Autonomia dialog, turned on by a real click.
  'set_mission_approval',
  'set_mission_decider',
  // "Aceitar minha voz também em pedido destrutivo": the switch in the same dialog, turned on by a real click.
  'set_voice_risk',
  // Plan 3S-2 (v8 additive, control only): the user's sessions in other tools, by externalId only (never a path).
  // `register_chat_export` is main's ChatExportService's own (its control client, after the native file picker) — never add it here.
  'list_external_sessions',
  'import_session',
  'handoff_summary',
  // Item 0 (v8 additive, control only): accounts (read-only status; the login terminal takes a provider enum and nothing
  // else), the external-session index and its scope, and session names. Ids, enums and short strings only.
  'get_accounts',
  'open_account_login',
  'get_external_index',
  'set_external_index',
  'rename_session',
  'rename_external_session',
  // Permissions that Jarbas learns (v9 additive, control only): the card's buttons, the learned-rule list and the usage
  // style. The renderer sends the DECISION only: the daemon recomputes what a rule would store, so no text of a rule
  // travels from here. `respond_permission` stays absent (the adapters' asks are answered in the terminal).
  'answer_permission_card',
  'list_permission_cards',
  'remove_learned_rule',
  'answer_rule_suggestion',
  'get_permission_style',
  'set_permission_style',
  // The brain's model (control only): read and written by the interface; a change restarts the brain on its next turn.
  'get_brain_model',
  'set_brain_model',
  // Which brain runs (additive, control only): the Claude CLI or an API. brain_set_key carries a write-only value: main encrypts it
  // with the OS vault after the daemon accepted it, and no answer ever carries one back (the renderer only learns "key set").
  'get_brain_settings',
  'set_brain_settings',
  // Grok Bot and Muse (control only). grok_set_key carries a write-only value: main encrypts it and never sends it back.
  'grok_status',
  'grok_settings_set',
  'grok_set_key',
  'grok_send',
  'grok_replies',
  'grok_read',
  'muse_status',
  'muse_set_enabled',
  'muse_ask',
  'brain_set_key',
  'brain_test',
  // The Jev request router (control only): its settings and the last decisions (codes only). The catalog of phrase routines is attached by main, never the renderer.
  'get_router_settings',
  'set_router_settings',
  // "Conexões" (user-registered MCP servers, control only). mcp_set_secret carries a write-only value: main encrypts it with the
  // OS vault before the daemon gets it, and no answer ever carries one back.
  'mcp_list',
  'mcp_add',
  'mcp_update',
  'mcp_remove',
  'mcp_set_secret',
  'mcp_test',
  // Front 3 (v8 additive, control only): the vault, the reflections and the automatic-memory undo. The vault folder is forwarded
  // only when the native picker returned it in this session. The automatic memory is a plain switch (no confirmation): the grounding check protects it.
  'get_vault_settings',
  'set_vault_settings',
  'vault_status',
  'vault_refresh_map',
  'list_reflections',
  'reflect_now',
  'create_task_from_reflection',
  'list_skill_proposals',
  'dismiss_skill_proposal',
  'undo_memory_auto',
  'list_memory_discards',
  'restore_memory_discard',
  // Front 4 (v9, control only): the installed skills (read) and "Rodar" (the daemon builds the prompt; `via` is omitted below: only main's routine runner labels it)
  'list_skills',
  'run_skill',
  'get_skill',
  'set_skill_flags',
  'remove_skill',
  'restore_skill_version',
  'undo_skill_auto',
  'preview_skill_proposal',
  'skill_preview',
  // approving something from outside (GitHub, Hermes, an altered copy) and adding a source also need main's native confirmation (Bridge)
  'skill_approve',
  'list_skill_sources',
  'add_skill_source',
  'remove_skill_source',
  'browse_skill_source',
  'preview_skill_from_source',
  'check_skill_update',
  // "Outros agentes" (control only): the bridges to other agents. hermes_ask carries the user's own typed text; "Enviar" is the confirmation.
  'bridges_state',
  'bridge_waits',
  'bridge_cancel',
  'hermes_profiles',
  'hermes_sessions',
  'hermes_ask',
  // The session board (control only): groups, "emoji + name", pin and hide, by { source, id } only (never a path); a
  // proposal changes nothing until board_apply.
  'get_session_board',
  'board_group_create',
  'board_group_update',
  'board_group_delete',
  'board_group_order',
  'board_items_set',
  'board_propose',
  'board_apply',
  'board_undo',
  'board_offer_later',
] as const satisfies readonly ClientMessage['type'][];
export type RendererRequestType = (typeof RENDERER_REQUEST_TYPES)[number];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RequestOutput = DistributiveOmit<Extract<ClientMessage, { type: RendererRequestType }>, 'reqId'>;
type RequestInput = DistributiveOmit<Extract<ClientMessageInput, { type: RendererRequestType }>, 'reqId'>;

const allowedTypes: ReadonlySet<string> = new Set(RENDERER_REQUEST_TYPES);
type AnyOption = z.ZodObject<{ type: z.ZodLiteral<string>; reqId: z.ZodString }>;
const requestOptions = (ClientMessage.options as unknown as readonly AnyOption[])
  .filter((o) => allowedTypes.has(o.shape.type.value))
  // brain_say without `origin` (Plan 3B): only main's VoiceService says a text was spoken (Bridge.sayVoice) and only the routine runner says a routine sent it (Bridge.sayRoutine); the routine catalog (`routines`) is attached by main (RoutineService.catalog), never claimed by the renderer
  .map((o) => (o.shape.type.value === 'brain_say' ? o.omit({ reqId: true, origin: true, routines: true, skipRouter: true } as never) : o.shape.type.value === 'run_skill' ? o.omit({ reqId: true, via: true } as never) : o.omit({ reqId: true })).strict());
if (requestOptions.length !== RENDERER_REQUEST_TYPES.length) throw new Error('ipc: renderer request allowlist out of sync with the protocol');

/** A daemon request from the renderer: the protocol's own schema for that type, minus `reqId`, unknown keys rejected. */
export const RendererRequest = z.discriminatedUnion(
  'type',
  requestOptions as unknown as [(typeof requestOptions)[number], ...(typeof requestOptions)[number][]],
) as unknown as z.ZodType<RequestOutput, RequestInput>;
export type RendererRequest = RequestOutput;

const finite = (min: number, max: number) => z.number().finite().min(min).max(max);
const COORD = 1_000_000;

export const WindowLayout = z
  .object({
    x: finite(-COORD, COORD),
    y: finite(-COORD, COORD),
    w: finite(50, 10_000),
    h: finite(50, 10_000),
    z: z.number().int().min(0).max(1_000_000).optional(),
    minimized: z.boolean().optional(),
    maximized: z.boolean().optional(),
  })
  .strict();
export type WindowLayout = z.infer<typeof WindowLayout>;

/** Canvas layout persisted in userData. Window positions are keyed by session id. */
export const Layout = z
  .object({
    version: z.literal(1),
    zoom: finite(0.1, 4),
    pan: z.object({ x: finite(-COORD, COORD), y: finite(-COORD, COORD) }).strict(),
    windows: z
      .record(z.string().min(1).max(128), WindowLayout)
      .refine((w) => Object.keys(w).length <= 1000, { message: 'too many windows' }),
    /** Finished sessions whose window the user closed: the daemon still lists them, the canvas does not reopen them. */
    closed: z.array(z.string().min(1).max(128)).max(1000).optional(),
    /** Window arrangement: automatic tiling (default when absent) or free. */
    mode: z.enum(['mosaico', 'livre']).optional(),
    /** The master's share of the width in mosaico mode. */
    ratio: finite(0.25, 0.8).optional(),
  })
  .strict();
export type Layout = z.infer<typeof Layout>;

export const DEFAULT_LAYOUT: Layout = Object.freeze({ version: 1, zoom: 1, pan: Object.freeze({ x: 0, y: 0 }), windows: Object.freeze({}) }) as Layout;

const id = z.string().min(1).max(64);
/** What a picked folder is for: main only accepts it for that purpose (a project folder cannot become the vault). */
export const FolderPurpose = z.enum(['project', 'export', 'vault']);
export type FolderPurpose = z.infer<typeof FolderPurpose>;

/** Plan 3E: the two ways of using the app (appearance.json `mode`; the old `translucent` flag is retired). */
export const AppearanceMode = z.enum(['canvas', 'system']);
export type AppearanceMode = z.infer<typeof AppearanceMode>;

/** "Efeitos 3D" (appearance.json `effects3d`): the WebGL reactor core on the orb — `ligado`, `leve` (no extra glow layer, thin particles) or `desligado` (the CSS orb). */
export const Effects3D = z.enum(['ligado', 'leve', 'desligado']);
export type Effects3D = z.infer<typeof Effects3D>;

/** The dialogs the island/dock quick actions open (the renderer's `state.dialog.kind`; shared so the dock can ask main for one). */
export const DialogKindSchema = z.enum(['new_session', 'register_project', 'project_rules', 'memories', 'soul', 'tasks', 'autonomy', 'voice', 'voice_setup', 'routines', 'backup', 'external', 'first_run', 'connections', 'brain', 'vault', 'reflections', 'skills', 'help', 'commands', 'hud', 'agents', 'remote', 'sessions']);
export type DialogKind = z.infer<typeof DialogKindSchema>;
/** The inner tab a quick action may ask for: the camera indicator opens Voz on Câmera. A closed list, never free text. */
export const DialogTabSchema = z.enum(['camera']);
export type DialogTab = z.infer<typeof DialogTabSchema>;
const sessionId = z.string().min(1).max(128);

/** "Painel (HUD)": which display it fills — `auto` (the one without the canvas) or a display id as Electron reports it. */
/** `auto`, or an Electron display id. Real ids are large (Windows: 318067992, 3898724026 — above 2^31), so any non-negative safe integer goes; a display that does not exist is refused by the window manager. */
export const HudDisplayPref = z.union([z.literal('auto'), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)]);
export type HudDisplayPref = z.infer<typeof HudDisplayPref>;
/** What the "Painel (HUD)" dialog shows (main → renderer): the saved choice, the displays that exist now and whether the HUD is on screen. */
export const HudState = z
  .object({
    /** The effective on/off (the saved choice, or the default: on with a second display). With one display the HUD opens only by the shortcut. */
    enabled: z.boolean(),
    display: HudDisplayPref,
    displays: z.array(z.object({ id: z.number().int(), label: z.string().max(80), primary: z.boolean() }).strict()).max(16),
    /** The HUD window is on screen right now. */
    visible: z.boolean(),
    /** Only one display: the HUD is an overlay opened by Ctrl+Shift+H (Esc closes it). */
    single: z.boolean(),
  })
  .strict();
export type HudState = z.infer<typeof HudState>;
/** CPU and memory as main reads them from Node's `os`, pushed every 2 s while the HUD is on screen; GPU only where nvidia-smi answers. */
export const HudStats = z
  .object({ cpu: z.number().min(0).max(100), memUsedPct: z.number().min(0).max(100), memUsedMb: z.number().int().nonnegative(), memTotalMb: z.number().int().nonnegative(), gpu: z.number().min(0).max(100).optional() })
  .strict();
export type HudStats = z.infer<typeof HudStats>;

export const WORLD_HEADLINES_MAX = 6;
export const WORLD_TITLE_MAX = 160;
export const WORLD_PLACE_MAX = 60;
const worldLevel = z.number().int().min(0).max(5);
const HudWorldHeadline = z.object({ title: z.string().min(1).max(WORLD_TITLE_MAX), place: z.string().max(WORLD_PLACE_MAX).optional(), at: z.number().int().positive() }).strict();
export type HudWorldHeadline = z.infer<typeof HudWorldHeadline>;
/** "Mundo agora": End Times Monitor's indexes and headlines as main fetched them (third-party text, shown as text only). */
export const HudWorld = z.object({ omega: worldLevel.optional(), tension: worldLevel.optional(), headlines: z.array(HudWorldHeadline).max(WORLD_HEADLINES_MAX), stale: z.boolean() }).strict();
export type HudWorld = z.infer<typeof HudWorld>;

/**
 * "Modelo local" (Menu → Capacidades → Cérebro): what the renderer may ask (only catalog ids and booleans: never a path, a URL or a command) and
 * what it sees (main's view of the managed llama.cpp: hardware, up to three cards, the download, the server). Handled by main's LocalModelController.
 */
export const LocalModelId = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/);
export const LocalModelView = z
  .object({
    hardware: z
      .object({ gpu: z.string().max(120).optional(), vramTotalMb: z.number().int().nonnegative().optional(), vramFreeMb: z.number().int().nonnegative().optional(), ramTotalMb: z.number().int().nonnegative(), ramFreeMb: z.number().int().nonnegative() })
      .strict()
      .optional(),
    cards: z
      .array(
        z
          .object({
            tag: z.enum(['rapido', 'equilibrado', 'qualidade', 'instalado']),
            id: LocalModelId,
            label: z.string().max(120),
            params: z.string().max(20),
            modelBytes: z.number().int().nonnegative(),
            /** What is still to download of the llama.cpp runtime (0 once it is installed). */
            runtimeBytes: z.number().int().nonnegative(),
            fit: z.enum(['gpu', 'gpu_sem_voz', 'cpu']),
            reason: z.string().max(400),
            unfiltered: z.boolean(),
            host: z.string().max(80),
            installed: z.boolean(),
          })
          .strict(),
      )
      .max(3),
    download: z.object({ id: LocalModelId, receivedBytes: z.number().nonnegative(), totalBytes: z.number().nonnegative() }).strict().optional(),
    server: z.enum(['stopped', 'starting', 'ready', 'failed']),
    serverDetail: z.string().max(2000).optional(),
    modelId: LocalModelId.optional(),
    includeUnfiltered: z.boolean(),
    refreshing: z.boolean(),
    error: z.string().max(500).optional(),
    /** The model the active brain points at right now (Personalizado on the managed server), when the Jarbas applied it. */
    brainModelId: LocalModelId.optional(),
  })
  .strict();
export type LocalModelView = z.infer<typeof LocalModelView>;

export const RendererToMain = z.discriminatedUnion('type', [
  // "Celular" (remote access): the dialog's clicks (shared/remote-ipc.ts)
  ...RemoteUiMessages,
  z.object({ type: z.literal('request'), id, req: RendererRequest }).strict(),
  z.object({ type: z.literal('layout:save'), layout: Layout }).strict(),
  z.object({ type: z.literal('layout:load') }).strict(),
  /** Native folder picker (purpose: project when absent); answered with `response { id, ok, result: { path } }` (path absent when cancelled). */
  z.object({ type: z.literal('pick-folder'), id, purpose: FolderPurpose.optional() }).strict(),
  /** Asks the daemon (with the read credential) to show a pairing code in an OS notification. */
  z.object({ type: z.literal('pairing:start') }).strict(),
  /** After the supervisor gave up (`conn: error`): try to start the daemon again. */
  z.object({ type: z.literal('daemon:retry') }).strict(),
  /** Sent once at page start: main answers with one `output:snapshot` per session it has output for. */
  z.object({ type: z.literal('output:sync') }).strict(),
  /*
   * Voice (Plan 3B), handled by main itself (never forwarded to the daemon): the protocol's strict schemas. Settings
   * only: nothing here reaches autonomy, projects, rules, pairing or memory. In zod 4 the refined voice_set stays a
   * ZodObject, so the discriminated union accepts it.
   */
  VoiceSetRequest,
  /** One item of the fixed engine table (spec §6): only after the user's click on "Baixar". */
  VoiceDownloadRequest,
  VoiceStopSpeakingRequest,
  /** Plan 3B.1: one click in the voice assistant (strict, no path: every folder and argv is main's). */
  VoiceSetupRequest,
  /*
   * Plan 3R: the "Rotinas" dialog (the only way a routine is created, edited, deleted or run by hand). Handled by main's
   * RoutineService, never forwarded to the daemon; the brain never sees them. Strict: never lastRunAt, never an action
   * outside the closed list.
   */
  RoutinesSetRequest,
  RoutinesDeleteRequest,
  RoutinesRunRequest,
  RoutinesStopRequest,
  SpotifySearchRequest,
  /** Camera vision (opt-in): the Voz dialog's switch. Handled by main's VisionService, never forwarded to the daemon; the camera is only ever opened by this click. */
  z.object({ type: z.literal('vision_set'), enabled: z.boolean() }).strict(),
  /**
   * "Deixar o Jarbas olhar pela câmera": the second, separate switch (off by default). Handled by main's VisionService (which asks
   * a native question when it is turned on), never forwarded to the daemon; only the canvas and dialogs windows may send it.
   */
  z.object({ type: z.literal('vision_look_set'), enabled: z.boolean() }).strict(),
  /*
   * Plan 3S-1: the "Backup" dialog. Handled by main's BackupService, never forwarded to the daemon. No path ever
   * travels here: folders come from main's native dialog; the restore needs the pending id and the literal word.
   */
  BackupRunRequest,
  BackupAutoSetRequest,
  BackupAutoFolderRequest,
  RestorePickRequest,
  RestoreConfirmRequest,
  RestoreCancelRequest,
  RestoreAsideDeleteRequest,
  /** Plan 3S-2: "Importar exportação do claude.ai…" — main opens the native file picker and reads the file itself. */
  ChatExportPickRequest,
  /**
   * Plan 3S-2: "Copiar comando" / "Copiar link" / "Abrir no navegador" — a fixed target and a UUID only; main builds the
   * text (`claude --resume <id>`, the claude.ai link) itself and opens only https://claude.ai/chat/<uuid>.
   */
  ExternalCopyRequest,
  ExternalOpenChatRequest,
  /*
   * "Modelo local": the Cérebro dialog's section. Handled by main's LocalModelController (never the daemon, except the brain settings main applies itself).
   * Downloads start only from `local_model_download` (a click after the confirmation); `local_model_use` starts the server and makes it the brain.
   */
  z.object({ type: z.literal('local_model_refresh') }).strict(),
  z.object({ type: z.literal('local_model_download'), id: LocalModelId }).strict(),
  z.object({ type: z.literal('local_model_cancel') }).strict(),
  z.object({ type: z.literal('local_model_remove'), id: LocalModelId }).strict(),
  z.object({ type: z.literal('local_model_use'), id: LocalModelId }).strict(),
  z.object({ type: z.literal('local_model_unfiltered'), on: z.boolean() }).strict(),
  /** Item 0: the guided first run finished or skipped — main saves first-run.json (never the daemon), audits and pushes the state back. */
  FirstRunSetRequest,
  /** Plan 3E: "Modo canvas" / "Modo sistema" — main saves appearance.json, audits and swaps the windows (no relaunch). */
  z.object({ type: z.literal('mode_set'), mode: AppearanceMode }).strict(),
  /** "Fechar a janela mantém o Jarbas rodando" (appearance.json `closeToTray`): main saves it and pushes `appearance` back. */
  z.object({ type: z.literal('close_to_tray_set'), on: z.boolean() }).strict(),
  /** "Motor experimental (Windows-MCP)" (pc-engine.json): main saves it and pushes `appearance` back. */
  z.object({ type: z.literal('pc_engine_set'), engine: z.enum(['jarbas', 'windows-mcp']) }).strict(),
  /** "Efeitos 3D" (appearance.json `effects3d`): main saves it and pushes `appearance` back. */
  z.object({ type: z.literal('effects3d_set'), mode: Effects3D }).strict(),
  /** "Minimizar recolhe para a ilha" (appearance.json `islandOnMinimize`): main saves it and pushes `appearance` back. */
  z.object({ type: z.literal('island_on_minimize_set'), on: z.boolean() }).strict(),
  /** "Recolher para a ilha": every window is put away and the island shows (canvas, dock and HUD). */
  z.object({ type: z.literal('island_collapse') }).strict(),
  /** The island's "Abrir Jarbas" (`then`: also open the Menu or show the panel). Island only, like the three below. */
  z.object({ type: z.literal('island_restore'), then: z.enum(['menu', 'hud']).optional() }).strict(),
  /** The island's content height: main grows its window only for a tall card. */
  z.object({ type: z.literal('island_size'), height: z.number().int().min(1).max(4000) }).strict(),
  /** The pointer is over the pill (the window takes the mouse) or left it (it lets the mouse through). */
  z.object({ type: z.literal('island_hit'), on: z.boolean() }).strict(),
  /** A horizontal drag of the pill; `done` on release (the position is saved). */
  z.object({ type: z.literal('island_drag'), dx: z.number().finite().min(-20_000).max(20_000), done: z.boolean() }).strict(),
  /** "Sair do Jarbas" (Menu → Sistema): the same graceful quit as the tray's item. The canvas and the dock only. */
  z.object({ type: z.literal('app_quit') }).strict(),
  /*
   * Plan 3E, the system mode's windows (main's WindowManager; never the daemon). Only the window kind each one belongs
   * to may send it (RENDERER_TYPES_FOR in main/windows/routing.ts): the dock opens dialogs, resizes itself and focuses
   * a session's window; the dialogs page reports whether a dialog is shown; a session window asks which session it is.
   */
  z.object({ type: z.literal('dialog_open'), kind: DialogKindSchema, tab: DialogTabSchema.optional() }).strict(),
  z.object({ type: z.literal('dialog_visible'), open: z.boolean() }).strict(),
  z.object({ type: z.literal('dock_resize'), width: z.number().int().min(200).max(4000), height: z.number().int().min(44).max(900) }).strict(),
  z.object({ type: z.literal('session_focus'), sessionId }).strict(),
  /** "Painel (HUD)" (Menu → Sistema): ligado/desligado and the display; main saves hud.json and pushes `hud_state`. */
  z.object({ type: z.literal('hud_set'), enabled: z.boolean().optional(), display: HudDisplayPref.optional() }).strict().refine((m) => m.enabled !== undefined || m.display !== undefined, { message: 'empty hud_set' }),
  /** Shows or hides the HUD now (the dialog's button; the shortcut and the tray do the same in main). */
  z.object({ type: z.literal('hud_toggle') }).strict(),
  /** The HUD's own Esc: closes the single-display overlay. The HUD window alone may send it. */
  z.object({ type: z.literal('hud_close') }).strict(),
  z.object({ type: z.literal('session:whoami') }).strict(),
  /** A "Mundo" view of the canvas or the dock is open (`on`) or was closed: the world feed runs only while one is. */
  z.object({ type: z.literal('world_watch'), on: z.boolean() }).strict(),
  /** The canvas window's own controls (it has no native frame): minimize, maximize/restore, close. The action only; the canvas window alone may send it. */
  z.object({ type: z.literal('frame_control'), action: z.enum(['minimize', 'toggle_maximize', 'close']) }).strict(),
  /** The Navegador pane's bar: the user's real click on [Clicar] (`click: true`) or [Cancelar] for the final action main is holding. Canvas only. */
  z.object({ type: z.literal('browser_decision'), id: z.string().min(1).max(64), click: z.boolean() }).strict(),
  /** The dock's Computador bar: the user's real click on [Clicar] (`click: true`) or [Cancelar] for the desktop action main is holding. Dock only. */
  z.object({ type: z.literal('pc_decision'), id: z.string().min(1).max(64), click: z.boolean() }).strict(),
  /** The dock's [Parar] while the Jarbas uses the computer: cancels what is held and stops the Computador tools for a while. Dock only. */
  z.object({ type: z.literal('pc_stop') }).strict(),
]);
export type RendererToMain = z.infer<typeof RendererToMain>;
export type RendererToMainInput = z.input<typeof RendererToMain>;
/** The renderer's voice messages, handed by the Bridge to main's VoiceService. */
export type VoiceRendererMessage = Extract<RendererToMain, { type: 'voice_set' | 'voice_download' | 'voice_stop_speaking' | 'voice_setup' }>;
/** The renderer's local-model messages, handed by the Bridge to main's LocalModelController. */
export type LocalModelRendererMessage = Extract<RendererToMain, { type: 'local_model_refresh' | 'local_model_download' | 'local_model_cancel' | 'local_model_remove' | 'local_model_use' | 'local_model_unfiltered' }>;
/** The renderer's vision switch, handed by the Bridge to main's VisionService. */
export type VisionRendererMessage = Extract<RendererToMain, { type: 'vision_set' }>;
/** The renderer's "olhar pela câmera" switch, handed by the Bridge to main's VisionService. */
export type VisionLookMessage = Extract<RendererToMain, { type: 'vision_look_set' }>;
/** The renderer's routine messages, handed by the Bridge to main's RoutineService. */
export type RoutinesRendererMessage = Extract<RendererToMain, { type: 'routines_set' | 'routines_delete' | 'routines_run' | 'routines_stop' }>;
/** The renderer's backup messages, handed by the Bridge to main's BackupService. */
export type BackupRendererMessage = Extract<RendererToMain, { type: 'backup_run' | 'backup_auto_set' | 'backup_auto_folder' | 'restore_pick' | 'restore_confirm' | 'restore_cancel' | 'restore_aside_delete' }>;
/** The renderer's external-sessions messages, handed by the Bridge to main (ChatExportService; the clipboard/link handler). */
export type ExternalRendererMessage = Extract<RendererToMain, { type: 'chat_export_pick' | 'external_copy' | 'external_open_chat' }>;
/** The renderer's first-run choice, handled by main itself. */
export type FirstRunRendererMessage = Extract<RendererToMain, { type: 'first_run_set' }>;
/** The renderer's mode switch, handled by main itself. */
export type AppearanceRendererMessage = Extract<RendererToMain, { type: 'mode_set' | 'close_to_tray_set' | 'pc_engine_set' | 'effects3d_set' | 'island_on_minimize_set' }>;
/** The Navegador pane's decision on a held final click, handled by main's BrowserController. */
export type BrowserRendererMessage = Extract<RendererToMain, { type: 'browser_decision' }>;
/** The dock's Computador bar (decision on a held desktop action, or Parar), handled by main's PcController. */
export type PcRendererMessage = Extract<RendererToMain, { type: 'pc_decision' | 'pc_stop' }>;
/** Plan 3E: the window messages, handed by the Bridge to main's WindowManager. */
export type WindowsRendererMessage = Extract<RendererToMain, { type: 'dialog_open' | 'dialog_visible' | 'dock_resize' | 'session_focus' | 'session:whoami' | 'frame_control' | 'app_quit' | 'hud_set' | 'hud_toggle' | 'hud_close' | 'island_collapse' | 'island_restore' | 'island_size' | 'island_hit' | 'island_drag' | 'world_watch' }>;

export const ConnState = z.enum(['starting', 'connecting', 'open', 'reconnecting', 'pairing', 'error', 'stopped']);
export type ConnState = z.infer<typeof ConnState>;

export const PairingState = z.enum(['needed', 'waiting', 'locked', 'done']);
export type PairingState = z.infer<typeof PairingState>;

/** Server pushes only: request answers travel as `response`, after the bridge looked at them. */
const PushMessage = ServerMessage.refine((m) => m.type !== 'response' && m.type !== 'error_response', { message: 'not a push' });

const detail = z.string().max(2000).optional();
/** Upper bound of an `output:snapshot` text (main keeps at most 256 KiB per session). */
export const OUTPUT_SNAPSHOT_MAX = 256 * 1024;

export const MainToRenderer = z.discriminatedUnion('type', [
  z.object({ type: z.literal('push'), msg: PushMessage }).strict(),
  z.object({ type: z.literal('conn'), state: ConnState, detail }).strict(),
  /** A system line of main's own for the conversation panel; main → renderer only. */
  z.object({ type: z.literal('notice'), text: z.string().min(1).max(500) }).strict(),
  z
    .object({ type: z.literal('response'), id, ok: z.boolean(), result: z.unknown().optional(), error: z.string().max(2000).optional() })
    .strict(),
  z.object({ type: z.literal('layout'), layout: Layout }).strict(),
  z.object({ type: z.literal('pairing'), state: PairingState, detail, expiresAt: z.number().int().optional() }).strict(),
  /** Recent output of a session (main's bounded tail, up to and including `seq`), for a (re)loaded renderer. */
  z
    .object({
      type: z.literal('output:snapshot'),
      sessionId: z.string().min(1).max(128),
      seq: z.number().int().min(0),
      text: z.string().max(OUTPUT_SNAPSHOT_MAX),
    })
    .strict(),
  /** Voice state (spec §5): main → renderer only, never through the daemon. */
  z.object({ type: z.literal('voice_state'), state: VoiceState }).strict(),
  /** A final transcript just sent as brain_say {origin:'voice'}: the dock records it like a typed line. */
  z.object({ type: z.literal('voice_utterance'), ref: z.string().min(1).max(64), text: z.string().min(1).max(VOICE_TEXT_MAX) }).strict(),
  z
    .object({ type: z.literal('voice_utterance_result'), ref: z.string().min(1).max(64), ok: z.boolean(), notice: z.string().max(500).optional(), error: z.string().max(2000).optional() })
    .strict(),
  /** Camera vision: the opt-in, whether the camera is on, the model download and the last gesture notice; main → renderer only. */
  z.object({ type: z.literal('vision_state'), state: VisionState }).strict(),
  /** Plan 3R: the routines as main holds them (list and the one running); main → renderer only. */
  z.object({ type: z.literal('routines_state'), state: RoutinesState }).strict(),
  /** A save or delete from the "Rotinas" dialog was refused: a backup is being restored. */
  z.object({ type: z.literal('routines_refused') }).strict(),
  /** The answer to `spotify_search` (same `id`): titles and artists from Spotify, sanitised by main. */
  z.object({ type: z.literal('spotify_results'), id: z.string().min(1).max(64), result: SpotifySearchResult }).strict(),
  /** Plan 3R: a routine's `focus_task` — the canvas brings the task's frame (or card) to the front; nothing reaches any session. */
  z.object({ type: z.literal('focus_task'), taskId: z.number().int().positive() }).strict(),
  /** Plan 3S-1: the backup/restore state as main holds it; main → renderer only. */
  z.object({ type: z.literal('backup_state'), state: BackupState }).strict(),
  /** Plan 3S-2: the chat import as main holds it (counts and a code only, never a path); main → renderer only. */
  z.object({ type: z.literal('external_state'), state: ExternalState }).strict(),
  /** Plan 3E: the saved mode (the Voz dialog's radios; the dock's "Canvas" button). */
  z.object({ type: z.literal('appearance'), mode: AppearanceMode, closeToTray: z.boolean().optional(), pcEngine: z.enum(['jarbas', 'windows-mcp']).optional(), effects3d: Effects3D.optional(), islandOnMinimize: z.boolean().optional() }).strict(),
  /** The global shortcut for the Menu (main/index.ts): the island or the dock opens its Menu. */
  z.object({ type: z.literal('open_menu') }).strict(),
  /** Plan 3E: main asks the dialogs window to open/close a dialog (the dock's quick actions; a routine's focus_task in system mode). */
  z.object({ type: z.literal('open_dialog'), kind: DialogKindSchema, tab: DialogTabSchema.optional() }).strict(),
  z.object({ type: z.literal('close_dialog') }).strict(),
  /** Plan 3E: the answer to `session:whoami`, from main's own window registry (never the page's query string). */
  z.object({ type: z.literal('session_id'), sessionId }).strict(),
  /** "Modelo local": hardware, recommendations, download and server as main holds them; main → renderer only. */
  z.object({ type: z.literal('local_model_state'), state: LocalModelView }).strict(),
  /** "Painel (HUD)": the saved choice and the displays that exist now (the dialog); main → renderer only. */
  z.object({ type: z.literal('hud_state'), state: HudState }).strict(),
  z.object({ type: z.literal('remote_state'), state: RemoteView }).strict(),
  /** The HUD's CPU/memory, every 2 s while it is on screen. HUD window only. */
  z.object({ type: z.literal('hud_stats'), stats: HudStats }).strict(),
  /** The HUD's "Mundo agora", fetched every 5 minutes while it is on screen. HUD window only. */
  z.object({ type: z.literal('hud_world'), world: HudWorld }).strict(),
  /** Camera on: the face's coarse horizontal position, -1 (left of the frame) … 1 (right), a few times a second. HUD window only; no frame or landmark ever crosses. */
  z.object({ type: z.literal('hud_look'), x: z.number().min(-1).max(1) }).strict(),
  /** Camera on: an open palm was held (the same gesture that silences the voice): the HUD freezes its animation for 2 s. HUD window only. */
  z.object({ type: z.literal('hud_palm') }).strict(),
  /** A click on a session panel of the HUD: the canvas brings that session's window forward (canvas mode only). */
  z.object({ type: z.literal('focus_session'), sessionId }).strict(),
  /** Item 0: the first run's state as main holds it (first-run.json); shown only, main decides. */
  z.object({ type: z.literal('first_run_state'), state: FirstRunState }).strict(),
  /** The brain's first Navegador tool call: the canvas opens the (single) browser pane, starting at `url` when given. */
  z.object({ type: z.literal('browser_open'), url: z.string().max(2048).optional() }).strict(),
  /** The pane's status: "Jarbas está usando" while a tool call runs, and the held final click (`confirm`) waiting for the user. */
  z
    .object({ type: z.literal('browser_state'), busy: z.boolean(), confirm: z.object({ id: z.string().min(1).max(64), name: z.string().max(200) }).strict().optional() })
    .strict(),
  /** The Computador status on the dock: "Jarbas está usando o computador" while it acts, and the held final action (`confirm`) waiting for the user. */
  z
    .object({ type: z.literal('pc_state'), busy: z.boolean(), confirm: z.object({ id: z.string().min(1).max(64), text: z.string().max(240) }).strict().optional() })
    .strict(),
]);
export type MainToRenderer = z.infer<typeof MainToRenderer>;

/** What the preload exposes as `window.jarbas`. */
export interface JarbasApi {
  send(msg: RendererToMainInput): void;
  on(cb: (msg: MainToRenderer) => void): () => void;
}
