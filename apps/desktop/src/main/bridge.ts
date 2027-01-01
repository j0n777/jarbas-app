import { type ClientRequest, type ClientState, JarbasClient, type JarbasClientOptions } from '@jarbas/client';
import {
  type AutonomyLevel,
  AutonomyState,
  BrainApiProviderId,
  type BrainProviderId,
  BrainRequest,
  BrainSayResult,
  BrainSettings,
  type ChatConversation,
  ChatExportRegistered,
  type DesktopEventDetail,
  type DesktopEventName,
  GrokStatusView,
  Health,
  PAIR_DISABLED,
  PAIR_LOCKED,
  PairConfirmed,
  PairStarted,
  Project,
  type RouterCatalogEntry,
  type ServerMessage,
  SessionInfo,
  type SessionSpec,
  SkillPreview,
  SnapshotResult,
  SoulText,
  Task,
  type VoiceEventDetail,
  type VoiceEventName,
} from '@jarbas/protocol';
import { z } from 'zod';
import { seedPendingCards } from './vision/pending-seed';
import {
  type BackupRendererMessage,
  type ConnState,
  type AppearanceRendererMessage,
  type BrowserRendererMessage,
  type PcRendererMessage,
  type ExternalRendererMessage,
  type FolderPurpose,
  type FirstRunRendererMessage,
  type LocalModelRendererMessage,
  type Layout,
  MainToRenderer,
  type PairingState,
  RENDERER_REQUEST_TYPES,
  type RendererRequest,
  RendererToMain,
  type RoutinesRendererMessage,
  type VisionLookMessage,
  type VisionRendererMessage,
  type VoiceRendererMessage,
  type WindowsRendererMessage,
} from '../shared/ipc';
import type { RemoteUiMessage } from '../shared/remote-ipc';
import { NAME_MAX, nameFromSoul } from '../shared/user-name';
import type { Log } from './layout-store';
import { SkillRoutineError } from './routines/runner';
import { OutputTail } from './output-tail';
import type { DaemonInfo } from './supervisor';

/** The part of `JarbasClient` the bridge uses (tests inject a fake). */
export interface ClientLike {
  connect(): Promise<void>;
  request(req: ClientRequest, timeoutMs?: number): Promise<unknown>;
  close(): void;
}

export interface BridgeOptions {
  /** Sends one (already validated, credential-free) message to the renderer. */
  emit(msg: MainToRenderer): void;
  createClient?(opts: JarbasClientOptions): ClientLike;
  layout: { load(): Promise<Layout>; save(layout: Layout): Promise<void> };
  /** Native folder picker; undefined when cancelled. */
  pickFolder(): Promise<string | undefined>;
  /** Every forwarded push (OS notifications). */
  onPush?(msg: ServerMessage): void;
  log: Log;
  /** Attempts for the first connection to a daemon that just reported ready (default 5, 500 ms apart). */
  connectAttempts?: number;
  connectRetryMs?: number;
  /** Whether a daemon we did not start is still alive (pid check); false → `onDaemonGone`. */
  isDaemonAlive?(info: DaemonInfo): boolean;
  /** A daemon we did not start is gone: the caller starts its own (or pairs again). */
  onDaemonGone?(): void;
  /** The renderer asked to retry (after `conn: error`) and there is no daemon to re-attach to: start one. */
  onRetry?(): void;
  /**
   * Native confirmation (main process) before a set_autonomy that may raise a level to "Autônomo total" reaches the daemon
   * (spec 3M §5.1: only the interface, with the risk warning). Absent or failing: refused.
   */
  confirmAutonomy?(scope: string): Promise<boolean>;
  /**
   * Native confirmation (main process) for what comes from outside (Front 4, D5): installing or updating a skill from GitHub, from
   * Hermes or an altered copy ("Aceitar esta"), and adding a source. What it shows is built here from the DAEMON's own preview, never
   * from the renderer. Absent or failing: refused, nothing is sent. Shares the one-dialog-at-a-time lock and the cooldown.
   */
  confirmSkill?(ask: SkillConfirmation): Promise<boolean>;
  /** Clock for the confirmation cooldown (default `Date.now`). */
  now?(): number;
  /** voice_set / voice_download / voice_stop_speaking (Plan 3B) / voice_setup (3B.1) from the renderer: handled by main's VoiceService. */
  onVoice?(msg: VoiceRendererMessage): void;
  /** The control connection is open (first connect or reconnect): the voice flushes the events it queued. */
  onControlOpen?(): void;
  /** The control connection left 'open' (closed, reconnecting, detached, error): routines hold their daily check. */
  onControlClosed?(): void;
  /** vision_set from the renderer (the Voz dialog's camera switch): handled by main's VisionService. */
  onVision?(msg: VisionRendererMessage): void;
  /** vision_look_set from the renderer ("Deixar o Jarbas olhar pela câmera"): handled by main's VisionService, never sent to the daemon. */
  onVisionLook?(msg: VisionLookMessage): void;
  /** Plan 3R: routines_set / routines_delete / routines_run from the renderer: handled by main's RoutineService. */
  onRoutines?(msg: RoutinesRendererMessage): void;
  /** The "Rotinas" dialog's "Buscar pelo nome" (the answer goes back with `send`). */
  onSpotifySearch?(msg: { id: string; query: string }): void;
  /** Frente 2: the enabled phrase routines offered to the daemon's router with every typed or spoken brain_say (RoutineService.catalog). */
  routineCatalog?(): RouterCatalogEntry[];
  /** Frente 2: the router picked this routine for a request (RoutineService.fireByRouter, which revalidates it; false = refused). */
  fireRoutine?(id: string): boolean;
  /** Plan 3S-1: backup_* / restore_* from the renderer: handled by main's BackupService. */
  onBackup?(msg: BackupRendererMessage): void;
  /** The "Celular" dialog's clicks, for main's RemoteGateway (never to the daemon). */
  onRemote?(msg: RemoteUiMessage): void;
  /** Plan 3S-2: chat_export_pick (main's ChatExportService), external_copy / external_open_chat (main's ExternalLinks). */
  onExternal?(msg: ExternalRendererMessage): void;
  /** first_run_set from the renderer (Item 0): handled by main itself (never the daemon). */
  onFirstRun?(msg: FirstRunRendererMessage): void;
  /** "Modelo local" (the Cérebro dialog's section): handled by main's LocalModelController (never the daemon). */
  onLocalModel?(msg: LocalModelRendererMessage): void;
  /** The renderer changed the brain (`set_brain_settings` answered): the managed local server follows (stopped when another brain becomes active). */
  onBrainChange?(req: { provider?: string; customUrl?: string }, settings: BrainSettings): void;
  /** browser_decision from the Navegador pane: handled by main's BrowserController (never the daemon). */
  onBrowser?(msg: BrowserRendererMessage): void;
  /** pc_decision / pc_stop from the dock's Computador bar: handled by main's PcController (never the daemon). */
  onPc?(msg: PcRendererMessage): void;
  /** Where the brain reaches the Navegador MCP server (loopback url + Bearer token), re-sent to the daemon at every connect; absent until the server listens. */
  browserEndpoint?(): { url: string; token: string } | undefined;
  /** mode_set from the renderer (Plan 3E): handled by main itself (never the daemon). */
  onAppearance?(msg: AppearanceRendererMessage): void;
  /** The user's MCP secrets (encrypted at rest): `mcp_set_secret` is stored here after the daemon accepted it, and all are re-sent at each connect. Absent: the secret messages are refused. */
  mcpVault?: {
    available(): boolean;
    set(id: string, name: string, value: string): void;
    removeServer(id: string): void;
    entries(): { id: string; name: string; value: string }[];
  };
  /** The API brain's keys (encrypted at rest, a vault of their own: `id` = provider, `name` = `apiKey`): stored after the daemon accepted `brain_set_key`, all re-sent at each connect. Absent: setting a key is refused. */
  brainVault?: {
    available(): boolean;
    set(id: string, name: string, value: string): void;
    entries(): { id: string; name: string; value: string }[];
  };
  /**
   * The Grok Bot webhook key (encrypted at rest, a file of its own: `id` = `grok`, `name` = the webhook's host). Bound to the
   * host so it is never re-sent to a daemon whose webhook moved elsewhere. Absent: setting the key is refused.
   */
  bridgeVault?: {
    available(): boolean;
    set(id: string, name: string, value: string): void;
    removeServer(id: string): void;
    entries(): { id: string; name: string; value: string }[];
  };
  /** Plan 3E: the window messages (dialog_open, dialog_visible, dock_resize, session_focus, session:whoami): main's WindowManager. */
  onWindows?(msg: WindowsRendererMessage): void;
}

const ALLOWED: ReadonlySet<string> = new Set(RENDERER_REQUEST_TYPES);
const NO_CONNECTION = 'sem conexão com o Jarbas';
const MCP_VAULT_UNAVAILABLE = 'o cofre de segredos do sistema não está disponível; o segredo não foi guardado';
const BRAIN_KEY_NOT_STORED = 'não foi possível guardar a chave; ela não foi mantida';
const BRAIN_KEY_NOT_REMOVED = 'não foi possível apagar a chave guardada';
/**
 * A key shorter than this is refused (a trivial "key" would blank ordinary text in the redaction pass), so every stored key
 * is always in the redaction set.
 */
const MIN_REDACTED_KEY = 8;
export const BRAIN_KEY_TOO_SHORT = 'chave curta demais: use pelo menos 8 caracteres';
/** `brain_test` may run two requests (OpenRouter: /key then /models), each up to 15 s on the daemon. */
export const BRAIN_TEST_REQUEST_MS = 40_000;
const GROK_VAULT_ID = 'grok';
/** The daemon gives a Muse question 120 s: main waits a little longer, so the reason shown is the daemon's. */
const MUSE_REQUEST_MS = 135_000;
const NOT_PICKED = 'escolha a pasta pelo seletor do Jarbas';
/** Detail of main's native dialog before raising a level to "Autônomo total". */
export const AUTONOMY_RISK_DETAIL =
  'Neste nível o Jarbas envia comandos aos shells e agentes sem perguntar: scripts do projeto rodam sem confirmação, o texto para os agentes codex e hermes é enviado sem confirmação, as sessões do Claude rodam comandos de shell e acessam a web sem perguntar, e o Jarbas também para sem perguntar as sessões que você criou. Comandos destrutivos ou ilegíveis, caminhos fora do projeto, segredos e configurações continuam pedindo confirmação. Sessões abertas numa subpasta de um projeto seguem o nível mais restritivo entre o do projeto e o padrão global, e sessões fora de qualquer projeto registrado nunca passam de Perguntar.';
/** A replay too large to load whole: part of the older events was skipped. */
export const HISTORY_GAP_TEXT = 'Parte do histórico antigo das janelas não foi carregada; o que acontece agora aparece normalmente.';
export const AUTONOMY_CANCELLED = 'liberação do nível “Autônomo total” cancelada';
/** What the native confirmation of a skill repeats (origin, `owner/repo@sha12`, files, bytes, the short hash). */
export type SkillConfirmation =
  | { kind: 'install'; verb: 'instalar' | 'atualizar'; origin: string; files: number; bytes: number; sha12: string }
  /** A skill the model wrote (a reflection's proposal): its text is the one thing in the base that no person wrote. */
  | { kind: 'proposal'; verb: 'instalar' | 'atualizar'; files: number; bytes: number; sha12: string }
  /** "Pode ser usada sozinha" turned ON: the agent may then load the skill without being asked. */
  | { kind: 'automatic'; name: string }
  | { kind: 'source'; text: string };
export const SKILL_CANCELLED = 'a confirmação foi negada: nada foi instalado nem adicionado';
export const SKILL_PREVIEW_UNKNOWN = 'prévia desconhecida: abra a skill de novo para ver o conteúdo';
const SKILL_PREVIEW_TYPES: ReadonlySet<string> = new Set(['preview_skill_proposal', 'skill_preview', 'restore_skill_version', 'preview_skill_from_source', 'check_skill_update']);
/** Previews the daemon answered in this session (id → what it said): the native confirmation is built from them. */
const MAX_SKILL_PREVIEWS = 10;
/** Controls and invisible/bidi marks never reach the native dialog's text. */
const LABEL_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\u{e0000}-\u{e007f}]/gu;
/** A code point that is not a lone surrogate (String#toWellFormed is past this lib target). */
const wellFormed = (c: string): boolean => {
  const u = c.charCodeAt(0);
  return c.length > 1 || u < 0xd800 || u > 0xdfff;
};
const scopeLabel = (projectRoot: string | null): string =>
  projectRoot === null
    ? 'Escopo: padrão global (todos os projetos que seguem o padrão, inclusive os registrados depois)'
    : `Escopo: projeto ${Array.from(projectRoot.replace(LABEL_UNSAFE, '')).filter(wellFormed).slice(0, 300).join('')}`;
/** After a refused native confirmation, further asks are refused without a dialog for this long. */
export const AUTONOMY_COOLDOWN_MS = 10_000;
const MAX_PICKED = 100;
/**
 * A rotation (closing turn) may hold these for up to 90 s on the daemon (the deletions queue behind it); an export writes
 * many files; a hand-off summary (Plan 3S-2) is a `claude -p` of up to 90 s.
 */
export const LONG_REQUEST_MS = 120_000;
const LONG_REQUESTS: ReadonlySet<string> = new Set([
  // a Grok Bot send waits up to 20 s, a Muse question up to 120 s on the daemon
  'grok_send',
  'muse_status',
  'brain_say',
  'brain_reset',
  'new_conversation',
  'delete_conversation',
  'delete_all_history',
  'export_obsidian',
  'handoff_summary',
  'brain_test',
  // Fase 4: a drafted message is a `claude -p`; a commit runs the repository's hooks; a push and a PR go over the network
  'git_draft_message',
  'git_commit',
  'git_push',
  'git_pr',
  // "Outros agentes": these run the other agent's CLI; a question may take the daemon's whole 80 s on top of the detection
  'bridges_state',
  'hermes_profiles',
  'hermes_sessions',
  'hermes_ask',
]);
/** board_propose asks the model in batches over up to 300 titles. */
export const BOARD_PROPOSE_REQUEST_MS = 300_000;
const requestTimeout = (type: string): number | undefined => (type === 'board_propose' ? BOARD_PROPOSE_REQUEST_MS : type === 'brain_test' ? BRAIN_TEST_REQUEST_MS : type === 'muse_ask' ? MUSE_REQUEST_MS : LONG_REQUESTS.has(type) ? LONG_REQUEST_MS : undefined);
/** The origin (scheme + host + port) of an address, '' when it is empty or unusable. */
const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};
const isLockout = (m: string) => m === PAIR_LOCKED || m === PAIR_DISABLED;
const REDACTED = '[REDACTED]';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 2000);

/**
 * Connects the renderer (IPC) to the daemon (`JarbasClient`). Everything from the renderer is validated against the
 * allowlist; everything to the renderer is validated and checked for credentials, which never leave this process.
 *
 * Modes: `control` (normal), `read` (a daemon another process owns: only pairing until a control credential is minted),
 * `none` (no daemon).
 */
export class Bridge {
  readonly #o: BridgeOptions;
  /** Every credential this process has seen: an outgoing message containing one is dropped. */
  readonly #secrets = new Set<string>();
  /** The origin of the Personalizado address as the daemon last reported it (undefined: not seen on this connection). */
  #customOrigin: string | undefined;
  #client: ClientLike | undefined;
  #mode: 'none' | 'control' | 'read' = 'none';
  #port = 0;
  #info: DaemonInfo | undefined;
  #generation = 0;
  #conn: { state: ConnState; detail?: string } = { state: 'starting' };
  #pairing: { state: PairingState; detail?: string; expiresAt?: number } | undefined;
  #pairingBusy = false;
  /**
   * Folders the native picker returned in this session. `register_project` and `export_obsidian` are forwarded only for
   * one of these (defense in depth: a compromised renderer cannot register, nor make the daemon write into, an arbitrary
   * path it never got from the user's own pick).
   */
  readonly #picked = new Map<FolderPurpose, Set<string>>();
  /** Whether the native picker returned `folder` in this session for that purpose (a project pick is not a vault pick). */
  #wasPicked(purpose: FolderPurpose, folder: string): boolean {
    return this.#picked.get(purpose)?.has(folder) === true;
  }
  /** Recent output per session, for a renderer that (re)loads (`output:sync`). */
  readonly #tail = new OutputTail();
  /**
   * Highest event seq forwarded to the renderer, kept across clients: a new client for the same data dir (daemon
   * restart, takeover, read → control after pairing) replays from it, so no output is lost in between.
   */
  #lastForwardedSeq = 0;
  /** A native "Autônomo total" confirmation is open. */
  #autonomyAsking = false;
  readonly #skillPreviews = new Map<string, SkillPreview>();
  /** No native confirmation is asked before this instant (set after a refusal). */
  #autonomyCooldownUntil = 0;
  /** Plan 3S-1: renderer layout saves are dropped while a restore replaces layout.json. */
  #layoutHeld = false;

  constructor(opts: BridgeOptions) {
    this.#o = opts;
  }

  // ---- renderer → main ----

  handleRenderer(raw: unknown): void {
    const parsed = RendererToMain.safeParse(raw);
    if (!parsed.success) {
      this.#o.log('ipc: invalid message from renderer ignored', { type: typeof raw === 'object' && raw !== null ? String((raw as { type?: unknown }).type).slice(0, 40) : typeof raw });
      // A request outside the allowlist still gets an answer, so the UI does not hang on it.
      const r = raw as { type?: unknown; id?: unknown } | null;
      if (r && typeof r === 'object' && r.type === 'request' && typeof r.id === 'string' && r.id.length > 0 && r.id.length <= 64) {
        this.#respond(r.id, false, undefined, 'pedido não permitido');
      }
      return;
    }
    const msg = parsed.data;
    switch (msg.type) {
      case 'request':
        return void this.#request(msg.id, msg.req);
      case 'layout:load':
        return void this.#o.layout.load().then(
          (layout) => this.#emit({ type: 'layout', layout }),
          (e) => this.#o.log('layout: load failed', { error: errText(e) }),
        );
      case 'layout:save':
        // Plan 3S-1: a restore is replacing layout.json — the page's saves wait (the page reloads after the swap)
        if (this.#layoutHeld) return this.#o.log('layout: save held during a restore');
        return void this.#o.layout.save(msg.layout).catch((e) => this.#o.log('layout: save failed', { error: errText(e) }));
      case 'pick-folder':
        return void this.#o.pickFolder().then(
          (p) => {
            if (p !== undefined) {
              const purpose = msg.purpose ?? 'project';
              const set = this.#picked.get(purpose) ?? new Set<string>();
              if (set.size >= MAX_PICKED) set.delete(set.values().next().value as string);
              set.add(p);
              this.#picked.set(purpose, set);
            }
            this.#respond(msg.id, true, p === undefined ? {} : { path: p });
          },
          (e) => this.#respond(msg.id, false, undefined, errText(e)),
        );
      case 'pairing:start':
        return void this.#startPairing();
      case 'daemon:retry':
        return void this.retry();
      case 'output:sync':
        return this.#sendSnapshots();
      case 'voice_set':
      case 'voice_download':
      case 'voice_stop_speaking':
      case 'voice_setup':
        try {
          this.#o.onVoice?.(msg);
        } catch (e) {
          this.#o.log('voice: renderer message failed', { error: errText(e) });
        }
        return;
      case 'vision_set':
        try {
          this.#o.onVision?.(msg);
        } catch (e) {
          this.#o.log('vision: renderer message failed', { error: errText(e) });
        }
        return;
      case 'vision_look_set':
        try {
          this.#o.onVisionLook?.(msg);
        } catch (e) {
          this.#o.log('vision: renderer message failed', { error: errText(e) });
        }
        return;
      case 'routines_set':
      case 'routines_delete':
      case 'routines_run':
      case 'routines_stop':
        try {
          this.#o.onRoutines?.(msg);
        } catch (e) {
          this.#o.log('routines: renderer message failed', { error: errText(e) });
        }
        return;
      case 'spotify_search':
        return this.#o.onSpotifySearch?.(msg);
      case 'backup_run':
      case 'backup_auto_set':
      case 'backup_auto_folder':
      case 'restore_pick':
      case 'restore_confirm':
      case 'restore_cancel':
      case 'restore_aside_delete':
        try {
          this.#o.onBackup?.(msg);
        } catch (e) {
          // a code only (an fs error's text carries paths)
          this.#o.log('backup: renderer message failed', { code: e instanceof Error ? e.name.slice(0, 40) : 'unknown' });
        }
        return;
      case 'chat_export_pick':
      case 'external_copy':
      case 'external_open_chat':
        try {
          this.#o.onExternal?.(msg);
        } catch (e) {
          // a code only (an fs error's text carries paths)
          this.#o.log('external: renderer message failed', { code: e instanceof Error ? e.name.slice(0, 40) : 'unknown' });
        }
        return;
      case 'local_model_refresh':
      case 'local_model_download':
      case 'local_model_cancel':
      case 'local_model_remove':
      case 'local_model_use':
      case 'local_model_unfiltered':
        try {
          this.#o.onLocalModel?.(msg);
        } catch (e) {
          this.#o.log('local model: renderer message failed', { error: errText(e) });
        }
        return;
      case 'first_run_set':
        try {
          this.#o.onFirstRun?.(msg);
        } catch (e) {
          this.#o.log('first run: renderer message failed', { error: errText(e) });
        }
        return;
      case 'browser_decision':
        try {
          this.#o.onBrowser?.(msg);
        } catch (e) {
          this.#o.log('browser: renderer message failed', { error: errText(e) });
        }
        return;
      case 'pc_decision':
      case 'pc_stop':
        try {
          this.#o.onPc?.(msg);
        } catch (e) {
          this.#o.log('pc: renderer message failed', { error: errText(e) });
        }
        return;
      case 'remote_get':
      case 'remote_enable':
      case 'remote_disable':
      case 'remote_unserve':
      case 'remote_pair_start':
      case 'remote_pair_cancel':
      case 'remote_pair_decide':
      case 'remote_device_remove':
      case 'remote_risk_set':
        this.#o.onRemote?.(msg);
        return;
      case 'mode_set':
      case 'close_to_tray_set':
      case 'pc_engine_set':
      case 'effects3d_set':
      case 'island_on_minimize_set':
        try {
          this.#o.onAppearance?.(msg);
        } catch (e) {
          this.#o.log('appearance: renderer message failed', { error: errText(e) });
        }
        return;
      case 'dialog_open':
      case 'dialog_visible':
      case 'dock_resize':
      case 'session_focus':
      case 'session:whoami':
      case 'frame_control':
      case 'app_quit':
      case 'hud_set':
      case 'hud_toggle':
      case 'hud_close':
      case 'island_collapse':
      case 'island_restore':
      case 'island_size':
      case 'island_hit':
      case 'island_drag':
      case 'world_watch':
        try {
          this.#o.onWindows?.(msg);
        } catch (e) {
          this.#o.log('windows: renderer message failed', { error: errText(e) });
        }
        return;
    }
  }

  async #request(id: string, req: RendererRequest): Promise<void> {
    if (!ALLOWED.has(req.type)) return this.#respond(id, false, undefined, 'pedido não permitido'); // belt and braces
    // origin 'voice' is set by main's VoiceService only (sayVoice), 'routine' by the routine runner only (sayRoutine): the renderer cannot claim either (the IPC
    // schema already drops it; belt and braces)
    if (req.type === 'brain_say' && ((req as { origin?: unknown }).origin !== undefined || (req as { routines?: unknown }).routines !== undefined || (req as { skipRouter?: unknown }).skipRouter !== undefined)) return this.#respond(id, false, undefined, 'pedido não permitido');
    if (req.type === 'pair_confirm') return this.#confirmPairing(id, req.code);
    if (req.type === 'register_project' && !this.#wasPicked('project', req.root)) {
      this.#o.log('ipc: register_project for a folder not picked in this session refused', {});
      return this.#respond(id, false, undefined, NOT_PICKED);
    }
    // Same allowlist for the export: the daemon writes only inside a folder the user picked in the native dialog.
    if (req.type === 'export_obsidian' && !this.#wasPicked('export', req.folder)) {
      this.#o.log('ipc: export_obsidian for a folder not picked in this session refused', {});
      return this.#respond(id, false, undefined, NOT_PICKED);
    }
    // A change that may raise a level to "Autônomo total" (the renderer sets acknowledgeRisk after "Liberar mesmo assim")
    // also needs a native confirmation here: a compromised renderer cannot raise a level on its own.
    if (req.type === 'set_autonomy' && req.acknowledgeRisk === true) {
      // One dialog at a time, and a cooldown after a refusal: a renderer cannot stack or spam native dialogs until one
      // is clicked through.
      const reason = this.#autonomyAsking ? 'in_flight' : this.#now() < this.#autonomyCooldownUntil ? 'cooldown' : undefined;
      if (reason !== undefined) {
        this.#o.log('autonomy: native confirmation refused', { reason });
        return this.#respond(id, false, undefined, AUTONOMY_CANCELLED);
      }
      this.#autonomyAsking = true;
      let confirmed = false;
      try {
        confirmed = (await this.#o.confirmAutonomy?.(scopeLabel(req.projectRoot))) === true;
      } catch (e) {
        this.#o.log('autonomy: native confirmation failed', { error: errText(e) });
      } finally {
        this.#autonomyAsking = false;
      }
      if (!confirmed) {
        this.#autonomyCooldownUntil = this.#now() + AUTONOMY_COOLDOWN_MS;
        return this.#respond(id, false, undefined, AUTONOMY_CANCELLED);
      }
    }
    // Front 4: what comes from outside needs a native yes after the click; the text is built from the daemon's own preview
    if (req.type === 'skill_approve' || req.type === 'add_skill_source' || (req.type === 'set_skill_flags' && req.automatica === true)) {
      let ask: SkillConfirmation | undefined;
      if (req.type === 'set_skill_flags') {
        ask = { kind: 'automatic', name: Array.from(String(req.name).replace(LABEL_UNSAFE, '')).filter(wellFormed).slice(0, 60).join('') };
      } else if (req.type === 'add_skill_source') {
        ask = { kind: 'source', text: req.source.kind === 'github' ? `Adicionar ${req.source.owner}/${req.source.repo} na ref ${req.source.ref}? O Jarbas só vai listar e mostrar o conteúdo; nada é instalado sem você clicar.` : 'Adicionar a pasta de skills do Hermes? O Jarbas só vai listar e mostrar o conteúdo; nada é instalado sem você clicar.' };
      } else {
        const pv = this.#skillPreviews.get(req.previewId);
        if (!pv || pv.contentSha256 !== req.contentSha256) return this.#respond(id, false, undefined, SKILL_PREVIEW_UNKNOWN);
        const external = pv.origem === 'github' || pv.origem === 'hermes' || pv.aviso.some((a) => a.includes('alterada fora do Jarbas'));
        if (!external && pv.origem === 'proposta') ask = { kind: 'proposal', verb: pv.kind === 'melhoria' ? 'atualizar' : 'instalar', files: pv.arquivos.length, bytes: pv.bytes, sha12: pv.contentSha256.slice(0, 12) };
        if (external) ask = { kind: 'install', verb: pv.kind === 'melhoria' ? 'atualizar' : 'instalar', origin: pv.fonte?.rotulo ?? (pv.origem === 'hermes' ? 'Hermes' : 'cópia alterada fora do Jarbas'), files: pv.arquivos.length, bytes: pv.bytes, sha12: pv.contentSha256.slice(0, 12) };
      }
      if (ask) {
        const reason = this.#autonomyAsking ? 'in_flight' : this.#now() < this.#autonomyCooldownUntil ? 'cooldown' : undefined;
        if (reason !== undefined) {
          this.#o.log('skills: native confirmation refused', { reason });
          return this.#respond(id, false, undefined, SKILL_CANCELLED);
        }
        this.#autonomyAsking = true;
        let confirmed = false;
        try {
          confirmed = (await this.#o.confirmSkill?.(ask)) === true;
        } catch (e) {
          this.#o.log('skills: native confirmation failed', { error: errText(e) });
        } finally {
          this.#autonomyAsking = false;
        }
        if (!confirmed) {
          this.#autonomyCooldownUntil = this.#now() + AUTONOMY_COOLDOWN_MS;
          return this.#respond(id, false, undefined, SKILL_CANCELLED);
        }
      }
    }
    // Front 3: the vault folder only from the native picker of this session (null = no vault is always fine)
    if (req.type === 'set_vault_settings' && typeof req.settings.folder === 'string' && !this.#wasPicked('vault', req.settings.folder)) {
      this.#o.log('ipc: set_vault_settings for a folder not picked in this session refused', {});
      return this.#respond(id, false, undefined, NOT_PICKED);
    }
    const client = this.#client;
    if (!client || this.#mode === 'none') return this.#respond(id, false, undefined, NO_CONNECTION);
    const vault = this.#o.mcpVault;
    if (req.type === 'mcp_set_secret' && req.value !== '' && !vault?.available()) return this.#respond(id, false, undefined, MCP_VAULT_UNAVAILABLE);
    if (req.type === 'grok_set_key') return void (await this.#setGrokKey(id, client, req.value));
    const brainVault = this.#o.brainVault;
    // the key now stored for this provider: what the daemon gets back if the vault cannot take the new one
    let previousKey = '';
    if (req.type === 'brain_set_key') {
      if (req.value !== '' && req.value.length < MIN_REDACTED_KEY) return this.#respond(id, false, undefined, BRAIN_KEY_TOO_SHORT);
      if (req.value !== '' && !brainVault?.available()) return this.#respond(id, false, undefined, MCP_VAULT_UNAVAILABLE);
      previousKey = brainVault?.entries().find((e) => e.id === req.provider && e.name === 'apiKey')?.value ?? '';
      // before it leaves: any echo of the value (an error text, a push) is dropped from then on
      this.#redactKey(req.value);
      this.#redactKey(previousKey);
    }
    try {
      // a typed text goes with the routine catalog: the daemon's router may map a paraphrase to one of the user's phrase routines
      const catalog = req.type === 'brain_say' ? this.#catalog() : [];
      let result = await client.request(req.type === 'brain_say' && catalog.length > 0 ? { ...req, routines: catalog } : req, requestTimeout(req.type));
      if (req.type === 'brain_say') {
        // main runs the routine the router picked; the renderer is told the brain was not involved (the dock keeps its typed line)
        const routed = this.#routedRoutine(result);
        if (routed === 'taken') return this.#respond(id, true, null);
        // refused (the routine changed meanwhile): the text goes to the brain as today, without a catalog and without asking Jev again
        if (routed === 'refused') result = await client.request({ ...req, skipRouter: true }, requestTimeout(req.type));
      }
      if (req.type === 'brain_set_key') {
        try {
          if (!brainVault) throw new Error('no vault');
          brainVault.set(req.provider, 'apiKey', req.value);
        } catch {
          // no encrypted copy: a key only in the daemon's memory would vanish at the next restart. The daemon gets the PREVIOUS
          // key back (none when there was none), so it keeps agreeing with what the vault still holds
          if (previousKey !== req.value) await client.request({ type: 'brain_set_key', provider: req.provider, value: previousKey }).catch(() => undefined);
          return this.#respond(id, false, undefined, req.value === '' ? BRAIN_KEY_NOT_REMOVED : BRAIN_KEY_NOT_STORED);
        }
      }
      if (SKILL_PREVIEW_TYPES.has(req.type)) {
        const pv = SkillPreview.safeParse(result);
        if (pv.success) {
          this.#skillPreviews.set(pv.data.previewId, pv.data);
          while (this.#skillPreviews.size > MAX_SKILL_PREVIEWS) this.#skillPreviews.delete(this.#skillPreviews.keys().next().value as string);
        }
      }
      if (req.type === 'grok_settings_set' && req.patch.webhookUrl !== undefined && (result as { hasKey?: unknown } | null)?.hasKey === false) {
        // the daemon dropped the key with the old address: the encrypted copy goes too
        try {
          this.#o.bridgeVault?.removeServer(GROK_VAULT_ID);
        } catch {
          return this.#respond(id, false, undefined, BRAIN_KEY_NOT_REMOVED);
        }
      }
      if (req.type === 'skill_approve') this.#skillPreviews.delete(req.previewId);
      if (req.type === 'get_brain_settings' || req.type === 'set_brain_settings' || req.type === 'brain_set_key') this.#noteBrainSettings(req, result);
      if (req.type === 'set_brain_settings') {
        const changed = BrainSettings.safeParse(result);
        if (changed.success) this.#notifyBrainChange(req, changed.data);
      }
      // the daemon accepted: now the encrypted copy (an error in the answer never echoes the value)
      if (req.type === 'mcp_set_secret') vault?.set(req.id, req.name, req.value);
      else if (req.type === 'mcp_remove') vault?.removeServer(req.id);
      this.#respond(id, true, result);
    } catch (e) {
      // a key never travels back, not even inside an error text
      const text = errText(e);
      this.#respond(id, false, undefined, req.type === 'brain_set_key' && req.value !== '' ? text.split(req.value).join(REDACTED) : text);
    }
  }

  /**
   * The daemon binds the Personalizado key to the address it was saved for and drops it when the address moves to another
   * origin: the encrypted copy must go too, or the next connect would push it back (and bind it to the new address).
   */
  #noteBrainSettings(req: { type: string; customUrl?: string }, result: unknown): void {
    const parsed = BrainSettings.safeParse(result);
    if (!parsed.success) return;
    const origin = originOf(parsed.data.customUrl);
    const previous = this.#customOrigin;
    this.#customOrigin = origin;
    if (req.type !== 'set_brain_settings' || req.customUrl === undefined || previous === origin) return;
    if (parsed.data.apis.find((a) => a.provider === 'custom')?.keySet !== false) return;
    try {
      if (this.#o.brainVault?.entries().some((e) => e.id === 'custom' && e.name === 'apiKey')) this.#o.brainVault.set('custom', 'apiKey', '');
    } catch (e) {
      this.#o.log('bridge: could not remove the stored Personalizado key', { error: errText(e) });
    }
  }

  #notifyBrainChange(req: { provider?: string; customUrl?: string }, settings: BrainSettings): void {
    try {
      this.#o.onBrainChange?.({ ...(req.provider !== undefined ? { provider: req.provider } : {}), ...(req.customUrl !== undefined ? { customUrl: req.customUrl } : {}) }, settings);
    } catch (e) {
      this.#o.log('bridge: onBrainChange failed', { error: errText(e) });
    }
  }

  /** The API brain's settings for main's own use (the managed local model); not connected: rejects. */
  async brainSettings(): Promise<BrainSettings> {
    const r = BrainSettings.safeParse(await this.#controlClient().request({ type: 'get_brain_settings' }));
    if (!r.success) throw new Error('resposta de cérebro inválida');
    this.#noteBrainSettings({ type: 'get_brain_settings' }, r.data);
    return r.data;
  }

  /**
   * main's own `set_brain_settings` (the managed local model points Personalizado at its server, then makes it active: the same
   * message the dialog's "Usar este cérebro" sends). It does not go through `onBrainChange`; the key bookkeeping still runs.
   */
  async setBrainSettings(patch: { provider?: BrainProviderId; apiModel?: { provider: BrainApiProviderId; model: string }; customUrl?: string }): Promise<BrainSettings> {
    const req = { type: 'set_brain_settings' as const, ...patch };
    const r = BrainSettings.safeParse(await this.#controlClient().request(req as Parameters<ClientLike['request']>[0]));
    if (!r.success) throw new Error('resposta de cérebro inválida');
    this.#noteBrainSettings(req, r.data);
    return r.data;
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  // ---- daemon lifecycle (driven by the supervisor) ----

  /** (Re)connects to a daemon that reported ready (or was found running): control when we own a credential, else pairing. */
  async attach(info: DaemonInfo): Promise<void> {
    this.#closeClient();
    this.#customOrigin = undefined;
    const sameStream = this.#info?.dataDir !== undefined && this.#info.dataDir === info.dataDir;
    // Another data dir is another event database: its seqs say nothing about ours. The same data dir keeps the tails
    // and continues from the last forwarded seq (unless the client finds its sequence reset).
    if (!sameStream) this.#resetStream();
    const gen = ++this.#generation;
    this.#port = info.port;
    this.#info = info;
    this.#secrets.add(info.readToken);
    if (info.controlToken) {
      this.#secrets.add(info.controlToken);
      this.#pairing = undefined;
      await this.#connect(gen, 'control', info.controlToken);
    } else {
      this.#setPairing({ state: 'needed' });
      await this.#connect(gen, 'read', info.readToken);
    }
  }

  /**
   * The renderer's retry button (`daemon:retry`, only after `conn: error`): re-attach to the same daemon with the
   * credential we hold (the paired one included); when that daemon is gone (or there never was one), the main process
   * starts a new daemon.
   */
  async retry(): Promise<void> {
    if (this.#conn.state !== 'error') return;
    const info = this.#info;
    if (!info || this.#o.isDaemonAlive?.(info) === false) {
      this.#o.onRetry?.();
      return;
    }
    await this.attach(info);
  }

  /** The daemon went away (crash, stop): drop the connection and show `state`. */
  detach(state: ConnState, detail?: string): void {
    this.#generation++;
    this.#closeClient();
    this.setConn(state, detail);
  }

  setConn(state: ConnState, detail?: string): void {
    const wasOpen = this.#conn.state === 'open';
    this.#conn = detail === undefined ? { state } : { state, detail: detail.slice(0, 2000) };
    this.#emit({ type: 'conn', ...this.#conn });
    // 'open' is only ever the control connection (#connectedState): leaving it is the closed edge
    if (wasOpen && state !== 'open') {
      try {
        this.#o.onControlClosed?.();
      } catch (e) {
        this.#o.log('bridge: onControlClosed failed', { error: errText(e) });
      }
    }
  }

  /** For a renderer that (re)loaded: repeat the connection and pairing state. */
  resendState(): void {
    this.#emit({ type: 'conn', ...this.#conn });
    if (this.#pairing) this.#emit({ type: 'pairing', ...this.#pairing });
  }

  /** Graceful daemon shutdown (main process only, and only for a daemon we control). */
  async requestShutdown(): Promise<void> {
    if (this.#mode !== 'control' || !this.#client) return;
    try {
      await this.#client.request({ type: 'shutdown' }, 5000);
    } catch {
      /* the connection may close before the answer */
    }
  }

  /**
   * A final transcript (spec §3): brain_say {origin:'voice'}, the long wait of brain_say; `followUp`: the turn was opened
   * by the follow-up window, origin 'voice_followup' (the daemon treats it as voice, and tells the brain). Not connected: rejects.
   */
  async sayVoice(text: string, opts: { followUp?: boolean } = {}): Promise<BrainSayResult> {
    const client = this.#controlClient();
    const origin = opts.followUp === true ? 'voice_followup' : 'voice';
    const catalog = this.#catalog();
    const r = BrainSayResult.safeParse(await client.request({ type: 'brain_say', text, origin, ...(catalog.length > 0 ? { routines: catalog } : {}) }, LONG_REQUEST_MS));
    if (!r.success) return null;
    const routed = this.#routedRoutine(r.data);
    // the router picked a routine and main ran it: the voice only learns that the turn was taken
    if (routed === 'taken') return { routine: r.data!.routine! };
    if (routed === 'refused') {
      const again = BrainSayResult.safeParse(await client.request({ type: 'brain_say', text, origin, skipRouter: true }, LONG_REQUEST_MS));
      return again.success ? again.data : null;
    }
    return r.data;
  }

  /**
   * A spoken answer to a permission card: a number, yes or no and how it was said, never a transcript. Main's VoiceService
   * only: the renderer's request list does not hold the type. Not connected: rejects.
   */
  async answerCard(answer: { number: number; yes: boolean; form: 'bound' | 'only' | 'numbered' | 'phrase' }): Promise<BrainSayResult> {
    const r = BrainSayResult.safeParse(await this.#controlClient().request({ type: 'voice_card_answer', ...answer }));
    return r.success ? r.data : null;
  }

  /** The catalog the daemon's router may choose from; a failing catalog is an empty one (never a failed send). */
  #catalog(): RouterCatalogEntry[] {
    try {
      return this.#o.routineCatalog?.() ?? [];
    } catch (e) {
      this.#o.log('router: catalog failed', { error: errText(e) });
      return [];
    }
  }

  /** The answer of a brain_say carries `routine`: run it through the RoutineService (which revalidates it). 'none': no routine was picked. */
  #routedRoutine(result: unknown): 'none' | 'taken' | 'refused' {
    const r = BrainSayResult.safeParse(result);
    const routine = r.success ? r.data?.routine : undefined;
    if (routine === undefined) return 'none';
    let fired = false;
    try {
      fired = this.#o.fireRoutine?.(routine) === true;
    } catch (e) {
      this.#o.log('router: routine failed to start', { error: errText(e) });
    }
    if (!fired) this.#o.log('router: the picked routine was refused', {});
    return fired ? 'taken' : 'refused';
  }

  /**
   * A text a routine sends (brain_say {origin:'routine'}, the long wait of brain_say): never spoken (the brain may not
   * answer it with silence) and never a confirmation (the daemon refuses any confirmo|recuso N from it). Main's routine
   * runner only: the renderer cannot set an origin. Not connected: rejects.
   */
  async sayRoutine(text: string): Promise<BrainSayResult> {
    const client = this.#controlClient();
    const r = BrainSayResult.safeParse(await client.request({ type: 'brain_say', text, origin: 'routine' }, LONG_REQUEST_MS));
    return r.success ? r.data : null;
  }

  /**
   * The daemon's sessions, for the voice's session titles (main's own control client; the renderer keeps its own list).
   * A malformed answer is an empty list. Not connected: rejects.
   */
  /**
   * The phone's access (main's RemoteGateway): main's control client asks for the `remote` credential and hands over only
   * it and the port. The control token never leaves the Bridge.
   */
  async openRemoteAccess(): Promise<{ port: number; token: string }> {
    const r = z.object({ token: z.string().min(32).max(200) }).parse(await this.#controlClient().request({ type: 'remote_access_open' }));
    // never to a renderer, like the other tokens
    this.#secrets.add(r.token);
    return { port: this.#port, token: r.token };
  }

  async closeRemoteAccess(): Promise<void> {
    await this.#controlClient().request({ type: 'remote_access_close' });
  }

  async getRemoteRisk(): Promise<boolean> {
    return z.object({ on: z.boolean() }).parse(await this.#controlClient().request({ type: 'get_remote_risk' })).on;
  }

  async setRemoteRisk(on: boolean): Promise<boolean> {
    return z.object({ on: z.boolean() }).parse(await this.#controlClient().request({ type: 'set_remote_risk', on })).on;
  }

  async listSessions(): Promise<SessionInfo[]> {
    const r = z.array(SessionInfo).safeParse(await this.#controlClient().request({ type: 'list_sessions' }));
    return r.success ? r.data : [];
  }

  /**
   * Plan 3E: the same list for the WindowManager, which closes every window whose session is not in it — so a malformed
   * answer rejects instead of reading as "no sessions" (the manager then keeps the windows it has). Not connected: rejects.
   */
  async listSessionsStrict(): Promise<SessionInfo[]> {
    const r = z.array(SessionInfo).safeParse(await this.#controlClient().request({ type: 'list_sessions' }));
    if (!r.success) throw new Error('resposta de sessões inválida');
    return r.data;
  }

  /** The spoken "cancela" (spec §3). */
  async brainStop(): Promise<void> {
    await this.#controlClient().request({ type: 'brain_stop' });
  }

  /**
   * A voice event for the daemon's audit (ledger R1: one audit trail; control only). The detail is codes and counters
   * by construction (the protocol's strict schema); the daemon refuses anything else.
   */
  async voiceEvent<E extends VoiceEventName>(event: E, detail: VoiceEventDetail[E]): Promise<void> {
    await this.#controlClient().request({ type: 'voice_event', event, detail } as Parameters<ClientLike['request']>[0]);
  }

  // ---- Plan 3R: the routine runner's daemon calls (main's own control client; not connected: rejects) ----

  /** A malformed list answer is an empty list. */
  async listProjects(): Promise<Project[]> {
    const r = z.array(Project).safeParse(await this.#controlClient().request({ type: 'list_projects' }));
    return r.success ? r.data : [];
  }

  async listTasks(): Promise<Task[]> {
    const r = z.array(Task).safeParse(await this.#controlClient().request({ type: 'list_tasks' }));
    return r.success ? r.data : [];
  }

  async listBrainRequests(): Promise<BrainRequest[]> {
    const r = z.array(BrainRequest).safeParse(await this.#controlClient().request({ type: 'list_brain_requests' }));
    return r.success ? r.data : [];
  }

  /** Vision: every card waiting for an answer right now (brain requests, permission cards, pending memory proposals), as the tracker's seed. Rejects if ANY list fails or does not parse (fail closed: no thumbs-up on a partial list). */
  async listPendingCards(): Promise<ServerMessage[]> {
    const client = this.#controlClient();
    const [reqs, cards, props] = await Promise.all([client.request({ type: 'list_brain_requests' }), client.request({ type: 'list_permission_cards' }), client.request({ type: 'list_memory_proposals' })]);
    return seedPendingCards(reqs, cards, props);
  }

  /**
   * Whether the brain in use can receive an image (only the Claude brain: an API brain cannot). Fail closed: an invalid setting, a
   * malformed answer or an unreachable daemon is "no", so the camera tool never captures for a brain that cannot see it.
   */
  async brainSeesImages(): Promise<boolean> {
    try {
      const r = BrainSettings.safeParse(await this.#controlClient().request({ type: 'get_brain_settings' }));
      return r.success && r.data.provider === 'claude' && r.data.providerInvalid !== true;
    } catch {
      return false;
    }
  }

  async getAutonomy(): Promise<AutonomyState> {
    const r = AutonomyState.safeParse(await this.#controlClient().request({ type: 'get_autonomy' }));
    if (!r.success) throw new Error('resposta de autonomia inválida');
    return r.data;
  }

  /**
   * The global default only, and the runner calls it only to LOWER a level (checked against get_autonomy right before):
   * never `acknowledgeRisk`, so the daemon's own rule refuses any raise to "Autônomo total" that could slip through.
   */
  async setAutonomyLevel(level: AutonomyLevel): Promise<void> {
    await this.#controlClient().request({ type: 'set_autonomy', projectRoot: null, level });
  }

  async spawnSession(spec: SessionSpec): Promise<void> {
    await this.#controlClient().request({ type: 'spawn_session', spec });
  }

  /**
   * A routine's "Rodar skill": the daemon validates the skill and the project, builds the prompt and opens the session (`via: 'rotina'`
   * only labels its audit). The daemon's refusals start with a fixed code: they become the routine's code of the same name.
   */
  async runSkill(q: { name: string; projectRoot: string; args?: string | undefined }): Promise<void> {
    try {
      await this.#controlClient().request({ type: 'run_skill', name: q.name, projectRoot: q.projectRoot, ...(q.args !== undefined ? { args: q.args } : {}), via: 'rotina' });
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      if (msg.startsWith('skill_unknown:')) throw new SkillRoutineError('skill_unknown');
      if (msg.startsWith('skill_unavailable:')) throw new SkillRoutineError('skill_unavailable');
      if (msg.startsWith('monitor_busy:')) throw new SkillRoutineError('monitor_busy');
      throw e;
    }
  }

  /** A rotation may hold it on the daemon (closing turn): the long wait, like the renderer's. */
  /** What the Alma says to call the user ('' when it says nothing): a routine's greeting. */
  async userName(): Promise<string> {
    return nameFromSoul(SoulText.parse(await this.#controlClient().request({ type: 'get_soul' })).text).slice(0, NAME_MAX);
  }

  async newConversation(): Promise<void> {
    await this.#controlClient().request({ type: 'new_conversation' }, LONG_REQUEST_MS);
  }

  /** Plan 3E: "Parar a sessão" from a session window's native close question (main's own control client). */
  async stopSession(sessionId: string): Promise<void> {
    await this.#controlClient().request({ type: 'stop_session', sessionId });
  }

  // ---- Plan 3S-1: the backup service's daemon calls (main's own control client; not connected: rejects) ----

  /** The daemon's consistent copy of jarbas.db under <dataDir>/backups (a VACUUM may take a while: the long wait). */
  async snapshotDb(): Promise<SnapshotResult> {
    const r = SnapshotResult.safeParse(await this.#controlClient().request({ type: 'snapshot_db' }, LONG_REQUEST_MS));
    if (!r.success) throw new Error('resposta de snapshot inválida');
    return r.data;
  }

  async health(): Promise<Health> {
    const r = Health.safeParse(await this.#controlClient().request({ type: 'health' }));
    if (!r.success) throw new Error('resposta de health inválida');
    return r.data;
  }

  /** A desktop-originated audit entry (backup/restore): the strict per-event detail, codes and counts only. */
  async auditEvent<E extends DesktopEventName>(event: E, detail: DesktopEventDetail[E]): Promise<void> {
    await this.#controlClient().request({ type: 'audit_event', event, detail } as Parameters<ClientLike['request']>[0]);
  }

  // ---- Plan 3S-2: the chat export service's daemon call (main's own control client; not connected: rejects) ----

  /** Conversations already parsed by main (≤ CHAT_EXPORT_BATCH_MAX and ≤ CHAT_EXPORT_BATCH_BYTES per call: chatExportBatches); the daemon keeps them in memory only. */
  async registerChatExport(replace: boolean, conversations: readonly ChatConversation[]): Promise<ChatExportRegistered> {
    const r = ChatExportRegistered.safeParse(await this.#controlClient().request({ type: 'register_chat_export', replace, conversations: [...conversations] }));
    if (!r.success) throw new Error('resposta de registro inválida');
    return r.data;
  }

  /** Plan 3S-1: hold (true) or release (false) the renderer's layout saves around a restore's file swap. */
  holdLayoutSaves(on: boolean): void {
    this.#layoutHeld = on;
  }

  /** Main's own messages to the renderer (voice): validated and credential-scanned like every emit. */
  send(msg: MainToRenderer): boolean {
    return this.#emit(msg);
  }

  #controlClient(): ClientLike {
    const client = this.#client;
    if (!client || this.#mode !== 'control') throw new Error(NO_CONNECTION);
    return client;
  }

  close(): void {
    this.#generation++;
    this.#closeClient();
  }

  async #connect(gen: number, mode: 'control' | 'read', token: string): Promise<void> {
    const attempts = this.#o.connectAttempts ?? 5;
    for (let i = 1; ; i++) {
      if (gen !== this.#generation) return;
      this.setConn('connecting');
      let opened = false;
      let gapTold = false;
      const sinceSeq = this.#lastForwardedSeq;
      const client = (this.#o.createClient ?? ((o) => new JarbasClient(o)))({
        port: this.#port,
        token,
        reconnect: true,
        ...(sinceSeq > 0 ? { sinceSeq } : {}),
        onSeqReset: () => {
          if (gen !== this.#generation) return;
          this.#o.log('bridge: the daemon event sequence was reset; starting over', {});
          this.#resetStream();
        },
        // told once per connection, however many gaps its replay reports
        onReplayGap: () => {
          if (gen !== this.#generation || gapTold) return;
          gapTold = true;
          this.#emit({ type: 'notice', text: HISTORY_GAP_TEXT });
        },
        onPush: (m) => {
          if (gen === this.#generation) this.#forwardPush(m);
        },
        onState: (s) => {
          if (gen === this.#generation && opened) this.#onClientState(s, mode);
        },
        onReconnected: () => {
          gapTold = false;
          if (gen === this.#generation) this.#connectedState(mode);
        },
      });
      this.#client = client;
      this.#mode = mode;
      try {
        await client.connect();
        if (gen !== this.#generation) return void client.close();
        opened = true;
        this.#connectedState(mode);
        return;
      } catch (e) {
        client.close();
        if (this.#client === client) {
          this.#client = undefined;
          this.#mode = 'none';
        }
        if (gen !== this.#generation) return;
        this.#o.log('bridge: connect failed', { attempt: i, error: errText(e) });
        if (i >= attempts) return this.setConn('error', 'não foi possível conectar ao Jarbas');
        await new Promise((r) => setTimeout(r, this.#o.connectRetryMs ?? 500));
      }
    }
  }

  #resetStream(): void {
    this.#tail.clear();
    this.#lastForwardedSeq = 0;
  }

  #connectedState(mode: 'control' | 'read'): void {
    if (mode === 'control') {
      this.setConn('open');
      // the keys first: a text spoken right after connecting waits for them in the daemon
      void this.#syncBrainKeys();
      void this.#syncMcpSecrets();
      void this.#syncGrokKey();
      void this.#syncBrowserEndpoint();
      try {
        this.#o.onControlOpen?.();
      } catch (e) {
        this.#o.log('bridge: onControlOpen failed', { error: errText(e) });
      }
    } else this.setConn('pairing');
  }

  /** The daemon keeps the API keys only in memory: after every (re)connect main pushes the decrypted ones, one by one (nothing logged). */
  async #syncBrainKeys(): Promise<void> {
    const vault = this.#o.brainVault;
    const client = this.#client;
    if (!vault || !client) return;
    for (const e of vault.entries()) {
      const provider = BrainApiProviderId.safeParse(e.id);
      // a stored key below the minimum would not be in the redaction set: it is never pushed (the dialog asks for a new one)
      if (!provider.success || e.name !== 'apiKey' || e.value.length < MIN_REDACTED_KEY) continue;
      this.#redactKey(e.value);
      try {
        await client.request({ type: 'brain_set_key', provider: provider.data, value: e.value });
      } catch {
        // the daemon refused it (e.g. a value that no longer passes the rules): it stays encrypted here, nothing else to do
      }
    }
  }

  /** The Grok Bot key, exactly like an API key: into the daemon's memory, then into the vault; a failure gives the old one back. */
  async #setGrokKey(id: string, client: ClientLike, value: string): Promise<void> {
    const vault = this.#o.bridgeVault;
    if (value !== '' && value.length < MIN_REDACTED_KEY) return this.#respond(id, false, undefined, BRAIN_KEY_TOO_SHORT);
    if (value !== '' && !vault?.available()) return this.#respond(id, false, undefined, MCP_VAULT_UNAVAILABLE);
    const previous = vault?.entries().find((e) => e.id === GROK_VAULT_ID);
    this.#redactKey(value);
    this.#redactKey(previous?.value ?? '');
    try {
      const status = GrokStatusView.parse(await client.request({ type: 'grok_set_key', value }));
      try {
        if (!vault) throw new Error('no vault');
        vault.removeServer(GROK_VAULT_ID);
        if (value !== '') {
          if (status.host === undefined) throw new Error('no host');
          vault.set(GROK_VAULT_ID, status.host, value);
        }
      } catch {
        const back = previous !== undefined && previous.name === status.host ? previous.value : '';
        if (back !== value) await client.request({ type: 'grok_set_key', value: back }).catch(() => undefined);
        return this.#respond(id, false, undefined, value === '' ? BRAIN_KEY_NOT_REMOVED : BRAIN_KEY_NOT_STORED);
      }
      this.#respond(id, true, status);
    } catch (e) {
      const text = errText(e);
      this.#respond(id, false, undefined, value !== '' ? text.split(value).join(REDACTED) : text);
    }
  }

  /** After every (re)connect: the key goes back to the daemon only when its webhook is still on the host the key was saved for. */
  async #syncGrokKey(): Promise<void> {
    const entry = this.#o.bridgeVault?.entries().find((e) => e.id === GROK_VAULT_ID);
    const client = this.#client;
    if (!entry || !client || entry.value.length < MIN_REDACTED_KEY) return;
    this.#redactKey(entry.value);
    try {
      const status = GrokStatusView.parse(await client.request({ type: 'grok_status' }));
      if (status.host === entry.name) await client.request({ type: 'grok_set_key', value: entry.value });
    } catch {
      // no bridge in this daemon, or it refused the value: the key stays encrypted here
    }
  }

  #redactKey(value: string): void {
    if (value.length >= MIN_REDACTED_KEY) this.#secrets.add(value);
  }

  /** The daemon keeps secrets only in memory: after every (re)connect main pushes the decrypted ones, one by one. */
  async #syncMcpSecrets(): Promise<void> {
    const vault = this.#o.mcpVault;
    const client = this.#client;
    if (!vault || !client) return;
    for (const e of vault.entries()) {
      try {
        await client.request({ type: 'mcp_set_secret', id: e.id, name: e.name, value: e.value });
      } catch {
        // the connection was removed or changed meanwhile: its secret stays encrypted here, nothing else to do
      }
    }
  }

  /** The daemon keeps the Navegador endpoint only in memory (like the secrets): after every (re)connect main sends it again. */
  async #syncBrowserEndpoint(): Promise<void> {
    const ep = this.#o.browserEndpoint?.();
    const client = this.#client;
    if (!ep || !client) return;
    try {
      // `browser_endpoint_set` comes from the daemon agent's protocol change; cast until the ClientMessage type has it
      await client.request({ type: 'browser_endpoint_set', url: ep.url, token: ep.token } as unknown as ClientRequest);
    } catch (e) {
      this.#o.log('bridge: browser_endpoint_set failed', { error: errText(e) });
    }
  }

  #onClientState(s: ClientState, mode: 'control' | 'read'): void {
    // 'open' after a reconnect is reported by onReconnected, once the replay is done.
    if (s === 'closed' && this.#info?.external && this.#o.isDaemonAlive?.(this.#info) === false) {
      // A daemon we did not start (pairing or paired) died: nobody else will bring it back.
      this.#o.log('bridge: external daemon is gone');
      this.detach('reconnecting', 'o Jarbas que estava rodando parou; iniciando o nosso…');
      this.#o.onDaemonGone?.();
      return;
    }
    if (s === 'closed' || s === 'connecting') this.setConn('reconnecting');
    else if (s === 'open' && this.#conn.state !== 'reconnecting') this.#connectedState(mode);
  }

  #closeClient(): void {
    const c = this.#client;
    this.#client = undefined;
    this.#mode = 'none';
    try {
      c?.close();
    } catch {
      /* already closed */
    }
  }

  // ---- pairing ----

  async #startPairing(): Promise<void> {
    if (this.#mode !== 'read' || !this.#client || this.#pairingBusy) return;
    this.#pairingBusy = true;
    try {
      const started = PairStarted.parse(await this.#client.request({ type: 'pair_request' }, 30_000));
      this.#setPairing({ state: 'waiting', expiresAt: started.expiresAt });
    } catch (e) {
      const m = errText(e);
      this.#setPairing({ state: isLockout(m) ? 'locked' : 'needed', detail: m });
    } finally {
      this.#pairingBusy = false;
    }
  }

  async #confirmPairing(id: string, code: string): Promise<void> {
    const client = this.#client;
    if (this.#mode !== 'read' || !client) return this.#respond(id, false, undefined, 'não há pareamento em andamento');
    let controlToken: string;
    try {
      const r = PairConfirmed.safeParse(await client.request({ type: 'pair_confirm', code }));
      if (!r.success) throw new Error('resposta de pareamento inválida');
      controlToken = r.data.controlToken;
    } catch (e) {
      const m = errText(e);
      if (isLockout(m)) this.#setPairing({ state: 'locked', detail: m });
      return this.#respond(id, false, undefined, m);
    }
    this.#secrets.add(controlToken);
    // Kept (main process only) so a retry re-attaches with it instead of pairing again.
    if (this.#info) this.#info = { ...this.#info, controlToken };
    this.#respond(id, true, { paired: true });
    this.#setPairing({ state: 'done' });
    this.#closeClient();
    const gen = ++this.#generation;
    await this.#connect(gen, 'control', controlToken);
  }

  #setPairing(p: { state: PairingState; detail?: string; expiresAt?: number }): void {
    this.#pairing = p;
    this.#emit({ type: 'pairing', ...p });
  }

  // ---- main → renderer ----

  #forwardPush(original: ServerMessage): void {
    if (original.type === 'response' || original.type === 'error_response') return;
    const m = this.#redact(original);
    if (m.type === 'event') {
      if (m.stored.seq > this.#lastForwardedSeq) this.#lastForwardedSeq = m.stored.seq;
      if (m.stored.event.type === 'output') this.#tail.append(m.stored.sessionId, m.stored.seq, m.stored.event.text);
    }
    if (this.#emit({ type: 'push', msg: m })) {
      try {
        this.#o.onPush?.(m);
      } catch (e) {
        this.#o.log('bridge: notifier failed', { error: errText(e) });
      }
    }
  }

  #sendSnapshots(): void {
    for (const snap of this.#tail.snapshot()) {
      // A credential may straddle two chunks (each redacted alone): redact the joined text again.
      let text = snap.text;
      for (const secret of this.#secrets) if (text.includes(secret)) text = text.split(secret).join(REDACTED);
      this.#emit({ type: 'output:snapshot', sessionId: snap.sessionId, seq: snap.seq, text });
    }
  }

  /** Replaces any credential inside a push with [REDACTED] (dropping it would break seq continuity). */
  #redact<T extends ServerMessage>(m: T): T {
    let text: string;
    try {
      text = JSON.stringify(m);
    } catch {
      return m;
    }
    let hit = false;
    for (const s of this.#secrets) {
      if (text.includes(s)) {
        hit = true;
        text = text.split(s).join(REDACTED); // tokens are base64url: no JSON escaping involved
      }
    }
    if (!hit) return m;
    this.#o.log('ipc: credential redacted from a push', { type: m.type, ...(m.type === 'event' ? { seq: m.stored.seq } : {}) });
    return JSON.parse(text) as T;
  }

  #respond(id: string, ok: boolean, result?: unknown, error?: string): void {
    const msg: MainToRenderer = ok ? { type: 'response', id, ok, ...(result === undefined ? {} : { result }) } : { type: 'response', id, ok, error: error ?? 'erro' };
    if (!this.#emit(msg) && ok) this.#emit({ type: 'response', id, ok: false, error: 'resposta bloqueada' });
  }

  /** Validates and sends; false when the message was dropped (invalid, or it would carry a credential). */
  #emit(msg: MainToRenderer): boolean {
    const parsed = MainToRenderer.safeParse(msg);
    if (!parsed.success) {
      this.#o.log('ipc: invalid outgoing message dropped', { type: msg.type });
      return false;
    }
    let text: string;
    try {
      text = JSON.stringify(parsed.data);
    } catch {
      this.#o.log('ipc: unserialisable outgoing message dropped', { type: msg.type });
      return false;
    }
    for (const s of this.#secrets) {
      if (text.includes(s)) {
        this.#o.log('ipc: outgoing message carried a credential; dropped', { type: msg.type });
        return false;
      }
    }
    this.#o.emit(parsed.data);
    return true;
  }
}
