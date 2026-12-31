import { randomBytes } from 'node:crypto';
import { hasAgyProjectHooks } from '@jarbas/adapter-pty';
import fs from 'node:fs';
import path from 'node:path';
import { type AdapterFactory, AuditLog, AutonomyRepo, BoardRepo, ConversationRepo, EventLog, ExternalIndexRepo, MIGRATIONS, MemoryRepo, PermissionCountsRepo, ProjectsRepo, ReflectionRepo, RulesRepo, SessionManager, SessionRepo, SkillProposalRepo, SkillRepo, SkillSourceRepo, SoulRepo, Store, TaskRepo, VaultIndexRepo } from '@jarbas/core';
import type { OpencodeHost } from '@jarbas/adapter-pty';
import type { MissionReviewer } from '@jarbas/brain';
import { getPlatform } from '@jarbas/platform';
import { BrainModel, DEFAULT_BRAIN_MODEL, PROTOCOL_VERSION, PermissionStyle, type SessionKind, TERMINAL_STATUSES } from '@jarbas/protocol';
import { BoardService } from './board-service';
import { BrainBackends, BrainKeys, kvBrainConfig } from './brain-backend';
import { RouterService } from './router-service';
import { RouterStore } from './router-store';
import { FileConversationStore } from './brain-api-store';
import { type BrainSetup, kvBrainSession, removeBrainConfig } from './brain-host';
import { BrainCredential } from './mcp-route';
import { type AccountProbe, AccountsService } from './accounts';
import type { HermesBridge } from './hermes-bridge';
import type { HermesSessionStore } from './hermes-service';
import type { BridgeStore, RemoteBridgesOptions } from './remote-bridges';
import { ExternalMcp } from './mcp-external';
import type { BrainMediaOptions } from './brain-media';
import type { BrainPcOptions } from './brain-pc';
import { daemonLogBytes } from './exit-trail';
import { ExternalIndexer, kvScope } from './external-index';
import { ExternalSessions } from './external-sessions';
import type { LoginLauncher } from './login-launcher';
import { createHookEndpoint, HookRegistry, type HookEndpoint, type SettableHookEndpoint } from './hook-registry';
import type { AutonomyService } from './autonomy-service';
import { DayCounter } from './day-counter';
import { MissionService } from './mission-service';
import type { MemoryService } from './memory-service';
import type { TaskService } from './task-service';
import { VaultService } from './vault-service';
import type { ReflectionService } from './reflection-service';
import { acquireLock, removeRuntimeFile, writeRuntimeFile } from './runtime-file';
import { ControlTokens, type PairNotification, Pairing } from './pairing';
import { snapshotDb, sweepSnapshots } from './snapshot';
import { createWorktreeService } from './worktrees';
import { type BrainModelStore, LOOPBACK_HOST, type Logger, type PermissionStyleStore, startServer } from './server';
import { SkillStore } from './skill-store';

type Server = Awaited<ReturnType<typeof startServer>>;

export type { BrainSetup } from './brain-host';

export class DaemonAlreadyRunningError extends Error {
  constructor(readonly pid: number | null) {
    super(`jarbasd already running (${pid === null ? 'pid unknown' : `pid ${pid}`})`);
  }
}

export type AdapterFactories = Partial<Record<SessionKind, AdapterFactory>>;

/** Plan 3S-2: where the external sessions are scanned and which providers the adapters can resume (boot probes). */
export interface ExternalSetup {
  homeDir: string | undefined;
  resumable: { claude: boolean; codex: boolean };
}

/** Item 0: how the daemon learns the accounts and opens a login terminal (real, fake for tests, or inert). */
export interface AccountsSetup {
  probe: AccountProbe;
  launcher: LoginLauncher;
}

/** What a factory builder may use: the hook credentials and the (lazily known) hook base URL. */
export interface FactoryContext {
  hooks: HookRegistry;
  /** '' until the server listens; always set before sessions are rehydrated. */
  hookUrl: () => string;
  dataDir: string;
  /** 'plan' for a project in "Planejar" (spec 3M §5.1), else 'default'; known once the store is open (before any session starts). */
  claudePermissionMode?: (projectRoot: string) => 'default' | 'plan';
  /** "Aprovação por missão" is on for this session root: a codex, agy or OpenCode session then answers to the Jarbas. */
  missionApproval?: (projectRoot: string) => boolean;
  /** The session manager's hook entry points, for an agent the daemon watches itself (OpenCode); undefined until it exists. */
  sessionHooks?: () => OpencodeHost | undefined;
  /**
   * Front 4: the plugin roots a claude session loads (`--plugin-dir`): the skill base, verified against the database first; [] when
   * there is none, nothing installed yet, or the base has a problem (then the session opens without skills). Bound once the store is open.
   */
  skillPluginDirs?: () => string[];
  /** Front 4: the probe saw `--plugin-dir` on this claude (set by the entry point). Absent/false: running a skill is unavailable. */
  skillsSupported?: boolean;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Test doubles for the bridges that leave this computer; `{}` = the real ones. */
export type RemoteBridgesSetup = Pick<RemoteBridgesOptions, 'grok' | 'muse'>;

export interface DaemonOptions {
  dataDir: string;
  /** May be async (e.g. probing installed agents): it runs only once the data-dir lock is held. */
  factories: AdapterFactories | ((ctx: FactoryContext) => AdapterFactories | Promise<AdapterFactories>);
  /** The brain behind brain_say. Absent: the brain is reported unavailable. May be async, like `factories`. */
  brain?: BrainSetup | ((ctx: FactoryContext) => BrainSetup | Promise<BrainSetup>);
  /** Plan 3S-2: external sessions (absent: the messages answer EXTERNAL_UNAVAILABLE). May be async, like `factories`. */
  external?: ExternalSetup | ((ctx: FactoryContext) => ExternalSetup | Promise<ExternalSetup>);
  /** Item 0: account detection and the login terminal (absent: get_accounts/open_account_login answer "contas indisponíveis"). May be async. */
  accounts?: AccountsSetup | ((ctx: FactoryContext) => AccountsSetup | Promise<AccountsSetup>);
  /** Hermes Agent bridge for the brain's hermes tools (absent: they answer "indisponível"). */
  hermes?: HermesBridge | ((ctx: FactoryContext) => HermesBridge | undefined);
  /** Tests only: a fake network (`fetch`) and a Hermes home for the skill sources; the real daemon uses the global fetch and `HERMES_HOME`. */
  skillsTesting?: { fetch?: import('./skill-sources').FetchLike; hermesHome?: () => string; /** `false`: a reflection's skill stays a pending draft (the tests of the preview and click flow); the real daemon always installs the Jarbas's own skills by itself */ autoInstall?: boolean };
  /** Lote G (the real app only; tests leave it off): install the skills bundled with the app and register these folders as projects (created when missing), so research and monitors need no "register project" step. */
  bundled?: { skills: boolean; projects: readonly { name: string; root: string }[] };
  /** Grok Bot and Muse bridges (absent: "indisponível"). A function may decide per data dir, like `hermes`. */
  remoteBridges?: RemoteBridgesSetup | ((ctx: FactoryContext) => RemoteBridgesSetup | undefined);
  /** The brain's `midia` tool (absent: it answers "indisponível"). A function may decide per data dir, like `hermes`. */
  media?: BrainMediaOptions | ((ctx: FactoryContext) => BrainMediaOptions | undefined);
  /** The brain's PC tools (absent: they answer "indisponível"). Same per-data-dir rule as `media`. */
  pc?: BrainPcOptions | ((ctx: FactoryContext) => BrainPcOptions | undefined);
  /** Test hooks of the API brain: a fake `fetch` for the provider and the probe, and a short wait for a key not pushed yet. */
  brainApi?: { fetch?: typeof fetch; keyWaitMs?: number };
  /** Test hook of the Jev router: a fake `fetch` for the decisions and the quick model. */
  router?: { fetch?: typeof fetch };
  nodeId?: string;
  stallMs?: number;
  stallCheckMs?: number;
  log?: Logger;
  /** A control client sent `shutdown`; the owner decides how to stop (the CLI exits the process). */
  onShutdownRequested?: () => void;
  /** Hook credentials; pass the instance the claude preset issues tokens from. Default: a fresh registry. */
  hooks?: HookRegistry;
  /** Filled with the hook base URL once the server listens. Default: a fresh endpoint. */
  hookEndpoint?: SettableHookEndpoint;
  /** Shows the pairing code (default: the platform's OS notification). Tests inject a fake. */
  notify?: (n: PairNotification) => Promise<void>;
  /** Withdraws the pairing notification (default: the platform's, only when `notify` is the default too). */
  withdrawNotification?: (id: { tag: string; group: string }) => Promise<void>;
  /** Closing-turn deadline (default 90 s; tests use less). */
  closingTurnTimeoutMs?: number;
}

export interface RunningDaemon {
  port: number;
  /** Full access; only ever handed to the process owner (stdout `ready` line), never persisted. */
  controlToken: string;
  /** Observation only; also written to run/daemon.json. */
  readToken: string;
  nodeId: string;
  manager: SessionManager;
  audit: AuditLog;
  /** Per-session hook credentials (revoked when a session becomes terminal). */
  hooks: HookRegistry;
  hookEndpoint: HookEndpoint;
  /** The brain's `POST /mcp` credential; issued by each brain start, revoked when the brain goes away. */
  brainCredential: BrainCredential;
  /** Memory on the daemon side (tests create proposals through `port()`). */
  memoryService: MemoryService | undefined;
  /** Tasks on the daemon side (tests). */
  taskService: TaskService | undefined;
  /** Autonomy levels on the daemon side (tests). */
  autonomy: AutonomyService | undefined;
  /** The user's Obsidian vault on the daemon side (Front 3; tests). */
  vaultService: VaultService;
  /** The reflection after finished work (Front 3; tests). */
  reflection: ReflectionService | undefined;
  shutdown(): Promise<void>;
  /**
   * Synchronous last resort for the paths where `shutdown()` cannot finish (its deadline, a failure, process exit):
   * drops `run/daemon.json` and releases the instance lock. Idempotent; a no-op once `shutdown()` has done it.
   */
  cleanupSync(): void;
}

const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

/** Best effort: drops a finished claude session's generated settings (`<dataDir>/sessions/<id>/`), never anything outside it. */
function removeSessionDir(dataDir: string, id: string, log: Logger): void {
  if (!SAFE_SEGMENT.test(id)) return;
  const base = path.resolve(dataDir, 'sessions');
  const dir = path.resolve(base, id);
  if (path.dirname(dir) !== base) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    log('could not remove session directory', { sessionId: id, error: err instanceof Error ? err.message : String(err) });
  }
}

export async function startDaemon(opts: DaemonOptions): Promise<RunningDaemon> {
  const log: Logger = opts.log ?? (() => {});
  await getPlatform().secureDir(opts.dataDir);

  const lock = acquireLock(opts.dataDir);
  if ('heldBy' in lock) throw new DaemonAlreadyRunningError(lock.heldBy);
  // We hold the lock, so any existing runtime file is stale (its pid may even have been reused).
  removeRuntimeFile(opts.dataDir);
  // Likewise a brain MCP config left by a crashed daemon (its token died with that process); removed even when
  // this run has no brain.
  removeBrainConfig(opts.dataDir, log);
  // Plan 3S-1: a snapshot the desktop never deleted (it died in between) is removed; nothing else under backups/.
  sweepSnapshots(opts.dataDir, log);

  let store: Store | undefined;
  let server: Server | undefined;
  let manager: SessionManager | undefined;
  try {
    const hooks = opts.hooks ?? new HookRegistry();
    const hookEndpoint = opts.hookEndpoint ?? createHookEndpoint();
    /** Set once the store is open; sessions only start after that. */
    let permissionMode: (projectRoot: string) => 'default' | 'plan' = () => 'default';
    /** Bound once the skill service exists; before that no skills. */
    let skillPluginDirs: () => string[] = () => [];
    let missionApproval: (projectRoot: string) => boolean = () => false;
    const ctx: FactoryContext = {
      hooks,
      hookUrl: () => hookEndpoint.url(),
      dataDir: opts.dataDir,
      claudePermissionMode: (projectRoot) => permissionMode(projectRoot),
      skillPluginDirs: () => skillPluginDirs(),
      missionApproval: (projectRoot) => missionApproval(projectRoot),
      sessionHooks: () =>
        manager && {
          preToolUse: (id, payload, signal) => manager!.hookPreToolUse(id, payload, signal),
          postToolUse: (id, payload) => manager!.hookPostToolUse(id, payload),
          tripped: (id, tool) => manager!.hookTripwire(id, tool),
          postToolUseFailure: (id, payload) => manager!.hookPostToolUseFailure(id, payload),
          stop: (id, payload) => manager!.hookStop(id, payload),
        },
      log,
    };
    // Started now (after the lock: a second jarbasd never probes), awaited once the store is open.
    const { factories: factoriesOpt, brain: brainOpt } = opts;
    const factoriesP = (async () => (typeof factoriesOpt === 'function' ? factoriesOpt(ctx) : factoriesOpt))();
    const brainP = (async (): Promise<BrainSetup> =>
      (typeof brainOpt === 'function' ? brainOpt(ctx) : brainOpt) ?? { unavailable: 'não configurado' })();
    factoriesP.catch(() => {});
    brainP.catch(() => {});
    const externalOpt = opts.external;
    const externalP = (async (): Promise<ExternalSetup | undefined> => (typeof externalOpt === 'function' ? externalOpt(ctx) : externalOpt))();
    externalP.catch(() => {});
    store = Store.open(path.join(opts.dataDir, 'jarbas.db'), {
      onCorrupt: (movedTo, reason) => log('database corrupt; quarantined and recreated', { movedTo, reason }),
      onFtsRebuilt: (tables) => log('full-text index out of sync; rebuilt', { tables }),
    });
    const events = new EventLog(store);
    const audit = new AuditLog(store);
    const nodeId = opts.nodeId ?? 'local';
    const rules = new RulesRepo(store, (code) => log('stored rules ignored', { code }));
    const projects = new ProjectsRepo(store);
    for (const dp of opts.bundled?.projects ?? []) {
      try {
        fs.mkdirSync(dp.root, { recursive: true });
        if (!projects.has(dp.root)) projects.add(dp.root, dp.name, Date.now());
      } catch (err) {
        log('default project not registered', { name: dp.name, error: err instanceof Error ? err.name : 'unknown' });
      }
    }
    const conversations = new ConversationRepo(store);
    const memories = new MemoryRepo(store);
    const soul = new SoulRepo(store);
    const autonomy = new AutonomyRepo(store);
    /** The level of a session root (the one session rule), shared by the claude preset mode and the gate. */
    const levelFor = (root: string) => autonomy.forSessionRoot(root, projects.list());
    // Read at every claude start/resume. A lookup that throws must not break the spawn: 'default' (the gate, which
    // treats the same failure as "perguntar", still asks on everything).
    permissionMode = (projectRoot) => {
      try {
        return levelFor(projectRoot) === 'planejar' ? 'plan' : 'default';
      } catch (err) {
        log('autonomy lookup failed; claude starts in default permission mode', { error: err instanceof Error ? err.message : String(err) });
        return 'default';
      }
    };
    /** Bound once the claude probe answered; until then every request goes to a card. */
    let missionReviewer: MissionReviewer | undefined;
    const hermes = typeof opts.hermes === 'function' ? opts.hermes(ctx) : opts.hermes;
    const kv = store.db;
    const mission = new MissionService({
      store: {
        get: (key) => (kv.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)?.value,
        set: (key, value) => {
          if (value === undefined) kv.prepare('DELETE FROM kv WHERE key = ?').run(key);
          else kv.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
        },
      },
      projects,
      level: levelFor,
      reviewer: () => missionReviewer,
      ...(hermes
        ? {
            hermes: {
              installed: () => hermes.detect().then(() => true, () => false),
              judge: async (profile: string, text: string, o: { timeoutMs: number; signal: AbortSignal }) => (await hermes.ask(profile, text, { ...o, judge: true })).reply,
            },
          }
        : {}),
      workDir: () => {
        const dir = path.join(opts.dataDir, 'brain', 'mission');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
      },
      counter: new DayCounter(store, 'mission_calls'),
      audit: (actor, action, detail) => audit.record(actor, action, detail),
      changed: () => server?.autonomy?.push(),
      log,
    });
    missionApproval = (projectRoot) => mission.isOn(projectRoot);
    // A task without a project adopts the registered project of the first session linked to it.
    const tasks = new TaskRepo(store, {
      projectOf: (root) => {
        const p = projects.findByCanonical(root);
        return p ? { root: p.root, cwd: p.realRoot } : undefined;
      },
    });
    // Plan 2B kept the brain conversation id in kv: the open conversation adopts it once.
    const legacy = kvBrainSession(store);
    const legacySid = legacy.get();
    if (legacySid !== undefined) {
      conversations.adoptBrainSession(legacySid);
      legacy.clear();
    }
    const factories = await factoriesP;
    const brainSetup = await brainP;
    if ('createProvider' in brainSetup) missionReviewer = brainSetup.mission;
    // a failing setup only disables external sessions (EXTERNAL_UNAVAILABLE); it never stops the daemon
    const externalSetup = await externalP.catch((err: unknown) => {
      log('external sessions setup failed; disabled', { error: err instanceof Error ? err.message : String(err) });
      return undefined;
    });
    // Plan 3S-2: read-only; the data dir is never a session root; resumability is the probes' verdict
    // Item 0: the persistent index (consented scope, off by default) and the user's aliases live in the store
    const indexRepo = new ExternalIndexRepo(store);
    const external = externalSetup
      ? new ExternalSessions({
          homeDir: externalSetup.homeDir,
          ignoredRoots: [opts.dataDir],
          resumable: () => externalSetup.resumable,
          log,
          aliasOf: (provider, id) => (provider === 'claude-chat' ? undefined : indexRepo.aliasOf(provider, id)),
        })
      : undefined;
    const indexer =
      external && externalSetup
        ? new ExternalIndexer({ repo: indexRepo, scanner: external, scope: kvScope(store), homeDir: externalSetup.homeDir, log, audit: (action, detail) => audit.record('system', action, detail) })
        : undefined;
    if (external && indexer) external.setIndexSource(indexer);
    // Item 0: a failing setup only disables the accounts messages; it never stops the daemon
    const accountsSetup = await (async (): Promise<AccountsSetup | undefined> => (typeof opts.accounts === 'function' ? opts.accounts(ctx) : opts.accounts))().catch((err: unknown) => {
      log('accounts setup failed; disabled', { error: err instanceof Error ? err.message : String(err) });
      return undefined;
    });
    // Front 3: the user's Obsidian vault (settings, confined files, the derived search index); no folder chosen = every call is a no-op
    const skillProposals = new SkillProposalRepo(store);
    const skillDisk = new SkillStore({ dataDir: opts.dataDir });
    const vault = new VaultService({ store, index: new VaultIndexRepo(store), protectedPaths: [opts.dataDir], audit: (actor, action, detail) => audit.record(actor, action, detail), log });
    const remoteBridges = typeof opts.remoteBridges === 'function' ? opts.remoteBridges(ctx) : opts.remoteBridges;
    const media = typeof opts.media === 'function' ? opts.media(ctx) : opts.media;
    const pc = typeof opts.pc === 'function' ? opts.pc(ctx) : opts.pc;
    const accounts = accountsSetup
      ? { service: new AccountsService({ probe: accountsSetup.probe, log, audit: (action, detail) => audit.record('system', action, detail) }), launcher: accountsSetup.launcher }
      : undefined;
    const txStore = store;
    // The usage style of the permission cards ('balanced' until the user picks one); an unreadable value reads as the default
    const permissionStyle: PermissionStyleStore = {
      get: () => {
        const row = txStore.db.prepare('SELECT value FROM kv WHERE key = ?').get('permission_style') as { value: string } | undefined;
        const parsed = PermissionStyle.safeParse(row?.value);
        return parsed.success ? parsed.data : 'balanced';
      },
      set: (style) => {
        txStore.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('permission_style', style);
      },
    };
    // The voice releases destructive permission cards only after the user turns this on
    const voiceRisk = {
      get: () => (txStore.db.prepare('SELECT value FROM kv WHERE key = ?').get('voice_risk') as { value: string } | undefined)?.value === 'on',
      set: (on: boolean) => {
        if (on) txStore.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('voice_risk', 'on');
        else txStore.db.prepare('DELETE FROM kv WHERE key = ?').run('voice_risk');
      },
    };
    // "Aprovar destrutivo pelo celular": off until the user's click
    const remoteRisk = {
      get: () => (txStore.db.prepare('SELECT value FROM kv WHERE key = ?').get('remote_risk') as { value: string } | undefined)?.value === 'on',
      set: (on: boolean) => {
        if (on) txStore.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('remote_risk', 'on');
        else txStore.db.prepare('DELETE FROM kv WHERE key = ?').run('remote_risk');
      },
    };
    // The model the brain runs on ('sonnet' until the user picks one; an unreadable value reads as the default): lighter than the
    // CLI's own default, for the voice latency
    const brainModel: BrainModelStore = {
      get: () => {
        const row = txStore.db.prepare('SELECT value FROM kv WHERE key = ?').get('brain_model') as { value: string } | undefined;
        const parsed = BrainModel.safeParse(row?.value);
        return parsed.success ? parsed.data : DEFAULT_BRAIN_MODEL;
      },
      set: (model) => {
        txStore.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('brain_model', model);
      },
    };
    // the last Hermes session of each profile (an opaque id), so "a conversa anterior" survives a restart
    const hermesSessions: HermesSessionStore = {
      get: (profile) => (txStore.db.prepare('SELECT value FROM kv WHERE key = ?').get(`hermes_last_session:${profile}`) as { value: string } | undefined)?.value,
      set: (profile, id) => {
        if (id === undefined) txStore.db.prepare('DELETE FROM kv WHERE key = ?').run(`hermes_last_session:${profile}`);
        else txStore.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(`hermes_last_session:${profile}`, id);
      },
    };
    // Grok Bot and Muse: the address and switches (never the key, which lives in memory and, encrypted, on the desktop's side)
    const bridgeStore: BridgeStore = {
      get: (key) => (txStore.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)?.value,
      set: (key, value) => {
        if (value === undefined) txStore.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
        else txStore.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
      },
    };
    const brainKeys = new BrainKeys();
    // Which brain runs: the Claude CLI (brainSetup) or an API; the keys live only in this process (the desktop pushes them at every connect)
    const brainBackends = new BrainBackends({
      config: kvBrainConfig(txStore),
      keys: brainKeys,
      claude: brainSetup,
      store: new FileConversationStore(path.join(opts.dataDir, 'brain', 'api'), log),
      session: () => conversations.brainSession(),
      log,
      ...(opts.brainApi?.fetch ? { fetch: opts.brainApi.fetch } : {}),
      ...(opts.brainApi?.keyWaitMs !== undefined ? { keyWaitMs: opts.brainApi.keyWaitMs } : {}),
    });
    // A saved API brain with no model (the old screen could save that) goes back to Claude once, with an audit line and a notice.
    // This repairs an invalid saved config at start; it is never a fallback while the brain is in use.
    const repaired = brainBackends.repairOnStart();
    if (repaired) {
      audit.record('system', 'brain_config_repaired', { from: repaired.from, missing: repaired.missing });
      log('brain: saved config repaired', { from: repaired.from, missing: repaired.missing });
    }
    // Jev as the request router: its settings and day spend in router.json (only this process writes it), the key from `brainKeys`
    const routerStore = new RouterStore({ file: path.join(opts.dataDir, 'router.json'), log });
    const routerService = new RouterService({
      keys: brainKeys,
      store: routerStore,
      ...(opts.router?.fetch ? { fetch: opts.router.fetch } : {}),
      history: (n) => {
        const current = conversations.current();
        return current ? conversations.lastMessages(current.id, n).map((m) => ({ role: m.role, text: m.text })) : [];
      },
      audit: (actor, action, detail) => audit.record(actor, action, detail),
      log,
    });
    const mgr = new SessionManager({
      nodeId,
      sessions: new SessionRepo(store),
      events,
      audit,
      rules,
      transaction: (fn) => txStore.transaction(fn),
      factories,
      protectedPaths: [opts.dataDir],
      // Fase 4: "ramo isolado" — a git worktree under <dataDir>/worktrees, for registered git projects only
      worktrees: createWorktreeService({ dataDir: opts.dataDir, projects }),
      // spec 3M §5.1/§5.3: the gate of Claude sessions follows the level of the session's (registered) project, read
      // at each permission check; the manager treats a lookup that throws as "perguntar"
      autonomy: levelFor,
      // a Claude permission request the gate leaves open becomes a card; anything but a click (no card UI yet, nobody
      // connected, timeout, cancelled) is `unavailable`, which keeps Claude's own terminal prompt
      askUser: async (req, signal) => {
        const cards = server?.permissionCards;
        if (!cards) return 'unavailable';
        const outcome = await cards.ask(req, signal);
        return outcome === 'allow_once' || outcome === 'allow_learned' ? 'allow' : outcome === 'deny' ? 'deny' : 'unavailable';
      },
      missionReview: (req, signal) => mission.review(req, signal),
      missionOn: (projectRoot) => mission.isOn(projectRoot),
      openNotice: (info) =>
        info.preset === 'antigravity' && mission.isOn(info.projectRoot) && hasAgyProjectHooks(info.worktree?.path ?? info.projectRoot)
          ? 'Este projeto tem hooks próprios do agy, que podem aprovar ações sozinhos. A aprovação por missão fica desligada nesta sessão: o agy pergunta como sempre, e os hooks do projeto continuam valendo.'
          : undefined,
      onPermission: (sessionId, projectRoot, by) => mission.note(sessionId, projectRoot, by),
      onInternalError: (err) => log('internal error', { error: err instanceof Error ? (err.stack ?? err.message) : String(err) }),
      ...(opts.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
    });
    manager = mgr;
    // A session that ended (including during rehydrate) must never be able to use its hook token again.
    mgr.onSessionUpdate((s) => {
      if (!TERMINAL_STATUSES.includes(s.status)) return;
      hooks.revoke(s.id);
      mission.sessionEnded(s.id);
      if (s.preset === 'claude') removeSessionDir(opts.dataDir, s.id, log);
    });
    audit.record('system', 'daemon_start', { pid: process.pid });
    if ('createProvider' in brainSetup && brainSetup.testOnly) {
      audit.record('system', 'test_brain_enabled', { kind: brainSetup.testOnly });
      log('TEST ONLY: this daemon runs the scripted test brain', { kind: brainSetup.testOnly });
    }

    // Listen BEFORE rehydrating: resumed Claude sessions need the hook URL in their environment.
    // A client connecting in between only sees partial state (list_sessions reflects the database).
    const controlToken = randomBytes(32).toString('base64url');
    const readToken = randomBytes(32).toString('base64url');
    const startedAt = Date.now();
    const brainCredential = new BrainCredential();
    // Paired control credentials live only in this process (digests), like the initial control token.
    const controlTokens = new ControlTokens();
    const notify = opts.notify ?? ((n: PairNotification) => getPlatform().notify(n));
    const withdraw =
      opts.withdrawNotification ??
      (opts.notify ? undefined : (id: { tag: string; group: string }) => getPlatform().withdrawNotification(id));
    const pairing = new Pairing({
      notify,
      ...(withdraw ? { withdraw } : {}),
      tokens: controlTokens,
      audit: (actor, action, detail) => audit.record(actor, action, detail),
      log,
    });
    const board = new BoardService({
      store,
      repo: new BoardRepo(store),
      aliases: indexRepo,
      manager: mgr,
      ...(indexer ? { indexer } : {}),
      ...(externalSetup?.homeDir !== undefined ? { homeDir: externalSetup.homeDir } : {}),
      organizer: () => ('createProvider' in brainSetup ? brainSetup.organize : undefined),
      workDir: () => {
        const dir = path.join(opts.dataDir, 'brain', 'board');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
      },
      audit: (actor, action, detail) => audit.record(actor, action, detail),
      log,
    });
    const srv = await startServer({
      manager: mgr,
      events,
      controlToken,
      readToken,
      controlTokens,
      pairing,
      projects,
      hooks,
      rules,
      autonomy,
      mission,
      // the "autonomia total" alert goes the pairing alert's way (tests inject a fake)
      notify,
      dataDir: opts.dataDir,
      nodeId,
      // Plan 3S-1: snapshot_db copies the open store (VACUUM INTO) under <dataDir>/backups; health reports the schema
      snapshot: () => snapshotDb(txStore.db, opts.dataDir),
      schemaVersion: MIGRATIONS.length,
      logBytes: () => daemonLogBytes(opts.dataDir),
      ...(external ? { external } : {}),
      ...(accounts ? { accounts } : {}),
      ...(hermes ? { hermes, hermesSessions } : {}),
      ...(remoteBridges ? { remoteBridges: { ...remoteBridges, store: bridgeStore } } : {}),
      ...(media ? { media } : {}),
      ...(pc ? { pc } : {}),
      ...(indexer ? { indexer } : {}),
      board,
      vault,
      reflection: { repo: new ReflectionRepo(store), skills: skillProposals },
      // Front 4: the skill base under <dataDir>/skillbase (the records in jarbas.db, the files on disk, both verified against each other)
      skills: { store, repo: new SkillRepo(store), sources: new SkillSourceRepo(store), ...(opts.skillsTesting ?? {}), proposals: skillProposals, disk: skillDisk, audit, supported: () => ctx.skillsSupported === true, ...(opts.bundled?.skills === true ? { bundled: true } : {}) },
      // the user's MCP connections load only on a real brain whose claude has --permission-prompt-tool (the probe saw it)
      externalMcp: new ExternalMcp({
        dataDir: opts.dataDir,
        supported: 'createProvider' in brainSetup && brainSetup.promptTool === true && !brainSetup.testOnly,
        // an API brain does its own approval: it needs no --permission-prompt-tool
        apiActive: () => brainBackends.family() === 'api',
        audit: (actor, action, detail) => audit.record(actor, action, detail),
        log,
      }),
      startedAt,
      log,
      brain: { credential: brainCredential, audit, setup: brainSetup, session: kvBrainSession(store), model: brainModel, backends: brainBackends },
      permissions: { counts: new PermissionCountsRepo(store), style: permissionStyle, audit },
      voiceRisk,
      remoteRisk,
      router: { service: routerService, store: routerStore, keySet: () => brainKeys.has('openrouter') },
      grounding: { keys: brainKeys, store, ...(opts.router?.fetch ? { fetch: opts.router.fetch } : {}) },
      memory: {
        conversations,
        memories,
        soul,
        tasks,
        audit,
        ...(opts.closingTurnTimeoutMs !== undefined ? { closingTimeoutMs: opts.closingTurnTimeoutMs } : {}),
      },
      ...(opts.onShutdownRequested ? { onShutdownRequested: opts.onShutdownRequested } : {}),
    });
    server = srv;
    // Front 4: before each claude session the skill base is checked against the database (an altered folder is quarantined first);
    // a base with a problem, or none yet, means the session simply opens without skills
    skillPluginDirs = () => {
      if (!fs.existsSync(skillDisk.baseDir)) return [];
      try {
        srv.skills?.verifyAll();
        // a failed check (or a failed park of a skill turned off) withholds the whole plugin: fail closed
        if (srv.skills?.baseProblem()) return [];
        skillDisk.assertPluginShape();
        return [skillDisk.baseDir];
      } catch (err) {
        log('skill base not used by this session', { error: err instanceof Error ? err.message : String(err) });
        return [];
      }
    };
    hookEndpoint.set(`http://${LOOPBACK_HOST}:${srv.port}`);
    await mgr.rehydrate();
    // Item 0: scan now (when the user consented) and every few minutes, with a time budget per round
    indexer?.start();
    // Front 3: scan the vault and refresh its map in the background (a no-op without a chosen folder); never delays `listening`
    void vault.start();
    // Only the read token goes to disk.
    writeRuntimeFile(opts.dataDir, { pid: process.pid, port: srv.port, readToken, nodeId, startedAt, protocolVersion: PROTOCOL_VERSION });

    const stallTimer = setInterval(() => mgr.checkStalled(), opts.stallCheckMs ?? 30_000);
    stallTimer.unref();

    const openStore = store;
    let stopping: Promise<void> | undefined;
    // Runtime file + lock go together and only once: after that another daemon may own both.
    let dropped = false;
    const dropRuntime = () => {
      if (dropped) return;
      dropped = true;
      try {
        removeRuntimeFile(opts.dataDir);
      } finally {
        lock.release();
      }
    };
    const shutdown = () =>
      (stopping ??= (async () => {
        clearInterval(stallTimer);
        vault.stop();
        try {
          await indexer?.stop();
          // The brain first (clients still connected see brain_status stopped), then the server, then sessions.
          await srv.stopBrain();
          brainCredential.revoke();
          await srv.close();
          await mgr.shutdown();
          audit.flush();
          audit.record('system', 'daemon_stop', { pid: process.pid });
        } finally {
          try {
            openStore.close();
          } finally {
            dropRuntime();
          }
        }
      })());
    const cleanupSync = () => {
      clearInterval(stallTimer);
      vault.stop();
      indexer?.stopSync();
      dropRuntime();
    };

    return { port: srv.port, controlToken, readToken, nodeId, manager: mgr, audit, hooks, hookEndpoint, brainCredential, memoryService: srv.memory, taskService: srv.tasks, reflection: srv.reflection, autonomy: srv.autonomy, vaultService: vault, shutdown, cleanupSync };
  } catch (err) {
    // best-effort cleanup of whatever was started before the failure
    await server?.close().catch(() => {});
    await manager?.shutdown().catch(() => {});
    try {
      store?.close();
    } catch {
      // ignore
    }
    removeRuntimeFile(opts.dataDir);
    lock.release();
    throw err;
  }
}
