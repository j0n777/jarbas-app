import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { BrainPolicy, type BrainLimits, buildCompactSystemPrompt, buildSystemPrompt, buildWikiIndex, type ExternalFacts, type KnownProvider, loadWiki, MEMORY_UNAVAILABLE, TASKS_UNAVAILABLE, TurnTaint, type TurnState, VAULT_PROMPT_LINE, WEB_SEARCH_TOOL } from '@jarbas/brain';
import {
  type AuditActor,
  type AuditLog,
  type AutonomyRepo,
  type ConversationRepo,
  deriveSessionName,
  type EventLog,
  foldText,
  ImportRefusedError,
  isGuardedPath,
  type MemoryRepo,
  type PermissionCountsRepo,
  type ProjectsRepo,
  type ReflectionRepo,
  reflectionWire,
  type RulesRepo,
  type SessionManager,
  type SkillProposalRepo,
  type SkillRepo,
  type SkillSourceRepo,
  type SoulRepo,
  type Store,
  type TaskRepo,
  validateProjectRoot,
} from '@jarbas/core';
import {
  type AutonomyLevel,
  type Capability,
  type ChatExportRegistered,
  type ExternalOrigin,
  type ExternalRef,
  type ExternalSession,
  type AccountProvider,
  type BrainRequest,
  type PhoneView,
  type BrainModel,
  ClientMessage,
  COMPATIBLE_PROTOCOL_VERSIONS,
  type ExportResult,
  HANDOFF_SUMMARY_MAX,
  type HandoffSummary,
  type Health,
  type MessagePage,
  mostRestrictive,
  PROTOCOL_VERSION,
  type PermissionStyle,
  REMOTE_PC_ONLY,
  type RouterSettings,
  type ServerMessage,
  type SessionInfo,
  type SnapshotResult,
  TERMINAL_STATUSES,
} from '@jarbas/protocol';
import { type WebSocket, WebSocketServer } from 'ws';
import type { BrainBackends } from './brain-backend';
import type { RouterService } from './router-service';
import { type RouterConfig, RouterConfigError, type RouterStore } from './router-store';
import { BrainHost, type BrainSessionStore, type BrainSetup, conversationBrainSession } from './brain-host';
import { BrainRequests, longFormGone, voiceNeedsClick } from './brain-requests';
import type { HookRegistry } from './hook-registry';
import { handleHookRequest } from './hook-routes';
import type { ControlTokens, PairNotification, Pairing } from './pairing';
import { BrainCredential, type BrainToolRunner, createBrainToolRunner, handleMcpRequest } from './mcp-route';
import { type ConfirmCommand, parseConfirmCommand } from './confirm-command';
import { ConversationService } from './conversation-service';
import { handleConversationMessage, handleMemoryMessage } from './memory-routes';
import { handleVaultMessage } from './vault-routes';
import { handleSkillMessage, SKILLS_UNAVAILABLE } from './skill-routes';
import { SkillService } from './skill-service';
import { BUNDLED_SKILLS } from './bundled-skills';
import { MonitorWatcher } from './monitor-watch';
import { createBrainConnectionPort, createBrainScreenPort } from './brain-connections';
import { createBrainGitPort } from './brain-git';
import { createBrainSkillPort, SkillRunner } from './skill-run';
import { type FetchLike, SkillSources } from './skill-sources';
import type { SkillStore } from './skill-store';
export { SKILLS_UNAVAILABLE };
import { ReflectionService } from './reflection-service';
import type { ExternalMcp } from './mcp-external';
import { DayCounter } from './day-counter';
import { MemoryGrounder } from './memory-grounder';
import { MemoryService } from './memory-service';
import { ExportError, exportObsidian } from './obsidian-write';
import { handleTaskMessage, type TaskRouteDeps } from './task-routes';
import { TaskService } from './task-service';
import { AutonomyService, UNKNOWN_PROJECT } from './autonomy-service';
import type { MissionService } from './mission-service';
import { NEEDS_NUMBER, PermissionCards } from './permission-cards';
import {
  REMOTE_ALLOWED,
  REMOTE_BY_BUTTON,
  REMOTE_MAX_CONNECTIONS,
  REMOTE_MESSAGE_BURST,
  REMOTE_MESSAGES_PER_SECOND,
  REMOTE_NOT_AGENT,
  REMOTE_WAITING,
  RemoteCredential,
  phoneBody,
  remoteLine,
  remoteMayType,
  remoteMessages,
  remotePush,
  remoteSession,
  remoteSpeech,
} from './remote-access';
import { createGitReview, type GitReviewOptions } from './git-review';
import { looksLikeGitRoot } from './worktrees';
import { EXTERNAL_UNAVAILABLE, ExternalError, externalOriginNote, type ExternalSessions } from './external-sessions';
import { AccountError, type AccountsService } from './accounts';
import { createBrainExternalPort } from './brain-external';
import { createBrainHermesPort } from './brain-hermes';
import { type BrainMediaOptions, createBrainMediaPort } from './brain-media';
import { type BrainPcOptions, createBrainPcPort } from './brain-pc';
import { type BridgeStore, createRemoteBridges, GROK_BRIDGE_UNAVAILABLE, memoryBridgeStore, MUSE_BRIDGE_UNAVAILABLE, type RemoteBridges, type RemoteBridgesOptions } from './remote-bridges';
import type { HermesBridge } from './hermes-bridge';
import { createHermesService, HERMES_BRIDGE_UNAVAILABLE, type HermesService, type HermesSessionStore, memoryHermesSessions } from './hermes-service';
import type { BoardChanges, BoardService } from './board-service';
import type { ExternalIndexer } from './external-index';
import { SessionDirectory } from './session-directory';
import type { VaultService } from './vault-service';
import type { LoginLauncher } from './login-launcher';

export const LOOPBACK_HOST = '127.0.0.1';
export const PROTOCOL_HEADER = 'x-jarbas-protocol';
const MAX_PAYLOAD = 1024 * 1024;
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;
const FLUSH_MS = 250;
const MEMORY_SWEEP_MS = 5 * 60_000;
/** Authenticated connections allowed at once per credential kind (control / read). The app opens a handful. */
const MAX_CONNECTIONS_PER_KIND = 16;
/**
 * Per-connection message budget (token bucket). Sized well above normal UI use: typing and key repeat are ~30
 * `send_keys`/s, a large paste is a burst of 10k-character pieces (a 1 MB paste = 100 messages), resizes are debounced.
 */
const MESSAGE_BURST = 500;
const MESSAGES_PER_SECOND = 200;
/** Close code for a connection that exceeded its message budget (policy violation). */
export const WS_CLOSE_RATE_LIMIT = 1008;
/** A limit violation is audited at most this often per code (a flood must not flood the audit log). */
const LIMIT_AUDIT_EVERY_MS = 60_000;
const MIN_TOKEN_LENGTH = 43; // 256-bit base64url
const REPLAY_MAX_BYTES = 4 * 1024 * 1024;
/** The only messages a read-capability connection may send; everything else is denied by default. */
export const READ_ALLOWED: ReadonlySet<ClientMessage['type']> = new Set([
  'list_sessions',
  'list_projects',
  'replay',
  'health',
  // Plan 3S-2: the read-only listing of the user's other tools' sessions (spec §2: list_* also read)
  'list_external_sessions',
  // pairing exchanges a code shown only in an OS notification on this machine for a control credential
  'pair_request',
  'pair_confirm',
]);
export const BRAIN_UNAVAILABLE = 'cérebro indisponível';
const HERMES_UI_SESSIONS_DEFAULT = 10;
export const BOARD_UNAVAILABLE = 'quadro de sessões indisponível';
export const PAIRING_UNAVAILABLE = 'pareamento indisponível';
export const AUTONOMY_UNAVAILABLE = 'autonomia indisponível';
export const SNAPSHOT_UNAVAILABLE = 'snapshot indisponível';
export const VAULT_UNAVAILABLE = 'vault indisponível: o usuário ainda não escolheu a pasta';
/** Spoken answers (spec 3B §5): a request with risk, or the long form, needs the click (since 2026-11-02 no typed text either). */
export { voiceNeedsClick };
/** Memory is never answered by voice (spec 3B §5: proposals stay click only). */
export const voiceProposalClick = (n: number): string => `a proposta #${n} só pode ser respondida pelo clique ou pelo texto digitado`;
/** A routine's text (origin 'routine') never confirms nor refuses anything: the daemon answers this and changes nothing. */
export const ROUTINE_NEVER_CONFIRMS = 'uma rotina nunca confirma nem recusa pedidos';
const ACCEPTED_PROTOCOLS: ReadonlySet<string> = new Set(COMPATIBLE_PROTOCOL_VERSIONS.map(String));
/** voice_event budget per client (ledger R1): beyond it events are dropped, with a voice_event_dropped row per window (and its count when more than one). */
export const VOICE_EVENTS_PER_WINDOW = 60;
export const VOICE_EVENT_WINDOW_MS = 60_000;
/** A bare typed "sim" answers only an item shown within this long; older ones need the number. */
export const BARE_FRESH_MS = 120_000;

/** Pushes only control clients receive: the brain's words and requests, memories, the history, tasks, autonomy and pairing alerts. */
export function isControlOnlyPush(type: ServerMessage['type']): boolean {
  return (
    type.startsWith('brain_') ||
    type.startsWith('memory_') ||
    type.startsWith('conversation_') ||
    type.startsWith('task_') ||
    type.startsWith('autonomy_') ||
    type === 'paired_client' ||
    type === 'session_board_update' ||
    type.startsWith('permission_') ||
    type === 'rule_suggestion' ||
    // Front 3: vault status, reflections (memory_auto_saved is covered by memory_)
    type.startsWith('vault_') ||
    type.startsWith('reflection_') ||
    type.startsWith('skill_') ||
    // bridges: the wait signals
    type.startsWith('bridge_') ||
    type === 'grok_reply' ||
    // Lote G: a monitor's notice
    type === 'monitor_notice' ||
    // the brain's proposed commit message (the main window fills the Mudanças panel with it)
    type === 'git_proposal' ||
    // the brain asked to open one of Jarbas's own screens (abrir_tela)
    type === 'open_screen'
  );
}

export type Logger = (msg: string, extra?: Record<string, unknown>) => void;

/** Enables `POST /mcp` (the brain's tools) and brain confirmations. */
export interface BrainServerOptions {
  /** The only credential `POST /mcp` accepts; control and read tokens never do. */
  credential: BrainCredential;
  /** The manager's audit log: spawn actors (createdByBrain) and brain refusals/confirmations. */
  audit: AuditLog;
  limits?: BrainLimits;
  /** How long a confirmation waits for the user (default 4 minutes). */
  confirmTimeoutMs?: number;
  now?: () => number;
  /**
   * Runs the brain behind `brain_say` / `brain_stop`. `{ unavailable }` makes every brain message (including
   * confirmations) answer `cérebro indisponível: <motivo>`. Absent: brain_say/brain_stop answer BRAIN_UNAVAILABLE
   * while confirmations still work (MCP-only setups, tests).
   */
  setup?: BrainSetup;
  /**
   * Required with a provider setup and no `memory`: where the conversation id is kept (`kv` `brain:session`). With
   * `memory`, the id lives on the open conversation instead (closing it = never resumed again).
   */
  session?: BrainSessionStore;
  /** The model setting (the daemon keeps it in `kv`). Absent: the CLI's default model and get/set_brain_model answer BRAIN_MODEL_UNAVAILABLE. */
  model?: BrainModelStore;
  /**
   * Which brain runs (the Claude CLI or an API chosen in Menu → Capacidades → Cérebro). Absent: only `setup` (the Claude CLI or a
   * test brain) and the provider messages (get/set_brain_settings, brain_set_key, brain_test) answer BRAIN_MODEL_UNAVAILABLE.
   */
  backends?: BrainBackends;
}

/** Where the brain's model setting lives. `get` is always a valid BrainModel (unreadable = the default). */
export interface BrainModelStore {
  get(): BrainModel;
  set(model: BrainModel): void;
}

export const BRAIN_MODEL_UNAVAILABLE = 'modelo do cérebro indisponível';

/** The CLI alias a setting stands for; `default` passes no `--model`. */
export const brainModelAlias = (model: BrainModel): string | undefined => (model === 'default' ? undefined : model);

/** Conversations, memories and the Alma (Plan 3M-1). */
export interface MemoryServerOptions {
  conversations: ConversationRepo;
  memories: MemoryRepo;
  soul: SoulRepo;
  /** The daemon's audit log: actions, ids and counts only (never memory or message texts). */
  audit: AuditLog;
  now?: () => number;
  /** Closing-turn deadline (default 90 s). */
  closingTimeoutMs?: number;
  /** Tokens of the brain's context window; absent: derived from the model the brain reports (200 000 when unknown). */
  contextWindow?: number;
  /** Tasks (Plan 3M-2). Absent: the task messages answer TASKS_UNAVAILABLE and the brain has no task tools. */
  tasks?: TaskRepo;
}

export interface ServerOptions {
  manager: SessionManager;
  events: EventLog;
  /** Full access. Never persisted by the daemon. */
  controlToken: string;
  /** Observation only (see READ_ALLOWED). */
  readToken: string;
  /** Further control credentials (issued by pairing; in memory only). */
  controlTokens?: ControlTokens;
  /** Serves pair_request / pair_confirm (absent: they answer PAIRING_UNAVAILABLE). */
  pairing?: Pairing;
  projects: ProjectsRepo;
  /** Per-session hook credentials; they only authorize the HTTP hook routes of their own session. */
  hooks: HookRegistry;
  /** Must be the same instance the manager uses. */
  rules: RulesRepo;
  /** Protected from being registered as (or inside) a project. */
  dataDir: string;
  nodeId: string;
  /** Called (asynchronously, after the reply is sent) when a control client requests shutdown. */
  onShutdownRequested?: () => void;
  startedAt: number;
  log?: Logger;
  /** Clients whose send buffer exceeds this are terminated (they recover via replay). */
  maxBufferedBytes?: number;
  heartbeatMs?: number;
  /** How often overdue memory proposals are expired without anything touching them (default 5 min). */
  memorySweepMs?: number;
  /** Authenticated connections allowed at once per credential kind (default 16); more are refused with HTTP 429. */
  maxConnectionsPerKind?: number;
  /** Per-connection message budget (token bucket; default burst 500, 200/s); beyond it the connection is closed (1008). */
  messageRate?: { burst: number; perSecond: number };
  brain?: BrainServerOptions;
  memory?: MemoryServerOptions;
  /** Autonomy levels (Plan 3M-3). Absent: get_autonomy/set_autonomy answer AUTONOMY_UNAVAILABLE and every level is "perguntar". */
  autonomy?: AutonomyRepo;
  /** "Aprovação por missão" (needs `autonomy`). Absent: set_mission_approval answers AUTONOMY_UNAVAILABLE. */
  mission?: MissionService;
  /** OS notifications (the pairing alert's path): the "autonomia total" alert. Absent: no alert. */
  notify?: (n: PairNotification) => Promise<void>;
  /** Plan 3S-1: `snapshot_db` (absent: SNAPSHOT_UNAVAILABLE). Writes only under <dataDir>/backups. */
  snapshot?: () => Promise<SnapshotResult>;
  /** Plan 3S-1: the number of schema migrations this daemon knows (health.schemaVersion). */
  schemaVersion?: number;
  /** The daemon's log size on disk (health.logBytes). */
  logBytes?: () => number;
  /** Plan 3S-2: the read-only scan of other tools' sessions (absent: EXTERNAL_UNAVAILABLE). */
  external?: ExternalSessions;
  /** Item 0: the accounts the user has in claude/codex/opencode (read-only probes) and the Windows login terminal (absent: ACCOUNTS_UNAVAILABLE). */
  accounts?: { service: AccountsService; launcher: LoginLauncher };
  /** Item 0: the persistent index of the other tools' sessions (absent: EXTERNAL_UNAVAILABLE). */
  indexer?: ExternalIndexer;
  /** The session board (control only). */
  board?: BoardService;
  /**
   * Hermes Agent bridge (the `hermes` CLI): the brain's hermes tools and the hermes_* / bridge_* requests. Absent: they answer
   * "indisponível" (bridges_state: available false).
   */
  hermes?: HermesBridge;
  /** Where the last Hermes session per profile is kept (the daemon: `kv`). Absent: in memory only. */
  hermesSessions?: HermesSessionStore;
  /** Grok Bot and Muse. Absent (a test data dir): both answer "indisponível" and nothing leaves this computer. */
  remoteBridges?: Pick<RemoteBridgesOptions, 'grok' | 'muse'> & { store?: BridgeStore };
  /** The brain's `midia` tool (media keys, Spotify search). Absent: it answers "indisponível". Options: tests inject a fake runner. */
  media?: BrainMediaOptions;
  /** The brain's PC tools (open a program, open a link, one PowerShell command). Absent: they answer "indisponível". */
  pc?: BrainPcOptions;
  /** The user's Obsidian vault (Front 3): the brain's buscar_nota / ler_nota / salvar_nota. Absent: they answer "indisponível". */
  vault?: VaultService;
  /** The reflection's records and the skill drafts (Front 3). With `vault` and `memory` the reflection service runs. */
  reflection?: { repo: ReflectionRepo; skills: SkillProposalRepo };
  /** The skill base (Front 4): the records, the proposals, the disk and the audit. Absent: the skill messages answer SKILLS_UNAVAILABLE. */
  skills?: { store: Store; repo: SkillRepo; /** tests only: false keeps a reflection's skill a pending draft */ autoInstall?: boolean; proposals: SkillProposalRepo; disk: SkillStore; audit: AuditLog; /** the user's allowed sources (Task 9) */ sources: SkillSourceRepo; /** tests: a fake network and a Hermes home */ fetch?: FetchLike; hermesHome?: () => string; /** the probe saw --plugin-dir on this claude: only then can a skill run */ supported?: () => boolean; /** Lote G: install the skills bundled with the app at start */ bundled?: boolean };
  /** The user's registered MCP servers ("Conexões"). Absent: mcp_* answer MCP_UNAVAILABLE and the brain loads only `jarbas`. */
  externalMcp?: ExternalMcp;
  /** Permission cards (plan permissoes): approval counts, the usage style and the audit log. Absent: PERMISSIONS_UNAVAILABLE and no cards. */
  permissions?: { counts: PermissionCountsRepo; style: PermissionStyleStore; audit: AuditLog };
  /** "Aceitar minha voz também em pedido destrutivo" (off until the user's click). Absent: off and unchangeable. */
  voiceRisk?: { get(): boolean; set(on: boolean): void };
  /** "Aprovar destrutivo pelo celular" (off until the user's click). Absent: off and unchangeable. */
  remoteRisk?: { get(): boolean; set(on: boolean): void };
  /** The grounding check of the automatic memory: the OpenRouter key (memory only) and, in tests, a fake `fetch` for Jev. The claude backend comes from the brain setup (`ground`). */
  grounding?: { keys: Pick<import('./brain-backend').BrainKeys, 'get'>; fetch?: typeof fetch; /** where the day's checker calls are counted (a restart does not reset them); absent: in memory */ store?: Store };
  /** Fase 4: the git runners of the diff panel and Commit / Push / PR (tests inject fakes; the defaults are `git` and `gh` from PATH). */
  gitReview?: Pick<GitReviewOptions, 'resolveGit' | 'resolveGh' | 'run' | 'runGh' | 'tmpDir'>;
  /** Jev as the request router (Frente 2). Absent: brain_say goes straight to the brain and the router messages answer ROUTER_UNAVAILABLE. */
  router?: { service: RouterService; store: RouterStore; keySet(): boolean };
}

/** Where the usage style lives (the daemon keeps it in `kv`). */
export interface PermissionStyleStore {
  get(): PermissionStyle;
  set(style: PermissionStyle): void;
}

export const PERMISSIONS_UNAVAILABLE = 'permissões indisponíveis';
export const MCP_UNAVAILABLE = 'conexões indisponíveis';
export const ROUTER_UNAVAILABLE = 'roteador indisponível';

export const ACCOUNTS_UNAVAILABLE = 'contas indisponíveis';
/** A second login terminal for the same provider within this window answers `busy`. */
const LOGIN_REOPEN_MS = 10_000;

export interface RunningServer {
  port: number;
  /** Stops the brain (clients get `brain_status stopped`); idempotent, also done by close(). */
  stopBrain(): Promise<void>;
  /** Memory on the daemon side (absent without `memory`); tests create proposals through `port()`. */
  memory: MemoryService | undefined;
  /** Tasks on the daemon side (absent without `memory.tasks`). */
  tasks: TaskService | undefined;
  /** The reflection after finished work (Front 3; absent without a vault service, the reflection repos or memory). */
  reflection: ReflectionService | undefined;
  /** The skills' preview and approval flow (Front 4; absent without `skills`). */
  skills: SkillService | undefined;
  /** Autonomy levels on the daemon side (absent without `autonomy`). */
  autonomy: AutonomyService | undefined;
  /** The open permission cards (absent without `permissions`); the daemon's `askUser` goes through it. */
  permissionCards: PermissionCards | undefined;
  close(): Promise<void>;
}

function tokenMatches(expected: string, header: string | undefined): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice('Bearer '.length));
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** Rules and projects are keyed by absolute roots; a relative one would silently address another key. */
function requireAbsolute(p: string, what: string): string {
  if (!path.isAbsolute(p)) throw new Error(`${what} must be an absolute path: ${JSON.stringify(p)}`);
  return p;
}

/** Rules are written by hand only for registered projects. */
function requireRegistered(projects: ProjectsRepo, root: string): void {
  requireAbsolute(root, 'projectRoot');
  if (!projects.has(root)) throw new Error(UNKNOWN_PROJECT);
}

function extractReqId(raw: unknown): string | undefined {
  if (typeof raw === 'object' && raw !== null && 'reqId' in raw) {
    const r = (raw as { reqId: unknown }).reqId;
    if (typeof r === 'string' && r.length > 0 && r.length <= 64) return r;
  }
  return undefined;
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  if (opts.controlToken.length < MIN_TOKEN_LENGTH || opts.readToken.length < MIN_TOKEN_LENGTH) {
    throw new Error('token too short (need at least 256 bits)');
  }
  if (opts.controlToken === opts.readToken) throw new Error('control and read tokens must differ');
  const userLog = opts.log;
  const log: Logger = (msg, extra) => {
    try {
      userLog?.(msg, extra);
    } catch {
      // a broken logger must never break the server
    }
  };
  const maxBuffered = opts.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  const alive = new WeakMap<WebSocket, boolean>();
  const clients = new Set<WebSocket>();
  const capabilities = new WeakMap<WebSocket, Capability>();
  let boundPort = 0;
  const remoteCredential = new RemoteCredential();
  /** A new or a closed credential takes its connections with it, at once. */
  const dropRemoteClients = () => {
    for (const c of [...clients]) {
      if (capabilities.get(c) !== 'remote') continue;
      capabilities.delete(c);
      clients.delete(c);
      c.terminate();
    }
  };

  const expectedHost = () => `${LOOPBACK_HOST}:${boundPort}`;
  const hookContext = { manager: opts.manager, hooks: opts.hooks, expectedHost, log };

  const brain = opts.brain;
  const mem = opts.memory;
  // the grounding check (what replaced the user's click): Jev through OpenRouter when the user's key is there and the router is on, else the confined `claude -p` (haiku)
  const grounder = mem
    ? new MemoryGrounder({
        keys: opts.grounding?.keys ?? { get: () => undefined },
        ...(opts.router ? { router: opts.router.store } : {}),
        ...(opts.grounding?.fetch ? { fetch: opts.grounding.fetch } : {}),
        ...(opts.grounding?.store ? { counter: new DayCounter(opts.grounding.store, 'grounder_calls') } : {}),
        claude: () => (setup && 'createProvider' in setup ? setup.ground : undefined),
        workDir: () => {
          const dir = path.join(opts.dataDir, 'brain', 'grounding');
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          return dir;
        },
        audit: (actor, action, detail) => mem.audit.record(actor, action, detail),
        log,
        ...(mem.now ? { now: mem.now } : {}),
      })
    : undefined;
  const memory = mem
    ? new MemoryService({
        memories: mem.memories,
        conversations: mem.conversations,
        // memory_* pushes are control-only (isControlOnlyPush): read clients never get them
        broadcast: (msg) => broadcast(msg),
        audit: (actor, action, detail) => mem.audit.record(actor, action, detail),
        ...(mem.now ? { now: mem.now } : {}),
        // The automatic memory (on by default; the user can switch it off in the Vault dialog)
        autoMode: () => opts.vault?.settings().memoriaAuto ?? 'automatica',
        grounder,
        // the vault map is untrusted text the opening pack carries: the checker sees a bounded sample of it, labelled "never evidence"
        untrustedSample: () => opts.vault?.mapText(),
      })
    : undefined;
  const memoryDeps = () => {
    if (!mem || !memory) throw new Error(MEMORY_UNAVAILABLE);
    return {
      memory,
      soul: mem.soul,
      audit: (actor: AuditActor, action: string, detail: Record<string, unknown>) => mem.audit.record(actor, action, detail),
    };
  };
  /** Created once the brain host exists (the two refer to each other lazily). */
  let conversations: ConversationService | undefined;
  const requests = new BrainRequests({
    broadcast: (msg) => broadcast(msg),
    audit: (actor, action, detail) => brain?.audit.record(actor, action, detail),
    ...(brain?.confirmTimeoutMs !== undefined ? { timeoutMs: brain.confirmTimeoutMs } : {}),
    ...(brain?.now ? { now: brain.now } : {}),
    // one #N space with the memory proposals (spec 3M §5.4); without memory, an in-memory counter
    ...(mem ? { nextNumber: () => mem.memories.reserveNumber() } : {}),
  });
  /**
   * A permission card answered by "permite" / `confirmo N` / `recuso N`: once and without risk only (the corretor refuses
   * the rest), never a rule. Refusing always works.
   */
  const cardsAnswer = (
    number: number | undefined,
    via: 'voice' | 'typed',
    approve = true,
  ): { kind: 'permission_card' | 'none'; notice: string; applied: boolean } => {
    if (!permissionCards) return { kind: 'none', notice: number === undefined ? 'não há pedido de permissão aberto' : `não há pendência #${number}`, applied: false };
    const r = permissionCards.answerSpoken(number, approve, via);
    return { kind: 'permission_card', ...r };
  };
  /**
   * A typed `confirmo N` / `recuso N`: a pending brain request first, then a memory proposal (one #N space, so a
   * number named and `applied` whether the answer took effect (for the audit). The old `confirmo N destrutivo` is still
   * parsed (so it never reaches the brain) but confirms nothing any more, whatever N names: a notice points to the
   * button. `recuso N [destrutivo]` refuses as before (refusing is safe).
   */
  /** Every open item a bare "sim"/"não" could mean: brain requests and permission cards (memory proposals live for days and answer by number). */
  const openItems = (): { number: number | undefined; kind: 'brain_request' | 'permission_card'; careful: boolean; fresh: boolean }[] => {
    const requestNow = (brain?.now ?? Date.now)();
    const cardNow = Date.now();
    return [
      ...requests.list().map((r) => ({ number: r.number, kind: 'brain_request' as const, careful: r.careful === true, fresh: requestNow - r.createdAt <= BARE_FRESH_MS })),
      ...(permissionCards?.list() ?? []).map((c) => ({ number: c.number, kind: 'permission_card' as const, careful: c.careful === true, fresh: cardNow - c.createdAt <= BARE_FRESH_MS })),
    ];
  };
  /**
   * A bare "sim"/"pode"/"confirma"/"manda ver" or "não"/"recusa": rewritten as `confirmo N` / `recuso N` for the one open item
   * and answered through the very same path (so a destructive item still gets the click-only notice). With two or more the
   * number is required.
   */
  const answerBare = (t: ConfirmCommand, via: 'typed' | 'voice'): { kind: 'brain_request' | 'permission_card' | 'memory_proposal' | 'none'; notice: string; applied: boolean } => {
    const open = openItems();
    const only = open.length === 1 ? open[0] : undefined;
    if (only?.number === undefined) {
      return { kind: 'none', notice: `tem ${open.length} pedidos abertos: diga ${t.approve ? 'confirmo' : 'recuso'} e o número`, applied: false };
    }
    // a bare yes answers only a request that is known to be harmless and was shown a moment ago; the rest needs the number
    // (or the click). Refusing is always safe. A destructive one goes on: the numbered path says it is click only.
    if (t.approve && (only.careful || !only.fresh)) return { kind: only.kind, notice: NEEDS_NUMBER, applied: false };
    const numbered: ConfirmCommand = { approve: t.approve, id: only.number, destructive: false };
    return via === 'voice' ? answerSpoken(numbered) : answerTyped(numbered);
  };
  const answerTyped = (t: ConfirmCommand): { kind: 'brain_request' | 'permission_card' | 'memory_proposal' | 'none'; notice: string; applied: boolean } => {
    // "permite": the one open permission card without risk, once (a typed answer is never stronger than a spoken one)
    if (t.bare) return answerBare(t, 'typed');
    if (t.permit) return cardsAnswer(undefined, 'typed');
    if (t.approve && t.destructive) {
      const kind = requests.pendingByNumber(t.id)
        ? 'brain_request'
        : permissionCards?.hasNumber(t.id)
          ? 'permission_card'
          : memory?.proposals().some((p) => p.id === t.id)
            ? 'memory_proposal'
            : 'none';
      return { kind, notice: kind === 'none' ? `não há pendência #${t.id}` : longFormGone(t.id), applied: false };
    }
    const fromRequest = requests.answerTypedResult(t.id, t.approve);
    if (fromRequest !== undefined) return { kind: 'brain_request', ...fromRequest };
    if (permissionCards?.hasNumber(t.id)) return cardsAnswer(t.id, 'typed', t.approve);
    if (!memory) return { kind: 'none', notice: `não há pendência #${t.id}`, applied: false };
    // resolveTyped answers unknown, resolved and expired numbers with its own notice (and changes nothing)
    const pending = memory.proposals().some((p) => p.id === t.id);
    return { kind: pending ? 'memory_proposal' : 'none', ...memory.resolveTypedResult(t.id, t.approve) };
  };
  /**
   * A spoken `confirmo|recuso N` (brain_say origin 'voice', spec 3B §5): applied only to a pending brain request
   * without risk, in the short form. Risk, the long form or a memory proposal: nothing is applied, the notice says
   * why (the voice reads it). The transcript never counts as the express typed confirmation of a destructive request.
   * Nothing pending under N: the usual notice, and nothing is called that could change anything (fail closed).
   */
  const answerSpoken = (t: ConfirmCommand): { kind: 'brain_request' | 'permission_card' | 'memory_proposal' | 'none'; notice: string; applied: boolean } => {
    if (t.bare) return answerBare(t, 'voice');
    if (t.permit) return cardsAnswer(undefined, 'voice');
    const pending = requests.pendingByNumber(t.id);
    if (pending) {
      if (pending.risk !== undefined || t.destructive) return { kind: 'brain_request', notice: voiceNeedsClick(t.id), applied: false };
      const r = requests.answerTypedResult(t.id, t.approve, 'voice');
      if (r) return { kind: 'brain_request', ...r };
    }
    if (permissionCards?.hasNumber(t.id)) {
      // the long form never counts as the express confirmation of anything: a click only
      if (t.approve && t.destructive) return { kind: 'permission_card', notice: voiceNeedsClick(t.id), applied: false };
      return cardsAnswer(t.id, 'voice', t.approve);
    }
    if (memory?.proposals().some((p) => p.id === t.id)) return { kind: 'memory_proposal', notice: voiceProposalClick(t.id), applied: false };
    return { kind: 'none', notice: `não há pendência #${t.id}`, applied: false };
  };
  /** Per connection: start of the current voice_event window, events accepted and dropped in it, and the timer of its end. */
  const voiceBudget = new Map<WebSocket, { start: number; count: number; dropped: number; end?: NodeJS.Timeout }>();
  /** Closes a client's window: the first drop already has its row; more than one leaves a second row with the total (a number only). */
  const endVoiceWindow = (ws: WebSocket): void => {
    const b = voiceBudget.get(ws);
    if (!b) return;
    voiceBudget.delete(ws);
    clearTimeout(b.end);
    if (b.dropped < 2) return;
    try {
      opts.manager.auditUserAction('voice_event_dropped', { count: b.dropped });
    } catch (err) {
      log('voice drop count audit failed', { error: err instanceof Error ? err.name : 'unknown' });
    }
  };
  const allowVoiceEvent = (ws: WebSocket): boolean => {
    const now = Date.now();
    let b = voiceBudget.get(ws);
    if (!b || now - b.start >= VOICE_EVENT_WINDOW_MS || now < b.start) {
      endVoiceWindow(ws);
      b = { start: now, count: 0, dropped: 0 };
      voiceBudget.set(ws, b);
    }
    if (b.count < VOICE_EVENTS_PER_WINDOW) {
      b.count++;
      return true;
    }
    b.dropped++;
    if (b.dropped === 1) {
      // one timer per window that dropped something, never one per event
      b.end = setTimeout(() => endVoiceWindow(ws), b.start + VOICE_EVENT_WINDOW_MS - now);
      b.end.unref();
      opts.manager.auditUserAction('voice_event_dropped', {});
    }
    return false;
  };
  // Front 3: the reflection after finished work (built below, once the brain setup is known; tasks and turns call it lazily)
  let reflection: ReflectionService | undefined;
  const taskRepo = mem?.tasks;
  const taskService =
    mem && taskRepo
      ? new TaskService({
          tasks: taskRepo,
          projects: opts.projects,
          conversations: mem.conversations,
          sessions: opts.manager,
          // a pending brain confirmation about a linked session is a "pedido aberto" (spec §3.1)
          requestSessions: () => new Set(requests.list().flatMap((r) => (r.sessionId !== undefined ? [r.sessionId] : []))),
          // task_update is control-only (isControlOnlyPush)
          broadcast: (msg) => broadcast(msg),
          audit: (actor, action, detail) => mem.audit.record(actor, action, detail),
          log,
          onTaskDone: (id) => reflection?.onTaskDone(id),
        })
      : undefined;
  const taskDeps = (): TaskRouteDeps => {
    if (!mem || !taskRepo || !taskService) throw new Error(TASKS_UNAVAILABLE);
    return {
      tasks: taskService,
      exportObsidian: (folder, windows) => {
        // exportObsidian checks the folder first (checkExportFolder): local, absolute, existing, clear of the data dir
        let r: ExportResult;
        try {
          r = exportObsidian({
            folder,
            protectedPaths: [opts.dataDir],
            tasks: taskRepo,
            memories: mem.memories,
            session: (id) => opts.manager.get(id),
            projectName: (root) => taskService.projectName(root),
            windows,
          });
        } catch (err) {
          // a refused export is audited too — by its fixed code only (the message may name the folder); a failing audit
          // never replaces the refusal the user must see
          try {
            mem.audit.record('user', 'tasks_export_refused', { code: err instanceof ExportError ? err.code : 'unexpected' });
          } catch (auditErr) {
            log('could not audit a refused export', { error: auditErr instanceof Error ? auditErr.message : String(auditErr) });
          }
          throw err;
        }
        // never the folder (a personal path) nor anything exported: counts only; a failing audit never turns a done
        // export into an error (the files are written)
        try {
          mem.audit.record('user', 'tasks_exported', { files: r.files, skipped: r.skipped, failed: r.failed });
        } catch (auditErr) {
          log('could not audit an export', { error: auditErr instanceof Error ? auditErr.message : String(auditErr) });
        }
        return r;
      },
    };
  };
  const autonomy = opts.autonomy
    ? new AutonomyService({
        repo: opts.autonomy,
        projects: opts.projects,
        // autonomy_update is control-only (isControlOnlyPush)
        broadcast: (msg) => broadcast(msg),
        audit: (action, detail) => opts.manager.auditUserAction(action, detail),
        ...(opts.notify ? { notify: opts.notify } : {}),
        ...(opts.mission ? { mission: opts.mission } : {}),
        ...(opts.voiceRisk ? { voiceRisk: opts.voiceRisk } : {}),
        log,
      })
    : undefined;
  const autonomyService = (): AutonomyService => {
    if (!autonomy) throw new Error(AUTONOMY_UNAVAILABLE);
    return autonomy;
  };
  const externalService = (): ExternalSessions => {
    if (!opts.external) throw new Error(EXTERNAL_UNAVAILABLE);
    return opts.external;
  };
  const indexerSvc = (): ExternalIndexer => {
    if (!opts.indexer) throw new Error(EXTERNAL_UNAVAILABLE);
    return opts.indexer;
  };
  const accountsSvc = () => {
    if (!opts.accounts) throw new Error(ACCOUNTS_UNAVAILABLE);
    return opts.accounts;
  };
  const lastLogin = new Map<string, number>();
  /** Item 0: opens the tool's own login in a console window; a refusal is audited by its code only and answered as the code. */
  const openAccountLogin = async (provider: AccountProvider): Promise<{ opened: true }> => {
    const a = accountsSvc();
    let reserved = false;
    try {
      const last = lastLogin.get(provider);
      if (last !== undefined && Date.now() - last < LOGIN_REOPEN_MS) throw new AccountError('busy');
      const state = (await a.service.status()).accounts.find((x) => x.provider === provider)?.state;
      if (state === 'not_installed') throw new AccountError('not_installed');
      lastLogin.set(provider, Date.now());
      reserved = true;
      await a.launcher.launch(provider);
      opts.manager.auditUserAction('account_login_opened', { provider });
      return { opened: true };
    } catch (err) {
      if (err instanceof AccountError) {
        if (reserved && err.code !== 'busy') lastLogin.delete(provider);
        opts.manager.auditUserAction('account_refused', { code: err.code });
        throw new Error(err.code);
      }
      if (reserved) lastLogin.delete(provider);
      throw err;
    }
  };
  /** Plan 3S-2: a refusal is audited by its code only (never a title, an id, a cwd), then thrown as is. */
  const withExternalAudit = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ExternalError) opts.manager.auditUserAction('external_refused', { code: err.code });
      throw err;
    }
  };
  /**
   * Plan 3S-2: a hand-off's origin, re-resolved from the daemon's own listing. Best effort: an origin that can no longer
   * be resolved (the export re-imported, the file moved, out of the cap) or no external service never fails the spawn or
   * the task — it goes without one, and the refusal is audited by its code only.
   */
  const resolveOrigin = async (ref: ExternalRef): Promise<ExternalOrigin | undefined> => {
    if (!opts.external) return undefined;
    try {
      return await opts.external.origin(ref.provider, ref.externalId);
    } catch (err) {
      if (!(err instanceof ExternalError) || err.code !== 'not_found') throw err;
      opts.manager.auditUserAction('external_refused', { code: err.code });
      return undefined;
    }
  };
  /** Plan 3S-2: one hand-off summary at a time (each is a separate `claude -p`); a second request answers `busy`. */
  let handoffBusy = false;
  /** The brain host (only with a provider setup); created below, read lazily by the tool runner. */
  let host: BrainHost | undefined;
  /** Spec 3M §4.3: one per daemon, shared by every /mcp call; set by untrusted reads, cleared when a turn ends. */
  const taint = new TurnTaint();
  /**
   * The router's high-risk flag (Frente 2): while a turn it flagged is pending on the brain (BrainHost.riskRaised), that turn behaves as
   * 'perguntar' (no tool runs on autonomy alone, no "sempre permitir" shortcut) and it never lowers anything. It travels WITH the turn
   * (brain_say hands it to the host), so another turn ending, a rotation or a brain restart before the text is delivered cannot clear it.
   */
  const risk = { raised: (): boolean => host?.riskRaised() ?? false };
  /**
   * What the tools see (ASI06 delayed triggers): a tool read of untrusted content (read_session, buscar_conversas,
   * ver_tarefa) taints the turn AND marks the open conversation for its whole life (its proposals carry a warning); the
   * closing turn of a marked conversation is tainted too.
   */
  const turn: Required<TurnState> = {
    // the per-turn counters (rodar_skill: 3 per turn) live in the same TurnTaint the host clears when a turn ends
    bump: (key) => taint.bump(key),
    taint: (source) => {
      taint.taint(source);
      conversations?.markUntrustedRead();
    },
    tainted: () => taint.tainted() || ((host?.inClosingTurn() ?? false) && (conversations?.readUntrusted() ?? false)),
  };
  const skillsOpt = opts.skills;
  const skillService = skillsOpt
    ? new SkillService({
        store: skillsOpt.store,
        skills: skillsOpt.repo,
        proposals: skillsOpt.proposals,
        disk: skillsOpt.disk,
        audit: (actor, action, detail) => skillsOpt.audit.record(actor, action, detail),
        broadcast: (msg) => broadcast(msg),
        log,
        ...(grounder ? { grounder } : {}),
      })
    : undefined;
  const skillSources =
    skillService && skillsOpt
      ? new SkillSources({
          sources: skillsOpt.sources,
          skills: skillsOpt.repo,
          service: skillService,
          audit: (actor, action, detail) => skillsOpt.audit.record(actor, action, detail),
          ...(skillsOpt.fetch ? { fetch: skillsOpt.fetch } : {}),
          ...(skillsOpt.hermesHome ? { hermesHome: skillsOpt.hermesHome } : {}),
        })
      : undefined;
  const skillRunner = skillService && skillsOpt ? new SkillRunner({ service: skillService, manager: opts.manager, supported: skillsOpt.supported ?? (() => false) }) : undefined;
  // Lote G: the monitor skill sessions a routine starts are watched; only a change (or a failure) is told to the user
  const monitorWatcher = skillRunner
    ? new MonitorWatcher({
        manager: opts.manager,
        notify: (name, text) => broadcast({ type: 'monitor_notice', name, text }),
        audit: (action, detail) => skillsOpt?.audit.record('system', action, detail),
        log,
      })
    : undefined;
  // Hermes: one service for the brain's tools and the interface's requests. `broadcast` is declared further down; it is only
  // reached when an ask runs.
  const hermes: HermesService | undefined = opts.hermes
    ? createHermesService({
        bridge: opts.hermes,
        sessions: opts.hermesSessions ?? memoryHermesSessions(),
        audit: (actor, action, detail) => (actor === 'brain' ? brain?.audit.record(actor, action, detail) : opts.manager.auditUserAction(action, detail)),
        broadcast: (msg) => broadcast(msg),
      })
    : undefined;
  const hermesOrThrow = (): HermesService => {
    if (!hermes) throw new Error(HERMES_BRIDGE_UNAVAILABLE);
    return hermes;
  };
  const remote: RemoteBridges | undefined = opts.remoteBridges
    ? createRemoteBridges({
        store: opts.remoteBridges.store ?? memoryBridgeStore(),
        ...(opts.remoteBridges.grok ? { grok: opts.remoteBridges.grok } : {}),
        ...(opts.remoteBridges.muse ? { muse: opts.remoteBridges.muse } : {}),
        audit: (actor, action, detail) => (actor === 'user' ? opts.manager.auditUserAction(action, detail) : brain?.audit.record(actor, action, detail)),
        broadcast: (msg) => broadcast(msg),
        log,
      })
    : undefined;
  const grokOrThrow = (): RemoteBridges['grok'] => {
    if (!remote) throw new Error(GROK_BRIDGE_UNAVAILABLE);
    return remote.grok;
  };
  const museOrThrow = (): RemoteBridges['muse'] => {
    if (!remote) throw new Error(MUSE_BRIDGE_UNAVAILABLE);
    return remote.muse;
  };
  let callTool: BrainToolRunner = () => Promise.reject(new Error(BRAIN_UNAVAILABLE));
  if (brain) {
    const now = brain.now ?? Date.now;
    // Item 0: the sessions the user has in other tools (only with the persistent index on) and the names of every session
    const indexer = opts.indexer;
    const directory = indexer ? new SessionDirectory({ manager: opts.manager, indexer }) : undefined;
    const brainExternal =
      indexer && opts.external && directory
        ? createBrainExternalPort({
            directory,
            indexer,
            external: opts.external,
            manager: opts.manager,
            projects: opts.projects,
            autonomy,
            dataDir: opts.dataDir,
            audit: (actor, action, detail) => brain.audit.record(actor, action, detail),
            log,
            now,
          })
        : undefined;
    const policy = new BrainPolicy(
      {
        sessions: () => opts.manager.list(),
        projects: () => opts.projects.list(),
        hasOpenAsks: (id) => opts.manager.hasOpenAsks(id),
        createdByBrain: (id) => brain.audit.spawnActor(id) === 'brain',
        isIdle: (id) => opts.manager.isIdle(id),
        ...(taskService ? { taskOpen: (id: number) => taskService.taskOpen(id) } : {}),
        // spec 3M §5.1: the level of the action's project (or the global default), chosen only through set_autonomy;
        // read at every check (never cached), and a lookup that fails is "perguntar" (fail closed)
        ...(autonomy
          ? {
              autonomy: (root: string | null): AutonomyLevel => {
                try {
                  const level = autonomy.level(root);
                  return risk.raised() ? mostRestrictive(level, 'perguntar') : level;
                } catch (err) {
                  log('autonomy level lookup failed', { error: err instanceof Error ? err.message : String(err) });
                  return 'perguntar';
                }
              },
              // Task 17 F7: the same session-root rule as the Claude gate (inside a project: the more restrictive level)
              sessionAutonomy: (sessionRoot: string): AutonomyLevel => {
                try {
                  const level = autonomy.forSessionRoot(sessionRoot);
                  return risk.raised() ? mostRestrictive(level, 'perguntar') : level;
                } catch (err) {
                  log('autonomy level lookup failed', { error: err instanceof Error ? err.message : String(err) });
                  return 'perguntar';
                }
              },
            }
          : {}),
        rules: (root: string) => opts.rules.get(root),
        // the same fixed locks the Claude gate gets (the SessionManager's protectedPaths: the data dir)
        protectedPaths: () => [opts.dataDir],
        // Item 0: a fresh look (an lstat of the file) at an indexed session, at the moment a resume is judged
        ...(indexer
          ? {
              externalFacts: (provider: KnownProvider, id: string): ExternalFacts | undefined => {
                const f = indexer.facts(provider, id);
                if (!f) return undefined;
                const owner = opts.manager.resumeStateOwners().get(f.externalId);
                return {
                  provider,
                  name: f.name,
                  ...(f.cwd !== undefined ? { cwd: f.cwd } : {}),
                  recentlyActive: f.recentlyActive,
                  resumable: f.resumable,
                  ...(f.reason !== undefined ? { reason: f.reason } : {}),
                  ...(owner !== undefined ? { openSessionId: owner } : {}),
                };
              },
            }
          : {}),
        now,
      },
      brain.limits,
    );
    callTool = createBrainToolRunner({
      policy,
      manager: opts.manager,
      requests,
      // notify_user is also the Jarbas speaking: it goes to the history too
      broadcast: (msg) => brainBroadcast(msg),
      audit: (actor, action, detail) => brain.audit.record(actor, action, detail),
      log,
      ...(memory ? { memory: memory.port() } : {}),
      ...(taskService ? { tasks: taskService.port() } : {}),
      ...(brainExternal ? { external: brainExternal } : {}),
      ...(opts.vault ? { vault: opts.vault.brainPort() } : {}),
      ...(skillService && skillRunner ? { skills: createBrainSkillPort(skillService, skillRunner) } : {}),
      // read a session's changes (filtered) and propose a commit message; the commit, push and PR stay clicks of the user (git-review.ts).
      // `gitReview` is created below: the port reaches it lazily, when a tool runs.
      git: createBrainGitPort({
        review: { brainView: (id, file) => gitReview.brainView(id, file) },
        sessions: opts.manager,
        broadcast: (msg) => broadcast(msg),
        audit: (actor, action, detail) => brain.audit.record(actor, action, detail),
      }),
      // connect a service the user asked for (a click card, then add + test + turn on) and open one of Jarbas's own screens for a step only
      // the user can take (brain-connections.ts). `host` is created below: the port reaches it lazily, when a tool runs.
      screens: createBrainScreenPort({ external: opts.externalMcp ?? { view: () => undefined }, broadcast: (msg) => broadcast(msg), audit: (actor, action, detail) => brain.audit.record(actor, action, detail) }),
      ...(opts.externalMcp
        ? {
            connections: createBrainConnectionPort({
              external: opts.externalMcp,
              changed: async () => {
                await host?.connectionsChanged();
              },
              screens: createBrainScreenPort({ external: opts.externalMcp, broadcast: (msg) => broadcast(msg), audit: (actor, action, detail) => brain.audit.record(actor, action, detail) }),
              audit: (actor, action, detail) => brain.audit.record(actor, action, detail),
              log,
            }),
          }
        : {}),
      ...(hermes ? { hermes: createBrainHermesPort(hermes) } : {}),
      ...(remote
        ? {
            grok: {
              availability: () => {
                const host = remote.grok.status().host;
                return { ...remote.grok.availability(), ...(host !== undefined ? { host } : {}) };
              },
              send: (text: string) => remote.grok.send('brain', text),
              replies: () => remote.grok.replies().replies,
              read: (id: string) => remote.grok.read('brain', id),
            },
            muse: {
              availability: () => remote.muse.availability(),
              lastThread: () => remote.muse.lastThread(),
              ask: (text: string, conversation: { thread?: string; newThread?: boolean }) => remote.muse.ask('brain', text, conversation),
            },
          }
        : {}),
      ...(opts.media ? { media: createBrainMediaPort({ ...opts.media, audit: (actor, action, detail) => brain.audit.record(actor, action, detail) }) } : {}),
      ...(opts.pc ? { pc: createBrainPcPort({ ...opts.pc, audit: (actor, action, detail) => brain.audit.record(actor, action, detail) }) } : {}),
      // a session the brain creates gets a short, unique name (from the request and the project), said back to the user
      naming: ({ title, initialPrompt, project }) =>
        deriveSessionName(
          { title, ...(initialPrompt !== undefined ? { request: initialPrompt } : {}), projectName: project.name },
          directory ? directory.takenNames() : opts.manager.list().map((s) => s.title),
        ),
      turn,
      // a task write is flagged when this turn OR the open conversation read untrusted content (the same scope as the
      // memory proposals' warning), so a later clean turn cannot launder what the conversation read into a task
      writeTainted: () => turn.tainted() || (conversations?.readUntrusted() ?? false),
      internalTurn: () => host?.inClosingTurn() ?? false,
    });
  }
  const setup = brain?.setup;
  if (opts.vault && opts.reflection && mem) {
    reflection = new ReflectionService({
      reflections: opts.reflection.repo,
      skills: opts.reflection.skills,
      vault: opts.vault,
      ...(memory ? { memory } : {}),
      conversations: mem.conversations,
      sessions: {
        get: (id) => opts.manager.get(id),
        readSession: (id, max) => opts.manager.readSession(id, max),
        toolUseCount: (id) => opts.manager.toolUseCount(id),
        onSessionUpdate: (l) => opts.manager.onSessionUpdate(l),
      },
      ...(taskService
        ? {
            tasks: {
              get: (id) => taskService.get(id),
              create: (by, input, o) => taskService.create(by, input, o),
              update: (by, id, patch, o) => taskService.update(by, id, patch, o),
              taskOfSession: (sid) => mem.tasks?.taskOfSession(sid),
            },
          }
        : {}),
      // the same confined `claude -p` as the hand-off summary (absent when the probe did not see its flags, or the test brain has none)
      reflector: () => (setup && 'createProvider' in setup ? setup.reflect : undefined),
      ...(skillService ? { skillCatalog: skillService, ...(skillsOpt?.autoInstall === false ? {} : { skillAuto: skillService }) } : {}),
      workDir: () => {
        const dir = path.join(opts.dataDir, 'brain', 'reflection');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
      },
      broadcast: (msg) => broadcast(msg),
      audit: (actor, action, detail) => mem.audit.record(actor, action, detail),
      log,
    });
  }
  const backends = brain?.backends;
  /** Why the brain cannot run NOW (read at each use: the provider can change); undefined = it can. Only the Claude side can be unavailable. */
  const unavailableNow = (): string | undefined => {
    if (brain === undefined) return BRAIN_UNAVAILABLE;
    if (backends) {
      const why = backends.unavailable();
      return why === undefined ? undefined : `${BRAIN_UNAVAILABLE}: ${why}`;
    }
    return setup && 'unavailable' in setup ? `${BRAIN_UNAVAILABLE}: ${setup.unavailable}` : undefined;
  };
  const apiBrain = () => backends?.family() === 'api';
  if (brain && (backends || (setup && 'createProvider' in setup))) {
    if (!brain.session && !mem) throw new Error('a brain provider needs a session store');
    // With conversations, the provider conversation id lives on the open conversation (closing it = never resumed).
    const baseSession: BrainSessionStore = mem ? conversationBrainSession(mem.conversations) : brain.session!;
    // the API brain's conversation file goes with the saved id (delete, reset, a dropped resume): "deleted" must mean gone
    const session: BrainSessionStore = backends
      ? {
          ...baseSession,
          clear: () => {
            baseSession.clear();
            backends.sweepConversations();
          },
        }
      : baseSession;
    let wikiProblemsLogged = false;
    host = new BrainHost({
      dataDir: opts.dataDir,
      createProvider: backends ? backends.createProvider : (setup as Extract<BrainSetup, { createProvider: unknown }>).createProvider,
      ...(backends ? { backend: () => backends.backend() } : {}),
      credential: brain.credential,
      mcpUrl: () => `http://${LOOPBACK_HOST}:${boundPort}/mcp`,
      session,
      broadcast: (msg) => brainBroadcast(msg),
      audit: (actor, action, detail) => brain.audit.record(actor, action, detail),
      onBrainGone: () => {
        requests.cancelAll();
      },
      log,
      model: () => (brain.model ? brainModelAlias(brain.model.get()) : undefined),
      // the registered connections and the navegador/pc server load into either brain (the API brain is the MCP client itself)
      ...(opts.externalMcp ? { external: () => opts.externalMcp?.launch() } : {}),
      systemPrompt: () => {
        const wiki = loadWiki();
        // pages left out of the manual (or no manual at all): one line, the count and the page ids, never their content
        if (wiki.problems.length > 0 && !wikiProblemsLogged) {
          wikiProblemsLogged = true;
          log('wiki: pages left out of the manual', { count: wiki.problems.length, pages: wiki.problems.map((p) => p.file.replace(/\.md$/, '')).slice(0, 30) });
        }
        const base = buildSystemPrompt(mem?.soul.get() ?? '', buildWikiIndex(wiki.pages));
        const lines = [opts.externalMcp?.promptLine({ api: apiBrain() }), opts.vault?.vault() ? VAULT_PROMPT_LINE : undefined].filter((l): l is string => l !== undefined);
        return lines.length > 0 ? `${base}

${lines.join('\n\n')}` : base;
      },
      // web search results are untrusted text: from here on this turn asks before it acts (like any untrusted read)
      onTool: (name) => {
        if (name === WEB_SEARCH_TOOL) turn.taint('busca_web');
      },
      onTurnEnd: (info) => {
        taint.clear();
        reflection?.onTurn(info);
      },
      openingPack: () => {
        const pack = conversations?.openingPack();
        // a previous conversation, open tasks or the vault map are untrusted: the turn that delivers the pack is tainted
        // AND the whole conversation is marked, so no automatic memory is ever saved in a conversation that received
        // untrusted context (ASI06: a later clean turn must not launder it)
        if (pack?.untrusted) {
          taint.taint('pacote_de_abertura');
          conversations?.markUntrustedRead();
        }
        return pack?.text;
      },
      onUsage: (contextTokens, model) => conversations?.onUsage(contextTokens, model),
    });
  }
  const brainHost = (): BrainHost => {
    const unavailable = unavailableNow();
    if (unavailable !== undefined) throw new Error(unavailable);
    if (!host) throw new Error(BRAIN_UNAVAILABLE);
    return host;
  };
  const requireBackends = (): BrainBackends => {
    if (!backends) throw new Error(BRAIN_MODEL_UNAVAILABLE);
    return backends;
  };
  const requireBrain = () => {
    const unavailable = unavailableNow();
    if (unavailable !== undefined) throw new Error(unavailable);
  };
  if (mem && memory) {
    conversations = new ConversationService({
      conversations: mem.conversations,
      memories: mem.memories,
      host: () => brainHost(),
      // the user's memory decisions reach the brain with the next user message
      drainNotices: () => memory.drainNotices(),
      // the opening pack's <tarefas_abertas> (untrusted: the turn that delivers it is tainted)
      ...(taskService ? { openTasks: () => taskService.openForPack() } : {}),
      // the opening pack's <mapa_do_vault> (untrusted: the turn that delivers it is tainted)
      ...(opts.vault ? { vaultMap: () => opts.vault?.mapText() } : {}),
      // a message with a task in focus moved its activity: the island gets the task (throttled)
      ...(taskService ? { taskActivity: (id: number) => taskService.activity(id) } : {}),
      // conversation_* pushes are control-only (isControlOnlyPush)
      broadcast: (msg) => broadcast(msg),
      audit: (actor, action, detail) => mem.audit.record(actor, action, detail),
      log,
      ...(mem.now ? { now: mem.now } : {}),
      ...(mem.closingTimeoutMs !== undefined ? { closingTimeoutMs: mem.closingTimeoutMs } : {}),
      ...(mem.contextWindow !== undefined ? { contextWindow: mem.contextWindow } : {}),
      // a Personalizado endpoint with a model nobody knows rotates at a small window
      ...(backends ? { contextWindowFor: (model: string | undefined) => backends.contextWindowFor(model) } : {}),
      ...(backends ? { userOnlyPrevious: () => backends.settings().profile === 'compact' } : {}),
    });
  }
  // Without a brain, a never-issued credential: every /mcp request is 401.
  const ext = opts.externalMcp;
  // the API brain asks the same approval the Claude CLI does through --permission-prompt-tool, and its turn is marked by what
  // the external tools return (untrusted text)
  // a local brain runs the compact profile: its short prompt carries the user's Alma too
  backends?.attachCompactPrompt(() => buildCompactSystemPrompt(mem?.soul.get() ?? ''));
  if (backends && ext && brain) backends.attachExternal({ approve: (args, signal) => ext.approve(args, requests, signal, { skipAllowed: risk.raised() }), taint: (source) => turn.taint(source), riskRaised: () => risk.raised() });
  const mcpContext = {
    credential: brain?.credential ?? new BrainCredential(),
    expectedHost,
    callTool,
    log,
    // the card tool exists only while the registry can load servers (the claude probe saw --permission-prompt-tool)
    ...(ext?.cliSupported && brain ? { approve: (args: unknown, signal: AbortSignal) => ext.approve(args, requests, signal, { skipAllowed: risk.raised() }) } : {}),
  };

  const httpServer = http.createServer((req, res) => {
    try {
      if (handleHookRequest(req, res, hookContext)) return;
      if (handleMcpRequest(req, res, mcpContext)) return;
    } catch (err) {
      log('http request failed', { error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) res.writeHead(500).end();
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  const maxPerKind = opts.maxConnectionsPerKind ?? MAX_CONNECTIONS_PER_KIND;
  const burst = opts.messageRate?.burst ?? MESSAGE_BURST;
  const perSecond = opts.messageRate?.perSecond ?? MESSAGES_PER_SECOND;
  const lastLimitAudit = new Map<string, number>();
  /** Audits a limit violation by its code and a count only (never content), at most once a minute per code. */
  const auditLimit = (code: 'connections' | 'rate', count: number) => {
    const now = Date.now();
    const last = lastLimitAudit.get(code);
    if (last !== undefined && now >= last && now - last < LIMIT_AUDIT_EVERY_MS) return;
    lastLimitAudit.set(code, now);
    try {
      opts.manager.auditUserAction('ws_limit', { code, count });
    } catch (err) {
      log('could not audit a ws limit', { error: err instanceof Error ? err.message : String(err) });
    }
  };
  const countOfKind = (kind: Capability) => {
    let n = 0;
    for (const c of clients) if (capabilities.get(c) === kind) n++;
    return n;
  };

  httpServer.on('upgrade', (req, socket, head) => {
    socket.on('error', (err) => log('upgrade socket error', { error: err.message }));
    const reject = (code: number, why: string) => {
      log('rejected connection', { why });
      socket.write(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    // Browsers always send Origin; legitimate clients (Electron main, tests) never do.
    if (req.headers.origin !== undefined) return reject(403, 'origin header present');
    // Defends against DNS rebinding.
    if (req.headers.host !== `${LOOPBACK_HOST}:${boundPort}`) return reject(403, 'unexpected host');
    const isControl =
      tokenMatches(opts.controlToken, req.headers.authorization) || (opts.controlTokens?.matches(req.headers.authorization) ?? false);
    const capability: Capability | undefined = isControl
      ? 'control'
      : tokenMatches(opts.readToken, req.headers.authorization)
        ? 'read'
        : remoteCredential.matches(req.headers.authorization)
          ? 'remote'
          : undefined;
    if (!capability) return reject(401, 'bad token');
    const active = countOfKind(capability);
    if (active >= (capability === 'remote' ? Math.min(maxPerKind, REMOTE_MAX_CONNECTIONS) : maxPerKind)) {
      auditLimit('connections', active);
      return reject(429, 'too many connections');
    }
    // v8 is backward compatible: a v5–v7 client simply never sends brain_say.origin, voice_event, the 3R events, snapshot_db nor audit_event
    const proto = req.headers[PROTOCOL_HEADER];
    if (typeof proto !== 'string' || !ACCEPTED_PROTOCOLS.has(proto)) return reject(426, 'protocol mismatch');
    wss.handleUpgrade(req, socket, head, (ws) => {
      capabilities.set(ws, capability);
      wss.emit('connection', ws, req);
    });
  });

  const send = (ws: WebSocket, msg: ServerMessage) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > maxBuffered) {
      log('terminating slow client', { bufferedAmount: ws.bufferedAmount });
      ws.terminate();
      return;
    }
    ws.send(JSON.stringify(msg));
  };
  /**
   * A brain request as the phone gets it: the whole text and whether the phone may approve it, the one verdict `brain_confirm`
   * enforces. Never there: a new connection, a text the phone cannot see whole, and with risk: the switch off, what nobody
   * can read, a command on this PC and the agent's own configuration.
   */
  const phoneRequest = (r: BrainRequest): BrainRequest & { phone: PhoneView } => {
    const full = requests.fullText(r.id) ?? (r.body === undefined ? r.summary : `${r.summary}\n\n${r.body}`);
    // the summary of these cuts a long address or folder (with "…"): what was cut is not on the phone either
    const cut = (r.action === 'open_link' || r.action === 'run_command' || r.action === 'resume_session') && r.summary.includes('…');
    const { body, truncated } = phoneBody(full);
    const risky = (): boolean =>
      opts.remoteRisk?.get() !== true ||
      r.risk?.kind !== 'destructive' ||
      r.action === 'run_command' ||
      full.split(/[\s'"`(),;=<>|&]+/).some((w) => w !== '' && isGuardedPath(w));
    const mayApprove = r.action !== 'connect_mcp' && !truncated && !cut && (r.risk === undefined || !risky());
    return { ...r, phone: { body, truncated: truncated || cut, mayApprove } };
  };
  /** A push as this phone connection gets it: a card or a request carries the whole text and the verdict. */
  const phoneView = (msg: ServerMessage): ServerMessage | undefined => {
    if (msg.type === 'permission_card') {
      const card = permissionCards?.listForPhone(opts.remoteRisk?.get() === true).find((c) => c.id === msg.card.id);
      return card && { type: 'permission_card', card };
    }
    if (msg.type === 'brain_request') return { type: 'brain_request', request: phoneRequest(msg.request) };
    return remotePush(msg);
  };
  const toPhones = (msg: ServerMessage) => {
    for (const c of clients) if (capabilities.get(c) === 'remote') send(c, msg);
  };
  // Brain pushes (its words, status and confirmations: what it wants to do) and pairing alerts only go to control clients.
  const broadcast = (msg: ServerMessage) => {
    const controlOnly = isControlOnlyPush(msg.type);
    const forPhone = [...clients].some((c) => capabilities.get(c) === 'remote') ? phoneView(msg) : undefined;
    for (const c of clients) {
      const capability = capabilities.get(c);
      if (capability === 'remote') {
        if (forPhone) send(c, forPhone);
      } else if (!controlOnly || capability === 'control') send(c, msg);
    }
  };
  // After `broadcast` exists: syncing the bundled skills pushes skill_update (before, it hit the TDZ and logged a ReferenceError)
  if (skillService && skillsOpt?.bundled === true) skillService.syncBundled(BUNDLED_SKILLS);
  // Front 3: settings, scan and map changes reach the control clients (vault_ is control-only)
  opts.vault?.onStatus((status) => broadcast({ type: 'vault_update', status }));
  // Claude permission cards: only control clients see or answer them (isControlOnlyPush + READ_ALLOWED), and with nobody
  // to answer, the card is `unavailable` so the hook falls back to the terminal prompt
  let cardCounter = 0;
  const perm = opts.permissions;
  const permissionCards = perm
    ? new PermissionCards({
        broadcast: (msg) => broadcast(msg),
        hasControlClient: () => [...clients].some((c) => capabilities.get(c) === 'control' && c.readyState === c.OPEN),
        audit: (actor, action, detail) => perm.audit.record(actor, action, detail),
        rules: opts.rules,
        counts: perm.counts,
        // one #N space with the memory proposals and the brain's requests when there is memory
        nextNumber: () => (mem ? mem.memories.reserveNumber() : ++cardCounter),
        style: () => perm.style.get(),
        // a rule just learned closes the project's other open cards that it now covers (never one with risk)
        reevaluate: (projectRoot) => {
          for (const c of permissionCards?.pendingForProject(projectRoot) ?? []) {
            const r = opts.manager.previewGate(c.sessionId, c.tool, c.input);
            if (r?.decision === 'allow' && r.rule.startsWith('learned:')) permissionCards?.closeByRule(c.id);
          }
        },
        protectedPaths: () => [opts.dataDir],
        voiceRisk: () => opts.voiceRisk?.get() === true,
        agentOf: (sessionId) => {
          const preset = opts.manager.get(sessionId)?.preset;
          return preset === 'codex' || preset === 'antigravity' || preset === 'opencode' ? preset : 'claude';
        },
      })
    : undefined;
  const cardsOrThrow = (): PermissionCards => {
    if (!permissionCards) throw new Error(PERMISSIONS_UNAVAILABLE);
    return permissionCards;
  };
  /** Answers to cards, rules and the style are clicks of the interface: control only (READ_ALLOWED already refuses a read client; this is the second lock). */
  const requireControlClient = (capability: Capability | undefined): void => {
    if (capability !== 'control') throw new Error('forbidden');
  };
  /** The brain's words that reach the user are also the history: final answers and notify_user (spec 3M §2.1). */
  const brainBroadcast = (msg: ServerMessage) => {
    broadcast(msg);
    // a silent answer (spoken turn, silence token) drops only the Jarbas side: the user's own spoken line was already
    // stored when it was said (conversations.say), and nothing of the answer is recorded, shown or spoken
    if (msg.type !== 'brain_message' || !msg.final || msg.silent === true) return;
    try {
      conversations?.recordJarbas(msg.text);
    } catch (err) {
      // already shown to the user: a failed history write must not fail notify_user (the brain would notify again)
      log('brain message not recorded in the history', { error: err instanceof Error ? err.message : String(err) });
    }
  };

  const routerSettings = (): RouterSettings => {
    const r = opts.router;
    if (!r) throw new Error(ROUTER_UNAVAILABLE);
    return { ...r.store.config(), keySet: r.keySet(), spentTodayUsd: r.store.spentTodayUsd(), decisions: r.store.decisions() };
  };

  /** list_projects / register_project: whether the folder is a git repository (the "ramo isolado" option), checked when listed. */
  const withGit = <T extends { realRoot: string }>(p: T): T & { git?: true } => (looksLikeGitRoot(p.realRoot) ? { ...p, git: true } : p);

  // Fase 4: the diff panel and Commit / Push / PR of a session's folder (the message is drafted by the confined `claude -p`, when there is one)
  const gitReview = createGitReview({
    dataDir: opts.dataDir,
    projects: opts.projects,
    sessions: opts.manager,
    draft: () => (setup && 'createProvider' in setup ? setup.draft : undefined),
    workDir: () => {
      const dir = path.join(opts.dataDir, 'brain', 'git-draft');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    },
    audit: (action, detail) => opts.manager.auditUserAction(action, detail),
    log,
    ...opts.gitReview,
  });

  const dispatch = async (msg: ClientMessage, capability: Capability | undefined, ws: WebSocket): Promise<unknown> => {
    switch (msg.type) {
      case 'list_sessions':
        return opts.manager.list();
      case 'spawn_session': {
        // session board: a title the user typed is theirs (only a control client gets here)
        const typed = (info: SessionInfo): SessionInfo => {
          if (msg.titleTyped === true) opts.board?.userNamed(info.id);
          return info;
        };
        if (msg.origin === undefined) return typed(await opts.manager.spawn(msg.spec, { actor: 'user' }));
        // Plan 3S-2: a hand-off's origin is re-resolved here (title, resume key, claude.ai link) and kept with the session
        const externalOrigin = await resolveOrigin(msg.origin);
        // the initial prompt of a hand-off is the summary of someone else's conversation: the audit holds its size only
        return typed(
          await opts.manager.spawn(msg.spec, {
            actor: 'user',
            ...(externalOrigin !== undefined ? { externalOrigin } : {}),
            ...(msg.spec.initialPrompt !== undefined ? { auditInitialPromptChars: true } : {}),
          }),
        );
      }
      case 'send_input':
        await opts.manager.send(msg.sessionId, msg.text, 'user');
        return null;
      case 'stop_session':
        await opts.manager.stop(msg.sessionId, 'stopped by user', 'user');
        return null;
      case 'remove_worktree':
      {
        // the answer carries the id only: a session window may ask this, and the full session holds the initial prompt
        const done = await opts.manager.removeWorktree(msg.sessionId, 'user', msg.apagarIgnorados === true ? { allowIgnored: true } : {});
        return { id: done.id };
      }
      case 'reopen_session':
      {
        // control only (READ_ALLOWED does not list it); the answer is the new id and where it opened, never the session
        requireControlClient(capability);
        const r = await opts.manager.reopen(msg.sessionId, 'user');
        return { id: r.session.id, worktree: r.worktree };
      }
      // Fase 4: control only (READ_ALLOWED does not list them; the second lock is here). Commit is local; push and PR answer a card first.
      case 'git_status':
        requireControlClient(capability);
        return gitReview.status(msg.sessionId);
      case 'git_diff':
        requireControlClient(capability);
        return gitReview.diff(msg.sessionId, msg.paths);
      case 'git_draft_message':
        requireControlClient(capability);
        return gitReview.draft(msg.sessionId, msg.paths);
      case 'git_commit':
        requireControlClient(capability);
        return gitReview.commit(msg.sessionId, msg.message, msg.paths);
      case 'git_push':
        requireControlClient(capability);
        return gitReview.push(msg.sessionId, { ...(msg.cardId !== undefined ? { cardId: msg.cardId } : {}), ...(msg.direto === true ? { direto: true as const } : {}) });
      case 'git_pr':
        requireControlClient(capability);
        return gitReview.pr(msg.sessionId, { title: msg.title, body: msg.body, ...(msg.draft === true ? { draft: true as const } : {}), ...(msg.cardId !== undefined ? { cardId: msg.cardId } : {}) });
      case 'respond_permission':
        await opts.manager.respondPermission(msg.sessionId, msg.requestId, msg.decision, 'user');
        return null;
      case 'replay':
        return opts.events.sinceBounded(msg.sinceSeq, msg.limit, REPLAY_MAX_BYTES);
      case 'list_projects':
        return opts.projects.list().map(withGit);
      case 'register_project': {
        validateProjectRoot(msg.root, [opts.dataDir]);
        const wasRegistered = opts.projects.has(msg.root);
        const project = opts.projects.add(msg.root, msg.name, Date.now());
        // a project registered anew starts on the global default: a level left behind for its root never comes back
        if (!wasRegistered) autonomy?.forgetProject(project.root);
        opts.manager.auditUserAction('register_project', { root: project.root, displayRoot: project.displayRoot, name: project.name });
        return withGit(project);
      }
      case 'remove_project':
        requireAbsolute(msg.root, 'root');
        opts.projects.remove(msg.root);
        // audited as soon as the project is gone (a failing level cleanup or push never hides the removal)
        opts.manager.auditUserAction('remove_project', { root: msg.root });
        // a removed project forgets its level (re-registering it never brings an old "autônomo total" back)
        autonomy?.clearProject(msg.root);
        return null;
      case 'get_rules':
        // reading stays open: a session in a folder that is not registered may have learned rules the user must be able to see
        return opts.rules.get(requireAbsolute(msg.projectRoot, 'projectRoot'));
      case 'set_rules':
        requireRegistered(opts.projects, msg.projectRoot);
        // the learned rules are kept: the dialog only edits the manual list
        opts.rules.set(msg.projectRoot, { ...opts.rules.get(msg.projectRoot), allowCommands: msg.allowCommands });
        // counts only: the commands themselves never reach the audit log
        opts.manager.auditUserAction('set_rules', { count: msg.allowCommands.length });
        return null;
      case 'answer_permission_card':
        requireControlClient(capability);
        // only the decision travels: the daemon recomputes whatever a rule would say
        cardsOrThrow().answer(msg.requestId, msg.decision, 'click');
        return null;
      case 'list_permission_cards':
        requireControlClient(capability);
        return cardsOrThrow().list();
      case 'answer_rule_suggestion':
        requireControlClient(capability);
        cardsOrThrow().answerSuggestion(msg.suggestionId, msg.accept);
        return null;
      case 'remove_learned_rule': {
        requireControlClient(capability);
        requireAbsolute(msg.projectRoot, 'projectRoot');
        const removed = opts.rules.removeLearned(msg.projectRoot, msg.ruleId);
        if (!removed) throw new Error('regra não encontrada');
        // the kind only: the rule's text is a command
        opts.manager.auditUserAction('rule_removed', { kind: removed.kind });
        return opts.rules.get(msg.projectRoot);
      }
      case 'get_permission_style':
        requireControlClient(capability);
        if (!perm) throw new Error(PERMISSIONS_UNAVAILABLE);
        return perm.style.get();
      case 'set_permission_style':
        requireControlClient(capability);
        if (!perm) throw new Error(PERMISSIONS_UNAVAILABLE);
        perm.style.set(msg.style);
        opts.manager.auditUserAction('permission_style_set', { style: msg.style });
        return perm.style.get();
      case 'mcp_list':
      case 'mcp_add':
      case 'mcp_update':
      case 'mcp_remove':
      case 'mcp_set_secret':
      case 'mcp_test': {
        requireControlClient(capability);
        if (!ext) throw new Error(MCP_UNAVAILABLE);
        if (msg.type === 'mcp_list') return ext.state();
        if (msg.type === 'mcp_test') return await ext.test(msg.id);
        const before = ext.launch()?.revision;
        const state =
          msg.type === 'mcp_add'
            ? await ext.add(msg.server)
            : msg.type === 'mcp_update'
              ? await ext.update(msg.id, msg.patch)
              : msg.type === 'mcp_remove'
                ? ext.remove(msg.id)
                : ext.setSecret(msg.id, msg.name, msg.value);
        // an idle brain on the old set restarts now (resumed on the next text); one in a turn, on the next text
        if (before !== ext.launch()?.revision) await host?.connectionsChanged();
        return state;
      }
      case 'browser_endpoint_set': {
        requireControlClient(capability);
        if (!ext) throw new Error(MCP_UNAVAILABLE);
        const before = ext.launch()?.revision;
        ext.setBrowserEndpoint(msg.url, msg.token);
        // an idle brain on the old set restarts now (resumed on the next text); one in a turn, on the next text
        if (before !== ext.launch()?.revision) await host?.connectionsChanged();
        return { ok: true };
      }
      // Bridges: control only (READ_ALLOWED does not list them; this is the second lock). hermes_ask is the user's own click on
      // text the user typed: no card, same service as the brain's path.
      case 'bridges_state':
        requireControlClient(capability);
        return {
          ...(hermes ? await hermes.state() : { hermes: { available: false, reason: HERMES_BRIDGE_UNAVAILABLE } }),
          ...(remote ? { grok: remote.grok.availability(), muse: await remote.muse.availability() } : {}),
        };
      case 'bridge_waits':
        requireControlClient(capability);
        return { waits: [...(hermes?.waits() ?? []), ...(remote?.waits() ?? [])] };
      case 'bridge_cancel':
        requireControlClient(capability);
        // a wait that already ended is nothing to cancel: its final state was pushed
        if (!hermes?.cancel(msg.id)) remote?.cancel(msg.id);
        return null;
      case 'hermes_profiles':
        requireControlClient(capability);
        return { profiles: await hermesOrThrow().profiles('user') };
      case 'hermes_sessions':
        requireControlClient(capability);
        return { sessions: await hermesOrThrow().sessions('user', msg.profile, msg.limit ?? HERMES_UI_SESSIONS_DEFAULT) };
      case 'hermes_ask':
        requireControlClient(capability);
        return await hermesOrThrow().ask('user', msg.profile, msg.text, msg.sessao);
      case 'grok_status':
        requireControlClient(capability);
        return grokOrThrow().status();
      case 'grok_settings_set':
        requireControlClient(capability);
        return await grokOrThrow().configure(msg.patch);
      case 'grok_set_key':
        requireControlClient(capability);
        // the value is never logged, audited nor echoed: only that a key is (not) defined
        return grokOrThrow().setKey(msg.value);
      case 'grok_send':
        requireControlClient(capability);
        return await grokOrThrow().send('user', msg.text);
      case 'grok_replies':
        requireControlClient(capability);
        return grokOrThrow().replies();
      case 'grok_read': {
        requireControlClient(capability);
        const text = grokOrThrow().read('user', msg.requestId);
        if (text === undefined) throw new Error('essa resposta do Grok Bot não está mais guardada');
        return { text };
      }
      case 'muse_status':
        requireControlClient(capability);
        return await museOrThrow().status();
      case 'muse_set_enabled':
        requireControlClient(capability);
        return await museOrThrow().setEnabled(msg.enabled);
      case 'muse_ask':
        requireControlClient(capability);
        return await museOrThrow().ask('user', msg.text, { ...(msg.thread !== undefined ? { thread: msg.thread } : {}), ...(msg.newThread ? { newThread: true } : {}) });
      case 'get_brain_model':
        requireControlClient(capability);
        if (!brain?.model) throw new Error(BRAIN_MODEL_UNAVAILABLE);
        return brain.model.get();
      case 'set_brain_model': {
        requireControlClient(capability);
        if (!brain?.model) throw new Error(BRAIN_MODEL_UNAVAILABLE);
        const before = brain.model.get();
        brain.model.set(msg.model);
        opts.manager.auditUserAction('brain_model_set', { model: msg.model });
        // an idle brain on another model restarts now (its conversation is resumed on the next text); one in the middle of a turn, on the next text
        if (before !== msg.model) await host?.modelChanged();
        return brain.model.get();
      }
      case 'get_brain_settings':
        requireControlClient(capability);
        return requireBackends().settings();
      case 'set_brain_settings': {
        requireControlClient(capability);
        const b = requireBackends();
        if (msg.provider === undefined && msg.apiModel === undefined && msg.customUrl === undefined && msg.profile === undefined) throw new Error('nada para alterar');
        // an incomplete API brain (no model, no address, no saved key) is refused before anything is written
        b.assertActivatable({ ...(msg.provider !== undefined ? { provider: msg.provider } : {}), ...(msg.apiModel !== undefined ? { apiModel: msg.apiModel } : {}), ...(msg.customUrl !== undefined ? { customUrl: msg.customUrl } : {}) });
        const before = b.backend();
        // audited by code only: never the model text nor the address
        if (msg.customUrl !== undefined) {
          const keyDropped = b.setCustomUrl(msg.customUrl);
          opts.manager.auditUserAction('brain_api_url_set', {});
          // the Personalizado key was bound to the old address: it is gone, the user types it again (code only, no address)
          if (keyDropped) opts.manager.auditUserAction('brain_key_dropped', { provider: 'custom' });
        }
        if (msg.apiModel !== undefined) {
          b.setApiModel(msg.apiModel.provider, msg.apiModel.model);
          opts.manager.auditUserAction('brain_api_model_set', { provider: msg.apiModel.provider });
        }
        if (msg.profile !== undefined) {
          b.setProfile(msg.profile);
          opts.manager.auditUserAction('brain_profile_set', { profile: msg.profile });
        }
        if (msg.provider !== undefined) {
          b.setProvider(msg.provider);
          opts.manager.auditUserAction('brain_provider_set', { provider: msg.provider });
        }
        // an idle brain on another backend restarts now (resumed or renewed on the next text); one in a turn, on the next text
        if (before !== b.backend()) await host?.modelChanged();
        return b.settings();
      }
      case 'brain_set_key': {
        requireControlClient(capability);
        const b = requireBackends();
        const before = b.backend();
        // the value is never logged, audited nor echoed: only that a key is (not) defined
        const changed = b.setKey(msg.provider, msg.value);
        if (changed) opts.manager.auditUserAction('brain_key_set', { provider: msg.provider, defined: msg.value !== '' });
        if (before !== b.backend()) await host?.modelChanged();
        return b.settings();
      }
      case 'brain_test': {
        requireControlClient(capability);
        const b = requireBackends();
        try {
          const result = await b.test(msg.provider);
          opts.manager.auditUserAction('brain_test', { provider: msg.provider, ok: true });
          return result;
        } catch (err) {
          opts.manager.auditUserAction('brain_test', { provider: msg.provider, ok: false });
          throw err;
        }
      }
      case 'send_keys':
        await opts.manager.sendKeys(msg.sessionId, msg.data, 'user');
        return null;
      case 'resize_session':
        await opts.manager.resize(msg.sessionId, msg.cols, msg.rows);
        return null;
      case 'pair_request':
        if (!opts.pairing) throw new Error(PAIRING_UNAVAILABLE);
        return opts.pairing.request();
      case 'pair_confirm': {
        if (!opts.pairing) throw new Error(PAIRING_UNAVAILABLE);
        const paired = opts.pairing.confirm(msg.code);
        // Every control client learns that a new one exists (the read client that just paired does not get it).
        broadcast({ type: 'paired_client', at: Date.now() });
        return paired;
      }
      case 'shutdown':
        opts.manager.auditUserAction('shutdown_requested', {});
        // After the reply is on its way: shutdown closes this very connection.
        setImmediate(() => {
          try {
            opts.onShutdownRequested?.();
          } catch (err) {
            log('shutdown handler failed', { error: err instanceof Error ? err.message : String(err) });
          }
        });
        return null;
      case 'list_memories':
      case 'add_memory':
      case 'update_memory':
      case 'delete_memory':
      case 'list_memory_proposals':
      case 'resolve_memory_proposal':
      case 'list_memory_discards':
      case 'restore_memory_discard':
      case 'get_soul':
      case 'set_soul':
        return handleMemoryMessage(msg, memoryDeps());
      case 'list_messages':
      case 'search_messages':
      case 'delete_conversation':
      case 'delete_all_history':
      case 'new_conversation':
        if (!mem || !conversations) throw new Error(MEMORY_UNAVAILABLE);
        return handleConversationMessage(msg, { service: conversations, repo: mem.conversations });
      case 'create_task':
        if (msg.origin !== undefined) {
          // Plan 3S-2: a hand-off's origin becomes the task's first note (title + how to get back to it), re-resolved here
          const origin = await resolveOrigin(msg.origin);
          if (origin !== undefined) return handleTaskMessage({ ...msg, notes: [externalOriginNote(origin), ...(msg.notes ?? [])] }, taskDeps());
        }
        return handleTaskMessage(msg, taskDeps());
      case 'list_tasks':
      case 'get_task':
      case 'update_task':
      case 'archive_task':
      case 'delete_task':
      case 'add_task_note':
      case 'link_session':
      case 'unlink_session':
      case 'export_obsidian':
        return handleTaskMessage(msg, taskDeps());
      case 'get_autonomy':
        return autonomyService().state();
      case 'set_autonomy':
        // only through a control client (any control credential is full trust: the daemon cannot verify the click);
        // the brain has no tool for it and typed text never reaches here
        return autonomyService().set(msg.projectRoot, msg.level, msg.acknowledgeRisk === true);
      case 'set_mission_approval': {
        // like the level: the user's click in the interface; the brain has no tool for it and no voice or typed text gets here
        const levels = autonomyService();
        if (!opts.mission) throw new Error(AUTONOMY_UNAVAILABLE);
        opts.mission.set(msg.projectRoot, msg.enabled);
        return levels.state();
      }
      case 'set_voice_risk':
        // the same trust as the mission switch: the interface asks for a real click; no brain, voice or typed text gets here
        requireControlClient(capability);
        return autonomyService().setVoiceRisk(msg.enabled);
      case 'remote_access_open': {
        requireControlClient(capability);
        dropRemoteClients();
        const token = remoteCredential.open();
        opts.manager.auditUserAction('remote_access_opened', {});
        return { token };
      }
      case 'remote_access_close':
        requireControlClient(capability);
        remoteCredential.close();
        dropRemoteClients();
        opts.manager.auditUserAction('remote_access_closed', {});
        return null;
      case 'set_remote_risk':
        requireControlClient(capability);
        if (!opts.remoteRisk) throw new Error(PERMISSIONS_UNAVAILABLE);
        opts.remoteRisk.set(msg.on);
        opts.manager.auditUserAction('remote_risk_set', { on: msg.on });
        // what the phone may approve just changed: the open cards and requests go to it again
        for (const card of permissionCards?.listForPhone(opts.remoteRisk.get()) ?? []) toPhones({ type: 'permission_card', card });
        for (const request of requests.list()) toPhones({ type: 'brain_request', request: phoneRequest(request) });
        return { on: opts.remoteRisk.get() };
      case 'get_remote_risk':
        requireControlClient(capability);
        return { on: opts.remoteRisk?.get() === true };
      case 'voice_card_answer': {
        requireControlClient(capability);
        const r = cardsOrThrow().answerVoice(msg.number, msg.yes, msg.form);
        return { notice: r.notice };
      }
      case 'set_mission_decider': {
        const levels = autonomyService();
        if (!opts.mission) throw new Error(AUTONOMY_UNAVAILABLE);
        opts.mission.setDecider(msg.decider ?? undefined);
        return levels.state();
      }
      case 'brain_say': {
        // `confirmo N` / `recuso N` / `confirmo N destrutivo` from a control client is answered here and never reaches
        // the brain, the conversation nor the history (spec 3M §5.4). Spoken (origin 'voice', spec 3B §5) it is applied
        // only to a request without risk, in the short form. brain_say is control-only anyway; the check is defence in
        // depth. The brain's own words (notify_user, answers) never come through here.
        // 'voice_followup' (the window opened after Jarbas spoke) is a spoken origin like 'voice', with every restriction of it
        const spoken = msg.origin === 'voice' || msg.origin === 'voice_followup';
        const origin = spoken ? 'voice' : 'typed';
        // the phone: like a routine, nothing it writes ever answers a request (remoteDispatch sets the origin)
        const phone = msg.origin === 'remote';
        let typed = capability === 'control' || phone ? parseConfirmCommand(msg.text) : undefined;
        // A bare "sim"/"não" is a confirmation only when something is open; spoken, only in the window that opens after
        // Jarbas spoke (the card was just announced); never from a routine. Otherwise it is ordinary conversation.
        // The voice controller turns a bare yes into `confirmo N` for the request it announced; a bare word that arrives as
        // spoken text is never bound to anything the daemon can see, so it is conversation.
        if (typed?.bare && (msg.origin === 'routine' || origin === 'voice' || openItems().length === 0)) typed = undefined;
        if (phone && (typed || (openItems().length > 0 && /^\s*autorizo\b/.test(foldText(msg.text))))) {
          opts.manager.auditUserAction('typed_confirmation', { kind: 'none', origin: 'remote', applied: false });
          return { notice: REMOTE_BY_BUTTON };
        }
        if (typed) {
          // a routine (origin 'routine') is stricter than a spoken text: nothing it says is ever applied, and nothing
          // is looked up (the runner refuses these texts too; this is the daemon's own gate)
          const routine = msg.origin === 'routine';
          const { kind, notice, applied } = routine
            ? { kind: 'none' as const, notice: ROUTINE_NEVER_CONFIRMS, applied: false }
            : origin === 'voice'
              ? answerSpoken(typed)
              : answerTyped(typed);
          opts.manager.auditUserAction('typed_confirmation', {
            kind,
            id: typed.id,
            approve: typed.approve,
            destructive: typed.destructive,
            origin: routine ? 'routine' : origin,
            applied,
          });
          return { notice };
        }
        // Frente 2: Jev decides first (a routine of the user, a quick answer, or on to the brain, maybe with a raised risk). It never
        // sees a confirmation (handled above) and any failure of it is `pass`: the brain gets the text exactly as before.
        let riskyTurn = false;
        if (opts.router && (capability === 'control' || capability === 'remote') && msg.skipRouter !== true) {
          const r = await opts.router.service.route({ text: msg.text, origin: msg.origin, ...(msg.routines ? { routines: msg.routines } : {}) });
          // the credential may have died while the router was deciding
          if (capability === 'remote' && capabilities.get(ws) !== 'remote') throw new Error('forbidden');
          // the id must be one the client offered in this very message
          if (r.kind === 'routine' && msg.routines?.some((x) => x.id === r.id)) return { routine: r.id };
          if (r.kind === 'quick' && conversations) return conversations.sayQuick(msg.text, r.answer, msg.origin);
          if (r.kind === 'pass') {
            riskyTurn = r.riskRaised;
            if (r.hint !== undefined) conversations?.addNotice(r.hint);
          }
        }
        // the flag goes with this very turn (set when the host takes it, so its first tool call already sees it)
        const turnOpts = riskyTurn ? { risky: true } : {};
        // with conversations, the user's words are recorded (and a due rotation runs) before the brain gets them
        try {
          if (conversations) return await conversations.say(msg.text, msg.origin, turnOpts);
          await brainHost().say(msg.text, msg.origin, turnOpts);
          return null;
        } catch (err) {
          // a brain that cannot even be started (Claude missing or not logged in, a corrupt provider): the host never ran, so it
          // never audited it. Code only, no text.
          if (unavailableNow() !== undefined) brain?.audit.record('system', 'brain_start_failed', { code: backends?.providerInvalid() ? 'bad_provider' : 'unavailable' });
          throw err;
        }
      }
      case 'get_router_settings':
        requireControlClient(capability);
        return routerSettings();
      case 'set_router_settings': {
        requireControlClient(capability);
        const r = opts.router;
        if (!r) throw new Error(ROUTER_UNAVAILABLE);
        const patch: Partial<RouterConfig> = {
          ...(msg.enabled !== undefined ? { enabled: msg.enabled } : {}),
          ...(msg.threshold !== undefined ? { threshold: msg.threshold } : {}),
          ...(msg.quickModel !== undefined ? { quickModel: msg.quickModel } : {}),
          ...(msg.dailyCapUsd !== undefined ? { dailyCapUsd: msg.dailyCapUsd } : {}),
        };
        if (Object.keys(patch).length === 0) throw new Error('nada para alterar');
        try {
          r.store.set(patch);
        } catch (err) {
          if (err instanceof RouterConfigError) throw err;
          throw new Error('não foi possível gravar o roteador');
        }
        // codes and numbers only: never the model id
        opts.manager.auditUserAction('router_settings_set', {
          fields: Object.keys(patch),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.threshold !== undefined ? { threshold: patch.threshold } : {}),
          ...(patch.dailyCapUsd !== undefined ? { dailyCapUsd: patch.dailyCapUsd } : {}),
          ...(patch.quickModel !== undefined ? { quickModelSet: patch.quickModel !== '' } : {}),
        });
        return routerSettings();
      }
      case 'brain_stop':
        await brainHost().stop();
        return null;
      case 'brain_reset':
        // Since v5 "nova conversa" rotates (closing turn + summary) instead of only forgetting. Like new_conversation,
        // an unavailable brain never makes it throw: the conversation is closed without a summary.
        if (conversations) {
          opts.manager.auditUserAction('brain_reset', {});
          await conversations.newConversation('user');
          return null;
        }
        await brainHost().reset();
        return null;
      case 'brain_confirm':
        requireBrain();
        requests.answer(msg.requestId, msg.approve);
        return null;
      case 'list_brain_requests':
        requireBrain();
        return requests.list();
      case 'voice_event':
        // Plan 3B, ledger R1: the desktop reports, the daemon audits. The schema is strict (enums and counters only),
        // so the detail is recorded as is; no text can reach the audit through here. Over budget: dropped silently.
        if (allowVoiceEvent(ws)) opts.manager.auditUserAction(`voice_${msg.event}`, { ...msg.detail });
        return null;
      case 'snapshot_db': {
        if (!opts.snapshot) throw new Error(SNAPSHOT_UNAVAILABLE);
        const r = await opts.snapshot();
        // counts only: the path is in the reply (the desktop deletes the file), never in the audit
        opts.manager.auditUserAction('snapshot_db', { bytes: r.bytes, userVersion: r.userVersion });
        return r;
      }
      case 'audit_event':
        // Plan 3S-1: desktop-originated events (backup/restore) share the voice events' budget; the strict per-event
        // schema (enums, counters, booleans) keeps paths and names out
        if (allowVoiceEvent(ws)) opts.manager.auditUserAction(`desktop_${msg.event}`, { ...msg.detail });
        return null;
      case 'list_external_sessions': {
        // Plan 3S-2: read-only scan of the configured home; titles/cwds go to the client, never to the audit
        const listed = await externalService().list(msg.provider);
        // a row whose id an open Jarbas session already continues: the dialog marks it and does not offer "Continuar"
        const open = opts.manager.activeResumeStates();
        if (open.size === 0) return listed;
        return listed.map((e) => ((e.provider === 'claude' || e.provider === 'codex') && open.has(e.externalId) ? { ...e, openInJarbas: true } : e));
      }
      case 'import_session':
        // Plan 3S-2 (control only; never an MCP tool): the renderer sends an id, the daemon re-resolves file and cwd
        return withExternalAudit(async (): Promise<SessionInfo> => {
          const r = await externalService().resolve(msg.provider, msg.externalId);
          if (!r.entry.resumable) throw new ExternalError(r.entry.reason ?? 'provider_unavailable');
          const cwd = r.entry.cwd;
          if (cwd === undefined) throw new ExternalError('cwd_missing');
          try {
            // the same rule the manager applies (existing, absolute, not a root, clear of the data dir), mapped to a code
            validateProjectRoot(cwd, [opts.dataDir]);
          } catch {
            throw new ExternalError('cwd_missing');
          }
          // the session keeps the name it had in the board
          const title = msg.title ?? r.entry.alias ?? (r.entry.title.length > 0 ? r.entry.title : `Sessão ${msg.provider}`);
          // synchronous, right before the import (which persists the resume state before its first await): a session
          // still open in Jarbas with this id (imported, or a spawned worker whose hook reported it) refuses a second one
          if (opts.manager.hasActiveResumeState(r.entry.externalId)) throw new ExternalError('busy');
          let info: SessionInfo;
          try {
            // the origin (the id is the resume key, the tool's own title) is stored with the session: it survives restarts
            const externalOrigin = { provider: msg.provider, externalId: r.entry.externalId, title: r.entry.title };
            info = await opts.manager.import({ kind: 'pty', preset: msg.provider, projectRoot: cwd, title }, r.entry.externalId, { actor: 'user', externalOrigin });
          } catch (err) {
            if (err instanceof ImportRefusedError) throw new ExternalError('provider_unavailable');
            throw err;
          }
          // the provider only: the session row and the spawn_session audit already name the session. A resume that
          // failed (status error) is not an import: the row and its error event say so
          if (info.status !== 'error') opts.manager.auditUserAction('session_imported', { provider: msg.provider });
          return info;
        });
      case 'handoff_summary':
        // Plan 3S-2 (control only): text only, returned to the client; the daemon keeps nothing of it
        return withExternalAudit(async (): Promise<HandoffSummary> => {
          const summarize = setup && 'createProvider' in setup ? setup.summarize : undefined;
          if (!summarize) throw new ExternalError('summary_failed');
          if (handoffBusy) throw new ExternalError('busy');
          // taken before the (async) excerpt read, so two concurrent requests can never both pass the check
          handoffBusy = true;
          try {
            const { entry, excerpt } = await externalService().excerpt(msg.provider, msg.externalId);
            let summary: string;
            try {
              // a dedicated empty folder for the one-shot process (never the brain's work dir, which the brain recreates)
              const workDir = path.join(opts.dataDir, 'brain', 'handoff');
              fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
              summary = (await summarize(excerpt, { workDir })).slice(0, HANDOFF_SUMMARY_MAX);
            } catch (err) {
              log('handoff summary failed', { error: err instanceof Error ? err.name : 'unknown' });
              throw new ExternalError('summary_failed');
            }
            // the provider and the size of what was read: never the text, the title or the cwd
            opts.manager.auditUserAction('handoff_summary', { provider: msg.provider, chars: excerpt.length });
            return {
              provider: msg.provider,
              externalId: entry.externalId,
              title: entry.title,
              ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
              summary,
              chars: excerpt.length,
            };
          } finally {
            handoffBusy = false;
          }
        });
      case 'register_chat_export':
        // Plan 3S-2 (control only; from the desktop's main process, which parsed the file the user picked): in memory only
        return withExternalAudit(async (): Promise<ChatExportRegistered> => {
          const registered = externalService().registerChat(msg.replace, msg.conversations);
          opts.manager.auditUserAction('chat_export_registered', { conversations: registered, replace: msg.replace });
          return { registered };
        });
      case 'get_accounts':
        return accountsSvc().service.status(msg.refresh === true);
      case 'open_account_login':
        return openAccountLogin(msg.provider);
      case 'get_external_index':
        return indexerSvc().status();
      case 'set_external_index':
        // consent: the scope of the persistent index (off | all | some folders); codes and counts only in the audit (inside setScope)
        return indexerSvc().setScope(msg.mode, msg.folders);
      case 'rename_session':
        // Item 0: the user renames a Jarbas session (audited by id and length only, inside the manager)
        return opts.manager.rename(msg.sessionId, msg.title, 'user');
      case 'rename_external_session':
        // Item 0: the user's own alias for a session of another tool; never written to the tool's folders
        return withExternalAudit(async (): Promise<ExternalSession> => {
          const r = await externalService().resolve(msg.provider, msg.externalId);
          const alias = indexerSvc().setAlias(msg.provider, r.entry.externalId, msg.name);
          opts.manager.auditUserAction('rename_external', { provider: msg.provider, chars: alias?.length ?? 0 });
          const { alias: _previous, ...rest } = r.entry;
          return alias !== undefined ? { ...rest, alias } : rest;
        });
      case 'get_session_board':
      case 'board_group_create':
      case 'board_group_update':
      case 'board_group_delete':
      case 'board_group_order':
      case 'board_items_set':
      case 'board_propose':
      case 'board_apply':
      case 'board_undo':
      case 'board_offer_later': {
        // control only (not in READ_ALLOWED; this is the second lock): never the brain, a voice or a reader
        requireControlClient(capability);
        const board = opts.board;
        if (!board) throw new Error(BOARD_UNAVAILABLE);
        switch (msg.type) {
          case 'get_session_board':
            return board.board();
          case 'board_group_create':
            return board.createGroup(msg.name, msg.emoji);
          case 'board_group_update':
            return board.updateGroup(msg.groupId, {
              ...(msg.name !== undefined ? { name: msg.name } : {}),
              ...(msg.emoji !== undefined ? { emoji: msg.emoji } : {}),
              ...(msg.collapsed !== undefined ? { collapsed: msg.collapsed } : {}),
            });
          case 'board_group_delete':
            return board.deleteGroup(msg.groupId);
          case 'board_group_order':
            return board.orderGroups(msg.groupIds);
          case 'board_items_set': {
            const { type: _t, reqId: _r, refs, ...change } = msg;
            return board.setItems(refs, change as BoardChanges);
          }
          case 'board_propose':
            return board.propose(msg.mode);
          case 'board_apply':
            return board.apply(msg.proposalId, msg.skip);
          case 'board_undo':
            return board.undo();
          default:
            return board.offerLater();
        }
      }
      case 'get_vault_settings':
      case 'set_vault_settings':
      case 'vault_status':
      case 'vault_refresh_map':
      case 'list_reflections':
      case 'reflect_now':
      case 'create_task_from_reflection':
      case 'list_skill_proposals':
      case 'dismiss_skill_proposal':
      case 'undo_memory_auto':
        // Front 3: control-only; no vault service (a test without one) answers "indisponível"
        requireControlClient(capability);
        if (!opts.vault) throw new Error(VAULT_UNAVAILABLE);
        return handleVaultMessage(msg, {
          vault: opts.vault,
          extra: async (m) => {
            if (m.type === 'undo_memory_auto') {
              if (!memory) throw new Error(MEMORY_UNAVAILABLE);
              return memory.undoAuto(m.proposalId);
            }
            if (!reflection) throw new Error(VAULT_UNAVAILABLE);
            switch (m.type) {
              case 'list_reflections':
                return reflection.list(m.limit).map(reflectionWire);
              case 'reflect_now':
                return reflectionWire(await reflection.reflectNow(m.source));
              case 'create_task_from_reflection':
                return reflection.createTaskFromReflection(m.id);
              case 'list_skill_proposals':
                return reflection.skillProposals();
              case 'dismiss_skill_proposal':
                return reflection.dismissSkillProposal(m.id);
              default:
                throw new Error(VAULT_UNAVAILABLE);
            }
          },
        });
      case 'list_skills':
      case 'get_skill':
      case 'set_skill_flags':
      case 'remove_skill':
      case 'restore_skill_version':
      case 'undo_skill_auto':
      case 'preview_skill_proposal':
      case 'skill_preview':
      case 'skill_approve':
      case 'list_skill_sources':
      case 'add_skill_source':
      case 'remove_skill_source':
      case 'browse_skill_source':
      case 'preview_skill_from_source':
      case 'check_skill_update':
      case 'run_skill':
        // Front 4 (v9): control-only; the brain, a reader and a voice never reach these. No skill base (a test without one): "indisponível"
        requireControlClient(capability);
        if (!skillService) throw new Error(SKILLS_UNAVAILABLE);
        return handleSkillMessage(msg, { skills: skillService, ...(skillSources ? { sources: skillSources } : {}), ...(skillRunner ? { runner: skillRunner } : {}), ...(monitorWatcher ? { monitor: monitorWatcher } : {}), projects: opts.projects, audit: (actor, action, detail) => skillsOpt?.audit.record(actor, action, detail) });
      case 'health': {
        const health: Health = {
          uptimeMs: Date.now() - opts.startedAt,
          activeSessions: opts.manager.list().filter((s) => !TERMINAL_STATUSES.includes(s.status)).length,
          lastSeq: opts.events.lastSeq(),
          protocolVersion: PROTOCOL_VERSION,
          ...(opts.schemaVersion !== undefined ? { schemaVersion: opts.schemaVersion } : {}),
          ...(opts.logBytes ? { logBytes: opts.logBytes() } : {}),
        };
        return health;
      }
    }
  };

  /** The phone's messages (REMOTE_ALLOWED), each with its own limits. Audit: ids and counts only. */
  const remoteDispatch = async (msg: ClientMessage, ws: WebSocket): Promise<unknown> => {
    switch (msg.type) {
      case 'list_sessions':
        return opts.manager.list().map(remoteSession);
      case 'list_projects':
      case 'health':
        return dispatch(msg, 'remote', ws);
      case 'list_brain_requests':
        return ((await dispatch(msg, 'remote', ws)) as BrainRequest[]).map(phoneRequest);
      case 'list_tasks':
        return dispatch({ type: 'list_tasks', reqId: msg.reqId }, 'remote', ws);
      case 'list_messages':
        return remoteMessages((await dispatch(msg, 'remote', ws)) as MessagePage);
      case 'create_task': {
        // a title and nothing else: notes, a project or another tool's session stay on the PC
        if (msg.notes !== undefined || msg.origin !== undefined || msg.projectRoot !== undefined) throw new Error('forbidden');
        const task = (await dispatch({ type: 'create_task', reqId: msg.reqId, title: remoteLine(msg.title) }, 'remote', ws)) as { id: number };
        opts.manager.auditUserAction('remote_create_task', { taskId: task.id });
        return task;
      }
      case 'brain_say': {
        // whatever the client declared: the origin is 'remote', with no routines and no way around the router
        remoteSpeech(msg.text);
        opts.manager.auditUserAction('remote_say', { chars: msg.text.length });
        return dispatch({ type: 'brain_say', reqId: msg.reqId, text: msg.text, origin: 'remote' }, 'remote', ws);
      }
      case 'brain_stop':
        opts.manager.auditUserAction('remote_brain_stop', {});
        return dispatch(msg, 'remote', ws);
      case 'stop_session':
        await opts.manager.stop(msg.sessionId, 'stopped from the phone', 'user');
        opts.manager.auditUserAction('remote_stop_session', { sessionId: msg.sessionId });
        return null;
      case 'send_input': {
        const line = remoteLine(msg.text);
        if (!remoteMayType(opts.manager.get(msg.sessionId))) throw new Error(REMOTE_NOT_AGENT);
        // only on positive evidence that the agent sits at its prompt: a screen the daemon hears nothing about takes no text
        if (!opts.manager.atPrompt(msg.sessionId) || permissionCards?.list().some((c) => c.sessionId === msg.sessionId)) throw new Error(REMOTE_WAITING);
        opts.manager.auditUserAction('remote_send_input', { sessionId: msg.sessionId, chars: line.length });
        await opts.manager.send(msg.sessionId, line, 'user', { auditChars: true });
        return null;
      }
      case 'list_permission_cards':
        return cardsOrThrow().listForPhone(opts.remoteRisk?.get() === true);
      case 'answer_permission_card':
        if (msg.decision !== 'once' && msg.decision !== 'deny') throw new Error(REMOTE_PC_ONLY);
        cardsOrThrow().answerRemote(msg.requestId, msg.decision, opts.remoteRisk?.get() === true);
        return null;
      case 'brain_confirm': {
        requireBrain();
        const request = requests.list().find((r) => r.id === msg.requestId);
        if (request && msg.approve && !phoneRequest(request).phone.mayApprove) throw new Error(REMOTE_PC_ONLY);
        requests.answer(msg.requestId, msg.approve, 'remote');
        return null;
      }
      default:
        throw new Error('forbidden');
    }
  };

  const handle = async (ws: WebSocket, data: Buffer, isBinary: boolean) => {
    if (isBinary) return log('dropped binary message');
    let raw: unknown;
    try {
      raw = JSON.parse(data.toString('utf8'));
    } catch {
      return log('dropped invalid json');
    }
    const parsed = ClientMessage.safeParse(raw);
    if (!parsed.success) {
      log('dropped invalid message', { issues: parsed.error.issues.length });
      const reqId = extractReqId(raw);
      if (reqId) send(ws, { type: 'error_response', reqId, error: 'invalid message' });
      return;
    }
    const msg = parsed.data;
    // Deny by default: anything not explicitly listed for the capability needs control. A connection whose credential
    // died has no capability and gets nothing.
    const capability = capabilities.get(ws);
    const allowed = capability === 'control' || (capability === 'read' && READ_ALLOWED.has(msg.type)) || (capability === 'remote' && REMOTE_ALLOWED.has(msg.type));
    if (!allowed) {
      log('forbidden message for capability', { type: msg.type, capability });
      return send(ws, { type: 'error_response', reqId: msg.reqId, error: 'forbidden' });
    }
    try {
      send(ws, { type: 'response', reqId: msg.reqId, result: capability === 'remote' ? await remoteDispatch(msg, ws) : await dispatch(msg, capability, ws) });
    } catch (err) {
      send(ws, { type: 'error_response', reqId: msg.reqId, error: err instanceof Error ? err.message : String(err) });
    }
  };

  wss.on('connection', (ws) => {
    const capability = capabilities.get(ws);
    if (!capability) {
      // Unreachable: every upgrade records a capability. Fail closed anyway.
      ws.terminate();
      return;
    }
    clients.add(ws);
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    ws.on('close', () => {
      clients.delete(ws);
      endVoiceWindow(ws);
    });
    ws.on('error', (err) => log('client socket error', { error: err.message }));
    send(ws, { type: 'hello', nodeId: opts.nodeId, protocolVersion: PROTOCOL_VERSION, capability });
    // a saved brain config the daemon repaired at start: the first control client reads it as a one-line notice
    if (capability === 'control') {
      const repaired = backends?.takeRepairPush();
      if (repaired !== undefined) send(ws, { type: 'brain_status', status: 'idle', detail: repaired });
    }
    // token bucket: refilled by elapsed time, one token per message; empty -> the connection is closed (1008)
    const maxTokens = capability === 'remote' ? Math.min(burst, REMOTE_MESSAGE_BURST) : burst;
    const refill = capability === 'remote' ? Math.min(perSecond, REMOTE_MESSAGES_PER_SECOND) : perSecond;
    let tokens = maxTokens;
    let refilledAt = Date.now();
    let received = 0;
    ws.on('message', (data, isBinary) => {
      const now = Date.now();
      if (now > refilledAt) tokens = Math.min(maxTokens, tokens + ((now - refilledAt) / 1000) * refill);
      refilledAt = now;
      received++;
      if (tokens < 1) {
        if (ws.readyState === ws.OPEN) {
          log('closing a client over its message rate', { received });
          auditLimit('rate', received);
          ws.close(WS_CLOSE_RATE_LIMIT, 'rate_limit');
        }
        return;
      }
      tokens--;
      void handle(ws, data as Buffer, isBinary);
    });
  });

  // Proposals past their 7 days expire at start (spec 3M §8); `broadcast` exists from here on.
  memory?.expireDue();

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, LOOPBACK_HOST, () => resolve());
  });
  boundPort = (httpServer.address() as AddressInfo).port;

  // Only once listening: a failed start must not leave manager subscriptions or timers behind.
  const heartbeat = setInterval(() => {
    for (const c of clients) {
      if (alive.get(c) === false) {
        log('terminating unresponsive client');
        c.terminate();
        continue;
      }
      alive.set(c, false);
      c.ping();
    }
  }, opts.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();
  const memorySweep = memory
    ? setInterval(() => {
        try {
          memory.expireDue();
        } catch (err) {
          log('memory sweep failed', { error: err instanceof Error ? err.name : 'unknown' });
        }
      }, opts.memorySweepMs ?? MEMORY_SWEEP_MS)
    : undefined;
  memorySweep?.unref();

  const offEvent = opts.manager.onEvent((stored) => {
    broadcast({ type: 'event', stored });
  });
  const offUpdate = opts.manager.onSessionUpdate((session) => {
    broadcast({ type: 'session_update', session });
    // a session that stopped, failed or ended takes its open cards with it
    if (TERMINAL_STATUSES.includes(session.status)) {
      permissionCards?.cancelSession(session.id);
    }
  });
  opts.board?.subscribe(
    (board) => broadcast({ type: 'session_board_update', board }),
    () => [...clients].some((c) => capabilities.get(c) === 'control'),
  );
  // session ends leave a note on their task; other updates move its activity
  taskService?.start();
  reflection?.start();

  /** Resolves once everything already sent to each client is written to its socket (bounded). */
  const flushClients = () =>
    Promise.all(
      [...clients].map(
        (c) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, FLUSH_MS);
            timer.unref();
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            if (c.readyState !== c.OPEN) return done();
            // frames are written in order: once the ping is out, so is the brain_status before it
            c.ping(undefined, undefined, done);
          }),
      ),
    );
  let brainStopped: Promise<void> | undefined;
  const stopBrain = () =>
    (brainStopped ??= (async () => {
      if (!host) return;
      try {
        await host.shutdown();
      } catch (err) {
        log('brain shutdown failed', { error: err instanceof Error ? err.message : String(err) });
      }
      // close() terminates clients right after: let them receive `brain_status stopped` first
      await flushClients();
    })());

  return {
    port: boundPort,
    stopBrain,
    memory,
    tasks: taskService,
    reflection,
    skills: skillService,
    autonomy,
    permissionCards,
    async close() {
      // no `hermes` process outlives the daemon (and its audit rows are written while the database is open)
      await Promise.all([hermes?.cancelAll(), remote?.dispose()]);
      await stopBrain();
      clearInterval(heartbeat);
      clearInterval(memorySweep);
      requests.cancelAll();
      // cards cancelled on shutdown: their hooks answer "ask" (the terminal prompt), never an allow
      permissionCards?.cancelAll();
      taskService?.stop();
      reflection?.stop();
      opts.board?.stop();
      offEvent();
      offUpdate();
      // their counts are written now, while the database is open
      for (const c of voiceBudget.keys()) endVoiceWindow(c);
      for (const c of clients) c.terminate();
      wss.close();
      const closed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
      // In-flight requests (e.g. a hook body still arriving) must not hold shutdown past its deadline.
      httpServer.closeAllConnections();
      await closed;
    },
  };
}
