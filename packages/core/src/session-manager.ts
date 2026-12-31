import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AutonomyLevel,
  type ExternalOrigin,
  type HookDecision,
  HookBatchPayload,
  HookPromptPayload,
  HookStopPayload,
  HookToolPayload,
  type PermissionDecision,
  type PermissionRequest,
  SESSION_NAME_MAX,
  SessionEvent,
  type SessionInfo,
  type SessionKind,
  type SessionRole,
  type SessionSpec,
  type SessionStatus,
  type SessionWorktree,
  RESTART_LOST_MESSAGE,
  type StoredEvent,
  TERMINAL_STATUSES,
} from '@jarbas/protocol';
import type { AdapterFactory, SessionAdapter } from './adapter';
import { inspectCommand } from './destructive';
import { askCode, changesDirectory, evaluatePermission, missionEligible, missionSearch, type GateResult } from './permission-gate';
import { containsAny, isInside, isUnderAny, realResolve, withAllowed } from './paths';
import { redact } from './redact';
import type { AuditActor, AuditLog } from './store/audit-log';
import type { EventLog } from './store/event-log';
import type { RulesRepo } from './store/rules-repo';
import type { SessionRepo } from './store/session-repo';
import { stripControl } from './text';

export interface SessionManagerDeps {
  nodeId: string;
  sessions: SessionRepo;
  events: EventLog;
  audit: AuditLog;
  rules: RulesRepo;
  factories: Partial<Record<SessionKind, AdapterFactory>>;
  stallMs?: number;
  /**
   * Silence (no adapter output, hook or input) after which a session still marked busy is taken as idle. Claude may
   * not fire `Stop` after the user presses Esc, which would leave `busy` set forever. Default 90 s.
   */
  busyQuietMs?: number;
  now?: () => number;
  newId?: () => string;
  /** Last-resort hook for errors that could not be attributed to a session (never throws into callers). */
  onInternalError?: (err: unknown) => void;
  /**
   * Paths sessions must never touch (e.g. the Jarbas data dir): a projectRoot equal to, containing or
   * inside one is refused, and the permission gate always asks for paths under them.
   */
  protectedPaths?: string[];
  /** Ramo isolado: creates and removes the git worktrees of sessions spawned with `isolate` (absent: `isolate` is refused). */
  worktrees?: WorktreeProvider;
  /**
   * The autonomy level of a session's project (spec 3M §5.1), looked up per permission request. Absent, or throwing:
   * "perguntar" (fail safe).
   */
  autonomy?: (projectRoot: string) => AutonomyLevel;
  /** Runs fn atomically (status event + row update); listeners are only notified after it commits. */
  transaction?: <T>(fn: () => T) => T;
  /** A line for the session's log as it opens (why something Jarbas usually does is off in it). */
  openNotice?(info: SessionInfo): string | undefined;
  /** How long a message waits for a starting agy session to be ready. Default 20 s. */
  agyReadyWaitMs?: number;
  /**
   * Asks the user about a Claude permission request that the gate left open (a permission card). `allow`/`deny` are the
   * user's click; `unavailable` (timeout, nobody to answer, cancelled) keeps Claude's own terminal prompt. Absent: always
   * `unavailable`. The signal aborts when the hook connection goes away.
   */
  askUser?: (req: UserAsk, signal: AbortSignal) => Promise<'allow' | 'deny' | 'unavailable'>;
  /**
   * "Aprovação por missão": asked only about a command `missionEligible` accepts, before the card. 'allow' lets it run; 'ask' (off,
   * no mission, doubt, failure, throwing) goes on to the card. Absent: always 'ask'.
   */
  missionReview?: (req: MissionReviewRequest, signal: AbortSignal) => Promise<'allow' | 'ask'>;
  /** Whether the switch is on for that project; when false nothing about the mission is worked out. Absent: `missionReview` decides alone. */
  missionOn?: (projectRoot: string) => boolean;
  /** Told how each permission request was settled: by a rule, by the mission, or put to the user. */
  onPermission?: (sessionId: string, projectRoot: string, by: 'rule' | 'mission' | 'card') => void;
}

/** A command to compare with what the session was asked to do. `mission` is what was sent to it; the rest comes from the session (untrusted). */
export interface MissionReviewRequest {
  sessionId: string;
  projectRoot: string;
  mission: readonly string[];
  command: string;
  /** A search inside the project already checked against the disk: it needs the switch on, not a judgement. */
  search?: true;
  description?: string;
}

/** Creates and removes the git worktree of an isolated session. Refusals are WorktreeRefusedError (PT-BR text, safe to show). */
export interface WorktreeProvider {
  create(req: { projectRoot: string; sessionId: string; title: string }): Promise<SessionWorktree>;
  /** Never forces: refuses (WorktreeRefusedError) while the worktree has uncommitted changes or commits not merged into the base. */
  remove(req: { projectRoot: string; worktree: SessionWorktree; allowIgnored?: boolean }): Promise<void>;
  /**
   * Whether a stored worktree is still a live one of THIS project (a worktree git lists, on its own branch, under the Jarbas
   * base). `gone`: the folder or git's record is missing; `invalid`: anything that does not check out. Absent: never reused.
   */
  verify?(req: { projectRoot: string; worktree: SessionWorktree }): Promise<'ok' | 'gone' | 'invalid'>;
}

/** Where a reopened session came back: its own isolated branch (`reused`), the project folder because the worktree is `gone` or `invalid`, or `none` (it never had one). */
export type ReopenWorktree = 'reused' | 'gone' | 'invalid' | 'none';

/** A WorktreeProvider refusal: what is wrong and what to do, in PT-BR. */
export class WorktreeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeRefusedError';
  }
}

/** A permission request put to the user. `title` is the session's, untrusted. */
export interface UserAsk {
  sessionId: string;
  projectRoot: string;
  title: string;
  tool: string;
  input: Record<string, unknown>;
  /** The session's agent, when it is not Claude Code. */
  agent?: 'codex' | 'antigravity' | 'opencode';
}

interface TerminalAsk {
  tool: string;
  /** False when no PostToolUse/PostToolUseFailure can ever name it (missing, oversized or reused tool_use_id). */
  matchable: boolean;
  /** Codex and agy: the ask went on to the agent's own prompt, whose answer may never be reported. */
  inTerminal?: true;
}

/** Bounded so a long session cannot grow it without limit; old ids are forgotten first. */
const MAX_SEEN_TOOL_USE_IDS = 10_000;
const MAX_INFERRED_CLOSED = 1_000;
const NO_CONFIRMATION = 'sem confirmação de execução';
/** Typed input is refused while an approval prompt may be on screen: only the user approves, inside attach. */
export const OPEN_ASK_MESSAGE = 'há uma pergunta de permissão aberta; responda no attach';
/** Marks text typed by the brain in the session log, so it is never mistaken for the user's. */
export const BRAIN_INPUT_PREFIX = '[jarbas] ';
/** Extra output gathered beyond maxChars so a secret straddling the cut is redacted whole before slicing. */
const READ_MARGIN_CHARS = 8192;
const READ_DEFAULT_CHARS = 8000;
const READ_MAX_CHARS = 64_000;
/** Hard cap on raw output read back for one readSession, however much redaction shrinks it. */
const READ_MAX_RAW_CHARS = 1024 * 1024;
/** First END of a private key block: in redacted text every complete BEGIN…END is gone, so this one is orphaned. */
const ORPHAN_KEY_END = /-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
/** A line that is one long base64/base64url run (key material, tokens): hidden from the brain. */
const BASE64_LINE = /^[A-Za-z0-9+/_-]{64,}={0,2}$/gm;

/** What the brain may read of a session: metadata and recent agent output, ANSI-free and redacted. */
export interface SessionReadout {
  status: SessionStatus;
  title: string;
  preset: string;
  projectRoot: string;
  output: string;
}

interface Live {
  adapter: SessionAdapter;
  unsubscribe: () => void;
  lastActivity: number;
  pending: Set<string>;
  /** Hook-path asks (Claude PreToolUse): the user answers in the agent's own terminal; PostToolUse means approved. */
  terminalAsks: Map<string, TerminalAsk>;
  /** tool_use ids already used as request ids in this attachment (a reused id gets a fresh request id). */
  seenToolUseIds: Set<string>;
  /** Matchable asks closed by inference (bounded): a later PostToolUse for one gets a corrective audit row. */
  inferredClosed: Set<string>;
  /** First agent session id reported by a hook for this attachment; later different ids are ignored. */
  externalSessionId: string | undefined;
  lastResumeState: string | undefined;
  /** Set while a user-requested stop() is in flight: adapter terminal events must not decide the outcome. */
  stopping: boolean;
  /**
   * A turn may be in flight (Claude): true from attach (spawn/resume) until a Stop hook, and again after any
   * input (send, raw keys carrying Enter, a UserPromptSubmit hook) or tool activity, until the next Stop.
   */
  busy: boolean;
  /** Attached and nothing typed, sent or hooked since: a short silence already means the agent sits at its prompt. */
  idleStart: boolean;
  /** When the user pressed Esc (a lone `\x1b` key) in this attachment, until the next input or hook: the turn was probably cut short, no `Stop` will come. */
  interruptedAt: number | undefined;
  /** A turn of this attachment ended (a Stop hook) and nothing was typed, sent or hooked since: see atPrompt(). */
  atPrompt: boolean;
  /** A Claude Bash line seen in this attachment may have changed the shell's folder (the gate asks for folder-relative lines, whatever `cwd` says). */
  cwdChanged: boolean;
  /** Bash lines that may change folder and may still be running (request ids). Empty: the folder Claude reports is the shell's. */
  movers: Set<string>;
  /** The last texts sent to this session as whole messages (never raw keys): its mission. */
  mission: string[];
  /** Codex and agy: the end of what they printed, to notice their start-up screens. */
  tail: string;
  /** agy only, until its first ready screen: what is waiting to type into it. */
  agyStarting?: Set<() => void>;
}

/** Texts kept as a session's mission. */
const MISSION_KEPT = 5;
/** Codex asks at start-up whether the Jarbas hook may run: only the user answers that screen, so nothing is typed over it. */
const CODEX_HOOK_REVIEW = /Hooks\s*need\s*review/;
const CODEX_REVIEW_ASK = 'codex-hook-review';
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** agy (1.6.6) asks on every folder it has not seen whether to trust it, with "yes" selected: only the user answers that. */
const AGY_TRUST = /Doyoutrustthecontents|Yes,Itrustthisfolder/;
/** The hint under agy's idle prompt: until it is on screen nothing is typed (a status line without it keeps typing off). */
const AGY_READY = '?forshortcuts';
const AGY_TRUST_ASK = 'agy-trust';
/** What a terminal writes by itself (focus in and out, cursor position, device attributes): nobody typed it. */
// eslint-disable-next-line no-control-regex
const TERMINAL_REPORTS = /^(?:\x1b\[[IO]|\x1b\[\d+;\d+R|\x1b\[[?>][\d;]*c)+$/;
// eslint-disable-next-line no-control-regex
const AGY_ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g;
/** Enter, Esc or Ctrl+C answer the trust menu; arrows only move in it. */
// eslint-disable-next-line no-control-regex
const AGY_TRUST_KEY = /[\r\n\x03]|^\x1b$|\x1b\[13(;\d+)?u/;
const AGY_READY_WAIT_MS = 20_000;
const AGY_NOT_READY_MESSAGE = 'o agy ainda não mostrou a tela pronta, então nada foi digitado. Olhe o terminal da sessão e mande de novo';

const DEFAULT_BUSY_QUIET_MS = 90_000;
/** After an attach with nothing sent (a resume or restore without a request), the agent is at its prompt once its startup output stops. */
const STARTUP_QUIET_MS = 8_000;
/** After the user's Esc, the session is taken as idle once its output stops for this long (Claude sends no `Stop` for an interrupted turn). */
const INTERRUPT_QUIET_MS = 5_000;
const isTerminal = (s: SessionStatus) => TERMINAL_STATUSES.includes(s);
/** The classifier verdict for the audit (spec 3M §5.1), only when the gate ran it. */
const classifierOf = (result: GateResult) => (result.classifier ? { classifier: result.classifier } : {});
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Throws unless `projectRoot` is an absolute, existing, non-root directory clear of every protected path. */
export function validateProjectRoot(projectRoot: string, protectedPaths: readonly string[]): void {
  if (!path.isAbsolute(projectRoot)) throw new Error(`projectRoot must be an absolute path: ${projectRoot}`);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(projectRoot);
  } catch {
    throw new Error(`projectRoot must be an existing directory: ${projectRoot}`);
  }
  if (!stat.isDirectory()) throw new Error(`projectRoot must be an existing directory: ${projectRoot}`);
  for (const p of [path.resolve(projectRoot), realResolve(projectRoot)]) {
    if (path.parse(p).root === p) throw new Error(`projectRoot must not be a filesystem root: ${projectRoot}`);
  }
  if (containsAny(projectRoot, protectedPaths) || isUnderAny(projectRoot, protectedPaths)) {
    throw new Error(`projectRoot must not contain or be inside the Jarbas data directory: ${projectRoot}`);
  }
}

/** Thrown by SessionManager.spawn before any row exists: the preset's program is missing on this machine (the message says so, in PT-BR). */
export class SpawnRefusedError extends Error {
  constructor(message: string, readonly code: 'program_missing' | 'worktree_refused' = 'program_missing') {
    super(message);
    this.name = 'SpawnRefusedError';
  }
}

/** Thrown by SessionManager.import before any row exists: the preset has no native continuation (`resume`). */
export class ImportRefusedError extends Error {
  readonly code = 'provider_unavailable' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ImportRefusedError';
  }
}
/** The persisted resume state must be usable as a CLI argument by the presets (never a flag, never empty). */
const SAFE_RESUME_STATE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export class SessionManager {
  private readonly live = new Map<string, Live>();
  private readonly removingWorktrees = new Set<string>();
  private readonly reopening = new Set<string>();
  private closed = false;
  private readonly eventListeners = new Set<(stored: StoredEvent) => void>();
  private readonly updateListeners = new Set<(info: SessionInfo) => void>();
  private readonly renameListeners: ((sessionId: string) => void)[] = [];

  constructor(private readonly deps: SessionManagerDeps) {}

  onEvent(listener: (stored: StoredEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onSessionUpdate(listener: (info: SessionInfo) => void): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  list(): SessionInfo[] {
    return this.deps.sessions.list();
  }

  get(id: string): SessionInfo | undefined {
    return this.deps.sessions.get(id);
  }

  /**
   * `auditInitialPromptChars`: the initial prompt is a hand-off summary (decided 2026-11-02): the audit records only its
   * size (`chars`), never the text, whichever way the prompt reaches the agent.
   */
  async spawn(
    spec: SessionSpec,
    opts: { role?: SessionRole; actor: AuditActor; externalOrigin?: ExternalOrigin; auditInitialPromptChars?: boolean; reuseWorktree?: SessionWorktree },
  ): Promise<SessionInfo> {
    if (this.closed) throw new Error('session manager is shut down');
    const factory = this.deps.factories[spec.kind];
    if (!factory) throw new Error(`no adapter available for kind "${spec.kind}"`);
    validateProjectRoot(spec.projectRoot, this.protectedPaths());
    // The preset's program is not installed: refuse here (the brain and the user read why), never open a session that only fails
    const unavailable = await factory.preflight?.(spec);
    if (unavailable !== undefined) {
      this.deps.audit.record(opts.actor, 'spawn_refused', { kind: spec.kind, preset: spec.preset, reason: 'program_missing' });
      throw new SpawnRefusedError(unavailable);
    }
    const brain = opts.actor === 'brain';
    if (brain && spec.initialPrompt !== undefined) {
      spec = { ...spec, initialPrompt: this.brainText(spec.initialPrompt, { initialPrompt: true }) };
    }
    const id = (this.deps.newId ?? randomUUID)();
    const { isolate, ...plain } = spec;
    const worktree = opts.reuseWorktree ?? (isolate === true ? await this.createWorktree(spec, id, opts.actor) : undefined);
    const ts = this.now();
    const info: SessionInfo = {
      ...plain,
      id,
      ...(worktree !== undefined ? { worktree } : {}),
      nodeId: this.deps.nodeId,
      // Sessions the brain creates are always workers: only the daemon itself creates the brain.
      role: brain ? 'worker' : (opts.role ?? 'worker'),
      status: 'starting',
      createdAt: ts,
      updatedAt: ts,
      // Plan 3S-2: a hand-off's origin (daemon-resolved, user only); never from the spec itself
      ...(opts.externalOrigin !== undefined && !brain ? { externalOrigin: opts.externalOrigin } : {}),
    };
    this.deps.sessions.insert(info);
    this.deps.audit.record(opts.actor, 'spawn_session', {
      sessionId: info.id, kind: info.kind, preset: info.preset, projectRoot: info.projectRoot, role: info.role,
      ...(worktree !== undefined ? { worktree: worktree.branch } : {}),
    });
    this.emitUpdate(info);
    try {
      const adapter = factory.create(info);
      this.attach(info.id, adapter, info.initialPrompt !== undefined);
      await adapter.start();
      this.saveResumeState(info.id);
      if (this.get(info.id)?.status === 'starting') this.setStatus(info.id, 'running');
      if (info.initialPrompt !== undefined && !this.closed && !this.isTerminalNow(info.id)) {
        const live = this.live.get(info.id);
        if (adapter.deliversInitialPrompt) {
          // Already passed at launch (never typed): keep the same audit trail as send().
          this.deps.audit.record(
            opts.actor,
            'send_input',
            opts.auditInitialPromptChars
              ? { sessionId: info.id, chars: info.initialPrompt.length, via: 'launch' }
              : { sessionId: info.id, text: info.initialPrompt, via: 'launch' },
          );
          this.record(info.id, { type: 'output', stream: 'user', text: brain ? BRAIN_INPUT_PREFIX + info.initialPrompt : info.initialPrompt });
        } else if (live && this.askOpen(info.id, live)) {
          this.deps.audit.record('system', 'send_refused', { sessionId: info.id, reason: 'open_ask', initialPrompt: true });
          this.record(info.id, { type: 'output', stream: 'system', text: `prompt inicial não enviado: ${OPEN_ASK_MESSAGE}` });
        } else {
          await this.send(info.id, info.initialPrompt, opts.actor, { auditChars: opts.auditInitialPromptChars === true });
        }
      }
    } catch (err) {
      // Shutdown stopped the adapter mid-start: keep the persisted status so the next start can resume it.
      if (this.closed) return this.mustGet(info.id);
      // A user stop() in flight decides the outcome ('stopped'); don't race it with an error.
      if (!this.live.get(info.id)?.stopping) this.fail(info.id, err);
    }
    return this.mustGet(info.id);
  }

  /**
   * "Reabrir" of a terminal lost on restart: opens the same preset again, in the session's own worktree when the provider
   * vouches for it (the stored row is the only input), else in the project folder. The worktree then belongs to the new
   * session (the old row lets go of it), and the old one is marked reopened so it cannot be reopened twice.
   */
  async reopen(sessionId: string, actor: AuditActor): Promise<{ session: SessionInfo; worktree: ReopenWorktree }> {
    const old = this.mustGet(sessionId);
    if (!this.lostOnRestart(sessionId) || this.reopening.has(sessionId)) throw new Error('esta sessão não precisa ser reaberta');
    this.reopening.add(sessionId);
    try {
      const stored = old.worktree;
      let verdict: ReopenWorktree = 'none';
      if (stored !== undefined) {
        try {
          const v = await this.deps.worktrees?.verify?.({ projectRoot: old.projectRoot, worktree: stored });
          verdict = v === 'ok' ? 'reused' : v === 'gone' ? 'gone' : 'invalid';
        } catch {
          verdict = 'invalid';
        }
      }
      const session = await this.spawn(
        { kind: old.kind, preset: old.preset, projectRoot: old.projectRoot, title: old.title },
        { actor, ...(verdict === 'reused' && stored !== undefined ? { reuseWorktree: stored } : {}) },
      );
      if (verdict === 'reused') this.emitUpdate(this.deps.sessions.clearWorktree(sessionId, this.now()));
      this.record(sessionId, { type: 'error', message: 'terminal reaberto como outra sessão', code: 'reopened' });
      this.deps.audit.record(actor, 'reopen_session', { sessionId, newSessionId: session.id, worktree: verdict });
      return { session, worktree: verdict };
    } finally {
      this.reopening.delete(sessionId);
    }
  }

  private async createWorktree(spec: SessionSpec, id: string, actor: AuditActor): Promise<SessionWorktree> {
    const provider = this.deps.worktrees;
    try {
      if (!provider) throw new WorktreeRefusedError('o ramo isolado não está disponível neste Jarbas');
      return await provider.create({ projectRoot: spec.projectRoot, sessionId: id, title: spec.title });
    } catch (err) {
      if (!(err instanceof WorktreeRefusedError)) throw err;
      this.deps.audit.record(actor, 'spawn_refused', { kind: spec.kind, preset: spec.preset, reason: 'worktree_refused' });
      throw new SpawnRefusedError(err.message, 'worktree_refused');
    }
  }

  /**
   * Removes the isolated branch (worktree + branch) of a stopped session. Never automatic and never forced: the provider
   * refuses, saying what is pending, while the worktree has uncommitted changes or commits not merged into the base.
   */
  async removeWorktree(sessionId: string, actor: AuditActor, opts: { allowIgnored?: boolean } = {}): Promise<SessionInfo> {
    const info = this.mustGet(sessionId);
    const worktree = info.worktree;
    if (!worktree) throw new Error('a sessão não tem ramo isolado');
    if (!isTerminal(info.status)) throw new Error('pare a sessão antes de remover o ramo isolado');
    if (!this.deps.worktrees) throw new WorktreeRefusedError('o ramo isolado não está disponível neste Jarbas');
    if (this.removingWorktrees.has(sessionId)) throw new Error('a remoção do ramo isolado já está em andamento');
    this.removingWorktrees.add(sessionId);
    try {
      await this.deps.worktrees.remove({ projectRoot: info.projectRoot, worktree, ...(opts.allowIgnored === true ? { allowIgnored: true } : {}) });
    } catch (err) {
      if (err instanceof WorktreeRefusedError) this.deps.audit.record(actor, 'remove_worktree_refused', { sessionId });
      throw err;
    } finally {
      this.removingWorktrees.delete(sessionId);
    }
    const updated = this.deps.sessions.clearWorktree(sessionId, this.now());
    this.deps.audit.record(actor, 'remove_worktree', { sessionId, branch: worktree.branch, ...(opts.allowIgnored === true ? { ignored: true } : {}) });
    this.emitUpdate(updated);
    return updated;
  }

  /**
   * What the permission gate sees as the session's folder: the isolated worktree when it has one (the rules and the level
   * stay the project's). Only a folder strictly inside `<protected>/worktrees` counts (a tampered row falls back to the
   * project scope); the rest of the data dir stays protected, with no enumeration.
   */
  private gateScope(info: SessionInfo): { projectRoot: string; protectedPaths: readonly string[] } {
    const wt = info.worktree?.path;
    if (wt) {
      const base = this.protectedPaths().map((p) => path.join(p, 'worktrees')).find((b) => {
        const rel = path.relative(b, path.resolve(wt));
        return rel !== '' && isInside(b, wt) && isInside(realResolve(b), realResolve(wt)) && !path.isAbsolute(rel);
      });
      if (base !== undefined) return { projectRoot: wt, protectedPaths: withAllowed(this.protectedPaths(), wt) };
    }
    return { projectRoot: info.projectRoot, protectedPaths: this.protectedPaths() };
  }

  /**
   * Plan 3S-2: continues a session the user already has in the agent's own tool. Like spawn(), but the row is created
   * with resume_state = externalId and the adapter is attached through resume(externalId) instead of start(): the
   * preset turns the state into its native continuation (`claude --resume <id>` with the Jarbas hook, `codex resume
   * <id>`). Refused before any row exists when the root is invalid or the preset cannot resume. The autonomy gate, the
   * hook and the audit are the same as for a spawned session (plus `imported: true` on the spawn_session row). Only the
   * user imports.
   */
  async import(spec: SessionSpec, externalId: string, opts: { actor: 'user' | 'brain'; externalOrigin?: ExternalOrigin; initialPrompt?: string }): Promise<SessionInfo> {
    if (this.closed) throw new Error('session manager is shut down');
    const factory = this.deps.factories[spec.kind];
    if (!factory) throw new Error(`no adapter available for kind "${spec.kind}"`);
    validateProjectRoot(spec.projectRoot, this.protectedPaths());
    if (!SAFE_RESUME_STATE.test(externalId)) throw new Error(`estado de retomada inválido: ${JSON.stringify(externalId)}`);
    const ts = this.now();
    const brain = opts.actor === 'brain';
    // Item 0: only the brain resuming by name hands a request over, and only as a launch argument (never typed)
    if (opts.initialPrompt !== undefined && !brain) throw new Error('somente o cérebro entrega um pedido na retomada');
    const resumePrompt = opts.initialPrompt !== undefined ? this.brainText(opts.initialPrompt, { initialPrompt: true }) : undefined;
    // an imported session continues its own conversation: no initial prompt from the spec (the user's path drops it)
    const { initialPrompt: _never, ...base } = spec;
    const rest: SessionSpec = resumePrompt !== undefined ? { ...base, initialPrompt: resumePrompt } : base;
    // the origin (the external id = the resume key, its title, a link) is stored apart from resume_state, which the
    // adapter rewrites when the agent reports a new id: it survives restarts as it was imported
    const info: SessionInfo = {
      ...rest,
      id: (this.deps.newId ?? randomUUID)(),
      nodeId: this.deps.nodeId,
      role: 'worker',
      status: 'starting',
      createdAt: ts,
      updatedAt: ts,
      ...(opts.externalOrigin !== undefined ? { externalOrigin: opts.externalOrigin } : {}),
    };
    const adapter = factory.create(info);
    if (!adapter.resume) {
      this.safeStop(adapter, 'not resumable');
      throw new ImportRefusedError(`o preset ${spec.preset} não retoma sessões`);
    }
    if (resumePrompt !== undefined && !adapter.deliversInitialPrompt) {
      this.safeStop(adapter, 'no initial prompt on resume');
      throw new ImportRefusedError(`o preset ${spec.preset} não recebe prompt na retomada`);
    }
    this.deps.sessions.insert(info);
    this.deps.sessions.setResumeState(info.id, externalId);
    this.deps.audit.record(opts.actor, 'spawn_session', {
      sessionId: info.id, kind: info.kind, preset: info.preset, projectRoot: info.projectRoot, role: info.role, imported: true,
    });
    this.emitUpdate(info);
    try {
      this.attach(info.id, adapter, resumePrompt !== undefined);
      const live = this.live.get(info.id);
      if (live) live.lastResumeState = externalId; // already persisted: an adapter echoing it never rewrites the row
      await adapter.resume(externalId, resumePrompt !== undefined ? { initialPrompt: resumePrompt } : undefined);
      this.saveResumeState(info.id);
      if (!this.closed && this.get(info.id)?.status === 'starting') {
        this.record(info.id, { type: 'output', stream: 'system', text: 'sessão importada; continuando a conversa' });
        this.setStatus(info.id, 'running');
      }
      if (resumePrompt !== undefined && !this.closed && !this.isTerminalNow(info.id)) {
        // handed over on the command line (never typed): the same audit trail as a spawn's launch prompt
        this.deps.audit.record(opts.actor, 'send_input', { sessionId: info.id, text: resumePrompt, via: 'launch' });
        this.record(info.id, { type: 'output', stream: 'user', text: BRAIN_INPUT_PREFIX + resumePrompt });
      }
    } catch (err) {
      // Shutdown stopped the adapter mid-resume: keep the persisted status so the next start resumes it.
      if (this.closed) return this.mustGet(info.id);
      if (!this.live.get(info.id)?.stopping) this.fail(info.id, err);
    }
    return this.mustGet(info.id);
  }

  /**
   * Item 0: renames a session (the user from the interface, or the brain when the user asked). Audited by id and length only.
   * The Jarbas brain session itself is never renamed.
   */
  rename(sessionId: string, title: string, actor: AuditActor): SessionInfo {
    const clean = stripControl(title).replace(/\s+/g, ' ').trim();
    if (clean.length < 1 || clean.length > SESSION_NAME_MAX) throw new Error('nome inválido');
    const current = this.deps.sessions.get(sessionId);
    if (!current) throw new Error('sessão não encontrada');
    if (current.role === 'brain') throw new Error('o Jarbas não renomeia a própria sessão');
    const info = this.deps.sessions.rename(sessionId, clean, this.now());
    this.deps.audit.record(actor, 'rename_session', { sessionId, chars: clean.length });
    for (const l of this.renameListeners) l(sessionId);
    this.emitUpdate(info);
    return info;
  }

  /** Session board: called for every rename the user (or the brain for the user) makes; never for `retitle`. */
  onRename(listener: (sessionId: string) => void): void {
    this.renameListeners.push(listener);
  }

  /**
   * Session board: the organizer's rename (and its undo). No audit row per session, the last-activity time stays, and the
   * update is announced only when the caller runs the returned function (after its transaction committed).
   */
  retitle(sessionId: string, title: string): () => void {
    const current = this.deps.sessions.get(sessionId);
    if (!current || current.role === 'brain') throw new Error('sessão não encontrada');
    const info = this.deps.sessions.rename(sessionId, title, current.updatedAt);
    return () => this.emitUpdate(info);
  }

  /** Session board: the resume state of every session, ended ones included (session id -> state). */
  allResumeStates(): Map<string, string> {
    return this.deps.sessions.resumeStates();
  }

  /**
   * Refused for every actor while a permission ask is open (typed text + Enter could answer the agent's prompt).
   * Brain text loses ANSI sequences and control characters (except 
 and 	) and is marked in the log.
   */
  async send(sessionId: string, rawText: string, actor: AuditActor, opts: { auditChars?: boolean } = {}): Promise<void> {
    const live = this.requireLive(sessionId);
    if (this.askOpen(sessionId, live)) {
      this.deps.audit.record(actor, 'send_refused', { sessionId, reason: 'open_ask' });
      throw new Error(OPEN_ASK_MESSAGE);
    }
    if (live.agyStarting) {
      await this.untilAgyReady(sessionId, live, actor);
      if (this.askOpen(sessionId, live)) throw new Error(OPEN_ASK_MESSAGE);
    }
    const brain = actor === 'brain';
    const text = brain ? this.brainText(rawText, { sessionId }) : rawText;
    if (live.mission.at(-1) !== text) live.mission = [...live.mission, text].slice(-MISSION_KEPT);
    live.busy = true;
    live.idleStart = false;
    live.atPrompt = false;
    live.interruptedAt = undefined;
    live.lastActivity = this.now(); // what was sent counts as activity: the silence clock starts now, not at the last output
    // `auditChars` (a hand-off summary): the audit holds only the size, never the text
    this.deps.audit.record(actor, 'send_input', opts.auditChars ? { sessionId, chars: text.length } : { sessionId, text });
    this.record(sessionId, { type: 'output', stream: 'user', text: brain ? BRAIN_INPUT_PREFIX + text : text });
    try {
      await live.adapter.send(text);
    } catch (err) {
      const text = `input não entregue: ${message(err)}`;
      if (live.stopping || this.isTerminalNow(sessionId)) this.record(sessionId, { type: 'output', stream: 'system', text });
      else this.record(sessionId, { type: 'error', message: text, code: 'send_failed' });
      throw err;
    }
  }

  /**
   * Raw keystrokes for terminal sessions. Audited by size only (typed passwords must not reach the audit log)
   * and not recorded as output: the terminal echo, if any, comes back through the adapter.
   */
  async sendKeys(sessionId: string, data: string, actor: AuditActor): Promise<void> {
    const live = this.requireLive(sessionId);
    if (!live.adapter.sendRaw) throw new Error(`session ${sessionId} does not accept raw keys`);
    // only the user's own keys reach agy before it is ready
    if (live.agyStarting && actor !== 'user') throw new Error(AGY_NOT_READY_MESSAGE);
    this.deps.audit.record(actor, 'send_keys', { sessionId, bytes: data.length });
    if (live.terminalAsks.has(AGY_TRUST_ASK) && AGY_TRUST_KEY.test(data)) {
      this.closeTerminalAsks(sessionId, live, (_ask, id) => id === AGY_TRUST_ASK, NO_CONFIRMATION);
      this.resumeIfNoAsks(sessionId, live);
    }
    // Codex and agy may report no answer to their own prompts: a key that can answer one closes the ask kept for it
    if (live.terminalAsks.size > 0 && ['codex', 'antigravity'].includes(this.get(sessionId)?.preset ?? '') && (/[\r\n123ypn]/i.test(data) || data === '\x1b')) {
      this.closeTerminalAsks(sessionId, live, (ask, id) => ask.inTerminal === true || id === CODEX_REVIEW_ASK, NO_CONFIRMATION);
      this.resumeIfNoAsks(sessionId, live);
    }
    if (!TERMINAL_REPORTS.test(data)) live.atPrompt = false; // a half-typed line or an open menu, Enter or not
    if (/[\r\n]/.test(data)) {
      live.busy = true; // Enter submits whatever was typed: a turn may start
      live.idleStart = false;
      live.interruptedAt = undefined;
      live.lastActivity = this.now();
    } else if (data === '\x1b') {
      // Esc interrupts the turn and Claude fires no Stop: busy is cleared after a short quiet (checkStalled), not the long one
      live.interruptedAt = this.now();
      live.lastActivity = this.now();
    }
    await live.adapter.sendRaw(data);
  }

  /**
   * Positive evidence that the agent waits at its prompt: a turn of this attachment ended (a Stop hook), nothing was
   * typed, sent or hooked since, and no approval is on screen. Unlike isIdle, silence is never enough, so a screen the
   * daemon hears nothing about (trust a folder, hooks not reviewed) is never "at the prompt".
   */
  atPrompt(sessionId: string): boolean {
    const live = this.activeLive(sessionId);
    return live !== undefined && live.atPrompt && !this.askOpen(sessionId, live);
  }

  /** Resizes the session's terminal (no audit: purely presentational, and frequent). */
  async resize(sessionId: string, cols: number, rows: number): Promise<void> {
    const live = this.requireLive(sessionId);
    if (!live.adapter.resize) throw new Error(`session ${sessionId} cannot be resized`);
    await live.adapter.resize(cols, rows);
  }

  /**
   * Read-only: whether an approval prompt may be on screen for this session (tracked asks, or status
   * waiting_user). Typed input is refused meanwhile; the brain policy uses this to refuse early.
   */
  hasOpenAsks(sessionId: string): boolean {
    const live = this.live.get(sessionId);
    return live ? this.askOpen(sessionId, live) : this.get(sessionId)?.status === 'waiting_user';
  }

  /**
   * Read-only: no turn in flight (Claude: a Stop hook arrived after the last input or tool activity). False for
   * sessions that are not attached, and until the first Stop after a spawn or resume (or, when nothing was sent at
   * launch, until its startup output goes quiet).
   */
  isIdle(sessionId: string): boolean {
    const live = this.live.get(sessionId);
    return live !== undefined && !live.stopping && !live.busy && !this.isTerminalNow(sessionId);
  }

  /**
   * Plan 3S-2, read-only and synchronous: whether a non-terminal session (imported, or spawned with the agent's own id
   * reported by its hook) holds `state` as its resume state. Importing that id again would run two agents on the
   * same transcript.
   */
  hasActiveResumeState(state: string): boolean {
    return this.deps.sessions.listActiveByResumeState(state).length > 0;
  }

  /** Plan 3S-2, read-only: every resume state held by a non-terminal session. */
  activeResumeStates(): Set<string> {
    return this.deps.sessions.activeResumeStates();
  }

  /** Item 0: resume state -> id of the non-terminal Jarbas session that holds it. */
  resumeStateOwners(): Map<string, string> {
    return this.deps.sessions.activeResumeOwners();
  }

  /** Audits a user action performed outside the manager (projects, rules), so callers never touch the AuditLog. */
  auditUserAction(action: string, detail: Record<string, unknown>): void {
    this.deps.audit.record('user', action, detail);
  }

  /** Only the user may answer escalated permission requests (the type forbids other actors). */
  async respondPermission(sessionId: string, requestId: string, decision: PermissionDecision, actor: 'user'): Promise<void> {
    if (actor !== 'user') throw new Error('only the user may answer permission requests');
    const live = this.live.get(sessionId);
    if (!live || !live.pending.has(requestId)) throw new Error(`no pending permission request "${requestId}" for session ${sessionId}`);
    live.pending.delete(requestId);
    this.record(sessionId, { type: 'permission_resolved', requestId, decision, decidedBy: 'user' });
    this.deps.audit.record(actor, decision.behavior === 'allow' ? 'permission_allow' : 'permission_deny', { sessionId, requestId });
    try {
      await live.adapter.respondPermission(requestId, decision);
    } catch (err) {
      this.fail(sessionId, err);
      throw err;
    }
    if (live.pending.size === 0 && this.get(sessionId)?.status === 'waiting_user') this.setStatus(sessionId, 'running');
  }

  /**
   * Claude PreToolUse hook (called by the daemon's hook route): the deterministic gate decides. `allow` is
   * recorded as a rule decision. `ask` goes to the user: with `askUser` (a permission card in the Jarbas) the answer is
   * held until the click; `allow`/`deny` are then recorded as the user's decision. No card (no `askUser`, nobody
   * connected to answer, a timeout, a failure, the session going away) hands the approval to the user in Claude's own
   * terminal prompt, as before: that never becomes an allow here. Jarbas cannot observe that terminal answer, so the
   * ask is later closed by the system from what it sees: PostToolUse (inferred allow) or PostToolUseFailure for that id,
   * else PostToolBatch / Stop (inferred deny). Never recorded as a user decision. Parallel tool calls may have several
   * asks open at once.
   */
  async hookPreToolUse(sessionId: string, raw: HookToolPayload, signal?: AbortSignal): Promise<HookDecision> {
    return this.permission(sessionId, raw, 'PreToolUse', signal);
  }

  /**
   * Codex PermissionRequest hook: Codex is about to ask the user (a command outside its sandbox, a patch outside the folder…). Same
   * gate and same card as Claude's; `ask` prints nothing, so Codex shows its own prompt. Each command names its own folder, and
   * one that is not the project root always asks. Codex reports no result for the ask: Stop, or the user's key, closes it.
   */
  async hookPermissionRequest(sessionId: string, raw: HookToolPayload, signal?: AbortSignal): Promise<HookDecision> {
    if (this.get(sessionId)?.preset !== 'codex') return { decision: 'ask', reason: 'só para sessões do Codex' };
    return this.permission(sessionId, raw, 'PermissionRequest', signal);
  }

  private async permission(sessionId: string, raw: HookToolPayload, event: 'PreToolUse' | 'PermissionRequest', signal?: AbortSignal): Promise<HookDecision> {
    const codex = event === 'PermissionRequest';
    // agy sends the same PreToolUse as Claude; its session says which agent it is
    const agy = !codex && this.get(sessionId)?.preset === 'antigravity';
    // OpenCode reaches the same entry point from the daemon's own server watcher; each of its commands names its folder
    const opencode = !codex && this.get(sessionId)?.preset === 'opencode';
    const agentDetail = agy ? { agent: 'Gemini (Antigravity)' } : opencode ? { agent: 'OpenCode' } : {};
    const live = this.activeLive(sessionId);
    if (!live) return { decision: 'deny', reason: 'sessão não está ativa' };
    const payload = this.toolPayload(raw, event);
    // the previous Codex ask was answered in its terminal, or it would not be asking again
    if (codex) this.closeTerminalAsks(sessionId, live, (ask) => ask.inTerminal === true, NO_CONFIRMATION);
    live.lastActivity = this.now();
    live.busy = true;
    live.idleStart = false;
    live.atPrompt = false;
    live.interruptedAt = undefined;
    this.noteExternalSessionId(sessionId, live, payload.session_id);
    const { requestId, matchable } = this.requestIdFor(live, payload.tool_use_id);
    const request: PermissionRequest = { id: requestId, tool: payload.tool_name, input: payload.tool_input, summary: payload.tool_name };
    if (this.get(sessionId)?.status === 'stalled') this.setStatus(sessionId, 'running');
    this.record(sessionId, { type: 'permission_request', request });
    const info = this.mustGet(sessionId);
    const gate = {
      ...this.gateScope(info),
      rules: this.deps.rules.get(info.projectRoot),
      autonomy: this.autonomyFor(info.projectRoot),
      ...(payload.cwd === undefined ? {} : { cwd: payload.cwd }),
      cwdChanged: !opencode && live.cwdChanged,
      ...(codex ? { codex: true } : {}),
      // OpenCode's shell is read as strictly as agy's (PowerShell on Windows)
      ...(agy || opencode ? { agy: true } : {}),
    };
    const result = evaluatePermission(request, gate);
    // with or without the hook's `cwd` (final review I2 + re-review): once a Bash line may change folder (or is unreadable), the
    // rest of this attachment treats the shell's folder as unknown — whatever the user answers to this line
    if (!opencode && request.tool === 'Bash' && typeof request.input.command === 'string' && changesDirectory(inspectCommand(request.input.command))) {
      live.cwdChanged = true;
      live.movers.add(requestId);
    }
    if (result.decision === 'allow') {
      this.record(sessionId, { type: 'permission_resolved', requestId, decision: { behavior: 'allow' }, decidedBy: 'rule', rule: result.rule });
      this.deps.audit.record('rule', 'permission_allow', { sessionId, requestId, tool: request.tool, rule: result.rule, ...classifierOf(result), ...agentDetail });
      this.resumeIfNoAsks(sessionId, live);
      this.deps.onPermission?.(sessionId, info.projectRoot, 'rule');
      return { decision: 'allow', reason: `regra ${result.rule}` };
    }
    const mission = this.deps.missionReview !== undefined && this.deps.missionOn?.(info.projectRoot) !== false;
    // Claude reports the shell's folder with every request; it holds for the mission (never for the rules above) once no line that may move it is running
    // agy reports the session's folder, not where its shell is now: it never settles
    const settled = mission && !codex && !agy && payload.cwd !== undefined && [...live.movers].every((id) => id === requestId);
    const missionGate = settled ? { ...gate, cwdChanged: false } : gate;
    const search = mission && missionSearch(request, missionGate);
    if (mission && (search || missionEligible(request, missionGate)) && (await this.servesMission(sessionId, info.projectRoot, live, request.input, search, signal))) {
      if (this.live.get(sessionId) !== live || !this.activeLive(sessionId)) return { decision: 'deny', reason: 'sessão não está ativa' };
      this.record(sessionId, { type: 'permission_resolved', requestId, decision: { behavior: 'allow' }, decidedBy: 'rule', rule: 'mission' });
      this.deps.audit.record('rule', 'permission_allow', { sessionId, requestId, tool: request.tool, rule: 'mission', ...agentDetail });
      this.resumeIfNoAsks(sessionId, live);
      this.deps.onPermission?.(sessionId, info.projectRoot, 'mission');
      return { decision: 'allow', reason: 'serve à missão da sessão' };
    }
    if (this.live.get(sessionId) !== live || !this.activeLive(sessionId)) return { decision: 'deny', reason: 'sessão não está ativa' };
    this.deps.onPermission?.(sessionId, info.projectRoot, 'card');
    // a code, never the reason text (it names paths) nor the input (it holds the command)
    this.deps.audit.record('system', 'permission_ask', { sessionId, requestId, tool: request.tool, reason: askCode(result), ...classifierOf(result), ...agentDetail });
    // the open ask is tracked while the card is up, so the session reads as waiting for the user and nothing closes it early
    live.terminalAsks.set(requestId, { tool: request.tool, matchable });
    this.setStatus(sessionId, 'waiting_user');
    const answer = await this.askUser(
      { sessionId, projectRoot: info.projectRoot, title: info.title, tool: request.tool, input: request.input, ...(codex ? { agent: 'codex' as const } : agy ? { agent: 'antigravity' as const } : opencode ? { agent: 'opencode' as const } : {}) },
      signal ?? new AbortController().signal,
    );
    if (answer === 'unavailable') {
      const open = live.terminalAsks.get(requestId);
      if ((codex || agy || opencode) && open) open.inTerminal = true;
      return { decision: 'ask', reason: result.reason };
    }
    // The card was answered. Whatever the user clicked, a session that ended meanwhile gets nothing but a refusal.
    if (this.live.get(sessionId) !== live || !this.activeLive(sessionId) || !live.terminalAsks.has(requestId)) {
      return { decision: 'deny', reason: 'sessão não está ativa' };
    }
    live.terminalAsks.delete(requestId);
    const decision: PermissionDecision = answer === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'recusado no cartão' };
    this.record(sessionId, { type: 'permission_resolved', requestId, decision, decidedBy: 'user' });
    this.deps.audit.record('user', answer === 'allow' ? 'permission_allow' : 'permission_deny', { sessionId, requestId, tool: request.tool, ...agentDetail });
    this.resumeIfNoAsks(sessionId, live);
    return answer === 'allow' ? { decision: 'allow', reason: 'liberado no cartão' } : { decision: 'deny', reason: 'recusado no cartão' };
  }

  /** The mission review of an eligible command; anything but a clean 'allow' is false. */
  private async servesMission(sessionId: string, projectRoot: string, live: Live, input: Record<string, unknown>, search: boolean, signal: AbortSignal | undefined): Promise<boolean> {
    if (!this.deps.missionReview) return false;
    try {
      const req: MissionReviewRequest = {
        sessionId,
        projectRoot,
        mission: [...live.mission],
        command: search ? 'Grep' : String(input.command),
        ...(search ? { search: true as const } : {}),
        ...(typeof input.description === 'string' ? { description: input.description } : {}),
      };
      return (await this.deps.missionReview(req, signal ?? new AbortController().signal)) === 'allow';
    } catch (err) {
      this.deps.onInternalError?.(err);
      return false;
    }
  }

  /** The card path; any failure (or no card UI wired) is `unavailable`, which keeps the terminal prompt. */
  private async askUser(req: UserAsk, signal: AbortSignal): Promise<'allow' | 'deny' | 'unavailable'> {
    if (!this.deps.askUser) return 'unavailable';
    try {
      const r = await this.deps.askUser(req, signal);
      return r === 'allow' || r === 'deny' ? r : 'unavailable';
    } catch (err) {
      this.deps.onInternalError?.(err);
      return 'unavailable';
    }
  }

  /**
   * What the gate would answer right now for a request of a live session (the daemon uses it to close open cards that a
   * newly learned rule covers). Undefined for a session that is not active. Changes nothing.
   */
  previewGate(sessionId: string, tool: string, input: Record<string, unknown>): GateResult | undefined {
    const live = this.activeLive(sessionId);
    const info = this.get(sessionId);
    if (!live || !info) return undefined;
    return evaluatePermission(
      { tool, input },
      {
        ...this.gateScope(info),
        rules: this.deps.rules.get(info.projectRoot),
        autonomy: this.autonomyFor(info.projectRoot),
        cwdChanged: live.cwdChanged,
        // with no folder known, an agy shell line always asks: a learned rule never closes its open card
        ...(info.preset === 'antigravity' || info.preset === 'opencode' ? { agy: true } : {}),
      },
    );
  }

  /** Claude PostToolUse hook: the tool ran. If it had been asked in the terminal, that ask is closed as an inferred allow. */
  hookPostToolUse(sessionId: string, raw: HookToolPayload): void {
    const live = this.activeLive(sessionId);
    if (!live) return;
    const payload = this.toolPayload(raw, 'PostToolUse');
    if (payload.tool_use_id !== undefined) live.movers.delete(payload.tool_use_id);
    live.lastActivity = this.now();
    live.busy = true;
    live.idleStart = false;
    live.atPrompt = false;
    live.interruptedAt = undefined;
    this.noteExternalSessionId(sessionId, live, payload.session_id);
    const requestId = this.matchingAsk(live, payload.tool_use_id);
    if (requestId !== undefined) {
      live.terminalAsks.delete(requestId);
      this.record(sessionId, {
        type: 'permission_resolved',
        requestId,
        decision: { behavior: 'allow', message: 'execução observada após pergunta no terminal (não verificável)' },
        decidedBy: 'system',
      });
      this.deps.audit.record('system', 'permission_inferred_allow', { sessionId, requestId, tool: payload.tool_name, via: 'terminal' });
    } else if (payload.tool_use_id !== undefined && live.inferredClosed.has(payload.tool_use_id)) {
      // The earlier inference (deny) was wrong: the tool did run. The audit log is append-only, so correct it.
      live.inferredClosed.delete(payload.tool_use_id);
      this.deps.audit.record('system', 'permission_inferred_allow', {
        sessionId, requestId: payload.tool_use_id, tool: payload.tool_name, via: 'terminal', corrects: 'permission_inferred_deny',
      });
    }
    this.record(sessionId, { type: 'tool_use', tool: payload.tool_name, input: payload.tool_input });
    this.resumeIfNoAsks(sessionId, live);
  }

  /** Claude PostToolUseFailure hook: the tool failed or was refused; a matching terminal ask is closed as a deny. */
  hookPostToolUseFailure(sessionId: string, raw: HookToolPayload): void {
    const live = this.activeLive(sessionId);
    if (!live) return;
    const payload = this.toolPayload(raw, 'PostToolUseFailure');
    if (payload.tool_use_id !== undefined) live.movers.delete(payload.tool_use_id);
    live.lastActivity = this.now();
    live.atPrompt = false;
    this.noteExternalSessionId(sessionId, live, payload.session_id);
    const requestId = this.matchingAsk(live, payload.tool_use_id);
    if (requestId !== undefined) this.closeTerminalAsks(sessionId, live, (_ask, id) => id === requestId, 'ferramenta falhou ou foi negada');
    this.resumeIfNoAsks(sessionId, live);
  }

  /** Claude PostToolBatch hook: every call of the batch is over, so asks still open never ran. */
  hookPostToolBatch(sessionId: string, raw: HookBatchPayload): void {
    const live = this.activeLive(sessionId);
    if (!live) return;
    live.movers.clear();
    const payload = HookBatchPayload.parse(raw);
    live.lastActivity = this.now();
    live.atPrompt = false;
    this.noteExternalSessionId(sessionId, live, payload.session_id);
    this.closeTerminalAsks(sessionId, live, () => true, NO_CONFIRMATION);
    this.resumeIfNoAsks(sessionId, live);
  }

  /**
   * Claude UserPromptSubmit hook: a prompt was submitted (typed in the terminal, or a queued message picked up
   * right after a Stop), so a turn is starting. Marks the session busy until the next Stop.
   */
  hookUserPromptSubmit(sessionId: string, raw: HookPromptPayload): void {
    const live = this.activeLive(sessionId);
    if (!live) return;
    const payload = HookPromptPayload.parse(raw);
    live.lastActivity = this.now();
    live.busy = true;
    live.idleStart = false;
    live.atPrompt = false;
    live.interruptedAt = undefined;
    this.noteExternalSessionId(sessionId, live, payload.session_id);
  }

  /** Claude Stop hook: the turn ended, so no asked tool will still run. */
  /** An agent the daemon watches ran a tool without asking: on record (the adapter stopped it and told the user). */
  hookTripwire(sessionId: string, tool: string): void {
    this.deps.audit.record('system', 'mission_tripwire', { sessionId, tool: tool.slice(0, 60) });
  }

  hookStop(sessionId: string, raw: HookStopPayload): void {
    const live = this.activeLive(sessionId);
    if (!live) return;
    live.movers.clear();
    const payload = HookStopPayload.parse(raw);
    live.lastActivity = this.now();
    live.busy = false;
    live.idleStart = false;
    live.atPrompt = true;
    live.interruptedAt = undefined;
    this.noteExternalSessionId(sessionId, live, payload.session_id);
    this.closeTerminalAsks(sessionId, live, () => true, NO_CONFIRMATION);
    this.resumeIfNoAsks(sessionId, live);
  }

  async stop(sessionId: string, reason: string, actor: AuditActor): Promise<void> {
    this.mustGet(sessionId);
    this.deps.audit.record(actor, 'stop_session', { sessionId, reason });
    const live = this.live.get(sessionId);
    let failed = false;
    if (live) {
      // Stay attached until stop() settles so output is kept; terminal events are demoted (see handleAdapterEvent).
      live.stopping = true;
      try {
        await live.adapter.stop(reason);
      } catch (err) {
        failed = true;
        this.internal(err);
        this.record(sessionId, { type: 'error', message: `stop failed: ${message(err)}` });
        this.detach(sessionId);
      }
    }
    this.setStatus(sessionId, failed ? 'error' : 'stopped');
  }

  checkStalled(): void {
    const now = this.now();
    const stallMs = this.deps.stallMs ?? 10 * 60_000;
    const quietMs = this.deps.busyQuietMs ?? DEFAULT_BUSY_QUIET_MS;
    for (const [id, live] of this.live) {
      // `stalled` means a turn is in flight and went silent: a session sitting at its prompt is never stalled
      if (this.get(id)?.status === 'running' && live.busy && now - live.lastActivity >= stallMs) this.setStatus(id, 'stalled');
      this.clearBusyBySilence(id, live, now, quietMs);
      if (!live.busy && this.get(id)?.status === 'stalled') this.setStatus(id, 'running');
    }
  }

  /**
   * Esc in Claude interrupts the turn without a `Stop` hook, so `busy` would stay set forever and the brain could
   * never send to the session again. A working Claude keeps redrawing its spinner (PTY output) and fires hooks, so a
   * long silence means the turn is over. Never while an ask is open (the user may take long to answer). The next
   * input or hook marks the session busy again, so a wrong guess costs one early send, which Claude queues.
   */
  private clearBusyBySilence(id: string, live: Live, now: number, quietMs: number): void {
    const quiet = live.interruptedAt !== undefined ? Math.min(quietMs, INTERRUPT_QUIET_MS) : live.idleStart ? Math.min(quietMs, STARTUP_QUIET_MS) : quietMs;
    if (!live.busy || live.stopping || now - live.lastActivity < quiet) return;
    if (this.liveHasOpenAsks(live) || this.get(id)?.status === 'waiting_user' || this.isTerminalNow(id)) return;
    live.busy = false;
    this.deps.audit.record('system', 'busy_cleared_by_silence', { sessionId: id, quietSeconds: Math.round((now - live.lastActivity) / 1000) });
  }

  /** Called once at daemon start: resume what can be resumed, close the rest with their logs kept. */
  async rehydrate(): Promise<void> {
    for (const info of this.deps.sessions.list()) {
      if (isTerminal(info.status)) continue;
      try {
        this.cancelOrphanedAsks(info.id);
        try {
          validateProjectRoot(info.projectRoot, this.protectedPaths());
        } catch (err) {
          // The directory vanished or became off-limits while the daemon was down: never resume into it.
          this.record(info.id, { type: 'error', message: message(err), code: 'invalid_project_root' });
          this.setStatus(info.id, 'stopped');
          continue;
        }
        if (this.deps.sessions.hasInvalidWorktree(info.id)) {
          // a damaged worktree column must never become "the project folder": the session is stopped, not resumed there
          this.record(info.id, { type: 'error', message: 'o registro do ramo isolado desta sessão está danificado: não vou retomá-la na pasta do projeto', code: 'invalid_project_root' });
          this.setStatus(info.id, 'stopped');
          continue;
        }
        if (info.worktree && !fs.existsSync(info.worktree.path)) {
          // the isolated folder was removed while the daemon was down: never resume into the project folder instead
          this.record(info.id, { type: 'error', message: `a pasta do ramo isolado não existe mais: ${info.worktree.path}`, code: 'invalid_project_root' });
          this.setStatus(info.id, 'stopped');
          continue;
        }
        const state = this.deps.sessions.getResumeState(info.id);
        const factory = this.deps.factories[info.kind];
        const adapter = factory?.create(info);
        if (!adapter?.resume || state === null) {
          if (adapter) this.safeStop(adapter, 'not resumable');
          this.record(info.id, { type: 'error', message: info.kind === 'pty' ? RESTART_LOST_MESSAGE : 'daemon restarted; session could not be resumed', code: 'not_resumable' });
          if (info.kind === 'pty') this.deps.audit.record('system', 'session_lost_on_restart', { sessionId: info.id, preset: info.preset });
          this.setStatus(info.id, 'stopped');
          continue;
        }
        this.attach(info.id, adapter);
        await adapter.resume(state);
        // A restart ended whatever turn was running (the process that ran it is gone), and nothing says a new one began: the
        // session comes back idle, not "busy until the silence clears". A hook or any input marks it busy again.
        const resumed = this.live.get(info.id);
        if (resumed) {
          resumed.busy = false;
          resumed.idleStart = false;
        }
        if (!this.isTerminalNow(info.id)) {
          this.record(info.id, { type: 'output', stream: 'system', text: 'session resumed after daemon restart' });
          this.setStatus(info.id, 'running');
        }
      } catch (err) {
        this.fail(info.id, err);
      }
    }
  }

  /**
   * A terminal session that was open when the daemon went down and could not be resumed (its terminal died with it): the
   * brain and the UI offer to open the same preset again in the same folder. Read from the log, so it survives restarts.
   */
  lostOnRestart(sessionId: string): boolean {
    const info = this.get(sessionId);
    return info !== undefined && info.kind === 'pty' && info.status === 'stopped' && this.deps.events.lastErrorCode(sessionId) === 'not_resumable';
  }

  /** When the session last did anything: the newest of its status change and its newest event (a count of nothing is read). */
  lastActivityAt(sessionId: string): number | undefined {
    const info = this.get(sessionId);
    if (info === undefined) return undefined;
    return Math.max(info.updatedAt, this.deps.events.lastTs(sessionId) ?? 0);
  }

  /** How many tool uses a session recorded (a count only; the reflection's "enough work" check reads it). */
  toolUseCount(sessionId: string): number {
    return this.deps.events.countByType(sessionId, 'tool_use');
  }

  /**
   * Recent agent output (stdout/assistant) for the brain: joined, ANSI-stripped, redacted, then cut to the last
   * `maxChars` characters. A margin is read beyond `maxChars` so secrets straddling the cut are redacted whole.
   */
  readSession(sessionId: string, maxChars = READ_DEFAULT_CHARS): SessionReadout {
    const info = this.mustGet(sessionId);
    const limit = Number.isFinite(maxChars) ? Math.min(READ_MAX_CHARS, Math.max(1, Math.floor(maxChars))) : READ_DEFAULT_CHARS;
    const want = limit + READ_MARGIN_CHARS;
    const iterator = this.deps.events.outputNewestFirst(sessionId);
    const pull = (): string | undefined => {
      for (;;) {
        const next = iterator.next();
        if (next.done) return undefined;
        if (next.value.stream === 'stdout' || next.value.stream === 'assistant') return next.value.text;
      }
    };
    const chunks: string[] = []; // newest first
    let visible = 0;
    let raw = 0;
    let exhausted = false;
    let capped = false;
    let target = want;
    let output = '';
    try {
      // Read until the REDACTED text fills the window: redaction can shrink it a lot (whole key blocks).
      for (;;) {
        while (visible < target && !capped) {
          const text = pull();
          if (text === undefined) {
            exhausted = true;
            break;
          }
          chunks.push(text);
          raw += text.length;
          visible += stripControl(text).length; // counted on what the brain will see
          if (raw >= READ_MAX_RAW_CHARS) capped = true;
        }
        // Joined before cleaning: escape sequences and secrets may span chunks; the oldest chunk is context.
        output = redact(stripControl([...chunks].reverse().join('')));
        if (exhausted || capped || output.length >= want) break;
        target = Math.max(target * 2, visible + want - output.length);
      }
      if (!exhausted) {
        // Stopped early: the output may start inside something whose head was never read.
        const end = ORPHAN_KEY_END.exec(output);
        if (end) output = `[REDACTED]${output.slice(end.index + end[0].length)}`;
        const mac = output.indexOf('Private-MAC:');
        if (mac !== -1 && !output.slice(0, mac).includes('Private-Lines:')) output = `[REDACTED]\n${output.slice(mac)}`;
        // A first line that may continue unread output (a secret's tail) goes too.
        const older = capped ? undefined : pull();
        const truncatedHead = capped || (older !== undefined && !stripControl(older).endsWith('\n'));
        if (truncatedHead) {
          const nl = output.indexOf('\n');
          output = nl === -1 ? '' : output.slice(nl + 1);
        }
      }
    } finally {
      iterator.return(undefined);
    }
    output = output.replace(BASE64_LINE, '[REDACTED:base64]');
    return { status: info.status, title: info.title, preset: info.preset, projectRoot: info.projectRoot, output: output.slice(-limit) };
  }

  /** Brain text without ANSI/control/format characters; empty results are refused and audited. */
  private brainText(text: string, context: Record<string, unknown>): string {
    const clean = stripControl(text);
    if (clean.trim() === '') {
      this.deps.audit.record('brain', 'send_refused', { ...context, reason: 'empty_after_sanitize' });
      throw new Error('texto vazio após remover caracteres de controle');
    }
    return clean;
  }

  private cancelOrphanedAsks(id: string): void {
    for (const request of this.deps.events.unresolvedPermissionRequests(id)) {
      this.record(id, {
        type: 'permission_resolved',
        requestId: request.id,
        decision: { behavior: 'deny', message: 'daemon reiniciou antes da resposta' },
        decidedBy: 'system',
      });
      this.deps.audit.record('system', 'permission_cancelled', { sessionId: id, requestId: request.id, tool: request.tool });
    }
  }

  /** Stops adapters without changing persisted status, so resumable sessions come back on next start. */
  async shutdown(reason = 'daemon shutdown'): Promise<void> {
    this.closed = true;
    const entries = [...this.live.entries()];
    this.live.clear();
    const results = await Promise.allSettled(
      entries.map(async ([, live]) => {
        live.unsubscribe();
        await live.adapter.stop(reason);
      }),
    );
    for (const r of results) if (r.status === 'rejected') this.internal(r.reason);
  }

  /** `withPrompt`: a request goes in at launch, so a turn starts right away (never the short startup silence). */
  private attach(id: string, adapter: SessionAdapter, withPrompt = false): void {
    const unsubscribe = adapter.onEvent((event) => {
      try {
        this.handleAdapterEvent(id, event);
      } catch (err) {
        this.fail(id, err);
      }
    });
    const live: Live = { adapter, unsubscribe, lastActivity: this.now(), pending: new Set(), terminalAsks: new Map(), movers: new Set(), seenToolUseIds: new Set(), inferredClosed: new Set(), externalSessionId: undefined, lastResumeState: undefined, stopping: false, busy: true, idleStart: !withPrompt, atPrompt: false, interruptedAt: undefined, cwdChanged: false, mission: [], tail: '' };
    const first = this.get(id)?.initialPrompt;
    if (first !== undefined) live.mission.push(first);
    if (this.get(id)?.preset === 'antigravity') live.agyStarting = new Set();
    const notice = this.deps.openNotice?.(this.mustGet(id));
    if (notice !== undefined) this.record(id, { type: 'output', stream: 'system', text: notice });
    this.live.set(id, live);
    // Fail closed: once detached (or if anything throws) the guard refuses the submit.
    adapter.setSubmitGuard?.(() => {
      try {
        return this.live.get(id) === live && !this.askOpen(id, live);
      } catch {
        return false;
      }
    });
  }

  /** Codex is showing its hook review screen: tracked as an open ask, so nothing the Jarbas types can answer it. */
  private noticeHookReview(id: string, live: Live, text: string): void {
    live.tail = (live.tail + text).slice(-4000);
    if (!CODEX_HOOK_REVIEW.test(live.tail.replace(ANSI, ' '))) return;
    live.tail = '';
    if (live.terminalAsks.has(CODEX_REVIEW_ASK)) return;
    live.terminalAsks.set(CODEX_REVIEW_ASK, { tool: 'hooks', matchable: false });
    this.setStatus(id, 'waiting_user');
  }

  /** agy's screen until it is ready for input: the trust question is an open ask, the idle hint ends the start-up. */
  private noticeAgyScreen(id: string, live: Live, text: string): void {
    live.tail = (live.tail + text).slice(-8000);
    const screen = live.tail.replace(AGY_ANSI, '').replace(/\s+/g, '');
    if (AGY_TRUST.test(screen)) {
      live.tail = '';
      live.terminalAsks.set(AGY_TRUST_ASK, { tool: 'trust', matchable: false });
      this.setStatus(id, 'waiting_user');
    } else if (!live.terminalAsks.has(AGY_TRUST_ASK) && screen.includes(AGY_READY)) {
      live.tail = '';
      const waiting = live.agyStarting ?? [];
      delete live.agyStarting;
      for (const wake of waiting) wake();
      return;
    } else return;
    for (const wake of [...(live.agyStarting ?? [])]) wake();
  }

  /** Holds a message for an agy session that is still starting, for a bounded time; in doubt it is not typed. */
  private async untilAgyReady(sessionId: string, live: Live, actor: AuditActor): Promise<void> {
    const waiting = live.agyStarting;
    if (!waiting) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.deps.agyReadyWaitMs ?? AGY_READY_WAIT_MS);
      timer.unref?.();
      waiting.add(done);
    });
    const open = this.requireLive(sessionId) === live && this.askOpen(sessionId, live);
    if (open || live.agyStarting) {
      this.deps.audit.record(actor, 'send_refused', { sessionId, reason: open ? 'open_ask' : 'agy_not_ready' });
      throw new Error(open ? OPEN_ASK_MESSAGE : AGY_NOT_READY_MESSAGE);
    }
  }

  private handleAdapterEvent(id: string, raw: SessionEvent): void {
    const live = this.live.get(id);
    if (!live) return;
    live.lastActivity = this.now();
    const event = SessionEvent.parse(raw);

    // Only the manager decides permissions; an adapter claiming a decision is treated as compromised.
    if (event.type === 'permission_resolved') throw new Error('adapter emitted permission_resolved');
    if (live.stopping && (event.type === 'error' || event.type === 'done' || event.type === 'status')) {
      const detail = event.type === 'error' ? event.message : event.type === 'done' ? (event.summary ?? '') : event.status;
      this.record(id, { type: 'output', stream: 'system', text: `adapter reported ${event.type} while stopping: ${detail}` });
      this.saveResumeState(id);
      return;
    }

    if (event.type === 'permission_request') {
      if (this.get(id)?.status === 'stalled') this.setStatus(id, 'running');
      this.handlePermission(id, live, event.request);
    } else {
      if (event.type === 'output' && event.stream !== 'user' && this.get(id)?.preset === 'codex') this.noticeHookReview(id, live, event.text);
      if (event.type === 'output' && event.stream === 'stdout' && live.agyStarting) this.noticeAgyScreen(id, live, event.text);
      this.record(id, event);
      if (event.type === 'status') {
        if (isTerminal(event.status) || !this.liveHasOpenAsks(live)) this.setStatus(id, event.status, false);
      }
      else if (event.type === 'done') this.setStatus(id, 'done');
      else if (event.type === 'error') this.setStatus(id, 'error');
      else if (this.get(id)?.status === 'stalled') this.setStatus(id, 'running');
    }
    this.saveResumeState(id);
  }

  private handlePermission(id: string, live: Live, request: PermissionRequest): void {
    live.atPrompt = false;
    const info = this.mustGet(id);
    this.record(id, { type: 'permission_request', request });
    const result = evaluatePermission(request, {
      ...this.gateScope(info),
      rules: this.deps.rules.get(info.projectRoot),
      autonomy: this.autonomyFor(info.projectRoot),
    });
    if (result.decision === 'allow') {
      const decision: PermissionDecision = { behavior: 'allow' };
      this.record(id, { type: 'permission_resolved', requestId: request.id, decision, decidedBy: 'rule', rule: result.rule });
      this.deps.audit.record('rule', 'permission_allow', { sessionId: id, tool: request.tool, rule: result.rule, ...classifierOf(result) });
      try {
        live.adapter.respondPermission(request.id, decision).catch((err) => this.fail(id, err));
      } catch (err) {
        this.fail(id, err);
      }
      return;
    }
    live.pending.add(request.id);
    this.deps.audit.record('system', 'permission_ask', { sessionId: id, tool: request.tool, reason: askCode(result), ...classifierOf(result) });
    this.setStatus(id, 'waiting_user');
  }

  private liveHasOpenAsks(live: Live): boolean {
    return live.pending.size > 0 || live.terminalAsks.size > 0;
  }

  /** An approval prompt may be on screen: tracked asks, or the session says it waits for the user. */
  private askOpen(id: string, live: Live): boolean {
    return this.liveHasOpenAsks(live) || this.get(id)?.status === 'waiting_user';
  }

  private activeLive(id: string): Live | undefined {
    const live = this.live.get(id);
    return !live || live.stopping || this.isTerminalNow(id) ? undefined : live;
  }

  private toolPayload(raw: HookToolPayload, expected: HookToolPayload['hook_event_name']): HookToolPayload {
    const payload = HookToolPayload.parse(raw);
    if (payload.hook_event_name !== expected) throw new Error(`expected ${expected}, got ${payload.hook_event_name}`);
    return payload;
  }

  /** A tool_use_id is only used as request id when it fits and was never used before in this attachment. */
  private requestIdFor(live: Live, toolUseId: string | undefined): { requestId: string; matchable: boolean } {
    if (toolUseId && toolUseId.length <= 128 && !live.seenToolUseIds.has(toolUseId)) {
      live.seenToolUseIds.add(toolUseId);
      if (live.seenToolUseIds.size > MAX_SEEN_TOOL_USE_IDS) {
        const oldest = live.seenToolUseIds.values().next().value;
        if (oldest !== undefined) live.seenToolUseIds.delete(oldest);
      }
      return { requestId: toolUseId, matchable: true };
    }
    return { requestId: randomUUID(), matchable: false };
  }

  private matchingAsk(live: Live, toolUseId: string | undefined): string | undefined {
    if (toolUseId === undefined) return undefined;
    return live.terminalAsks.get(toolUseId)?.matchable ? toolUseId : undefined;
  }

  /** Closes terminal asks as a system deny: Jarbas never saw the tool run after them. */
  private closeTerminalAsks(id: string, live: Live, which: (ask: TerminalAsk, requestId: string) => boolean, message: string): void {
    for (const [requestId, ask] of [...live.terminalAsks]) {
      if (!which(ask, requestId)) continue;
      live.terminalAsks.delete(requestId);
      if (ask.matchable) {
        live.inferredClosed.add(requestId);
        if (live.inferredClosed.size > MAX_INFERRED_CLOSED) {
          const oldest = live.inferredClosed.values().next().value;
          if (oldest !== undefined) live.inferredClosed.delete(oldest);
        }
      }
      this.record(id, { type: 'permission_resolved', requestId, decision: { behavior: 'deny', message }, decidedBy: 'system' });
      this.deps.audit.record('system', 'permission_inferred_deny', { sessionId: id, requestId, tool: ask.tool, via: 'terminal', reason: message });
    }
  }

  private resumeIfNoAsks(id: string, live: Live): void {
    const status = this.get(id)?.status;
    if (!this.liveHasOpenAsks(live) && (status === 'waiting_user' || status === 'stalled')) this.setStatus(id, 'running');
  }

  /** The first id reported in this attachment wins; a different one later is ignored and audited. */
  private noteExternalSessionId(id: string, live: Live, reported: string | undefined): void {
    if (!reported || !live.adapter.noteExternalSessionId) return;
    if (live.externalSessionId !== undefined) {
      if (reported !== live.externalSessionId) {
        this.deps.audit.record('system', 'external_session_id_mismatch', { sessionId: id, known: live.externalSessionId, reported });
      }
      return;
    }
    live.externalSessionId = reported;
    try {
      live.adapter.noteExternalSessionId(reported);
      this.saveResumeState(id);
    } catch (err) {
      this.internal(err);
    }
  }

  private setStatus(id: string, status: SessionStatus, recordEvent = true): void {
    const current = this.get(id);
    if (!current || current.status === status || isTerminal(current.status)) return;
    const tx = this.deps.transaction ?? (<T>(fn: () => T): T => fn());
    const { stored, info } = tx(() => ({
      stored: recordEvent ? this.persist(id, { type: 'status', status }) : undefined,
      info: this.deps.sessions.updateStatus(id, status, this.now()),
    }));
    if (stored) this.broadcast(stored); // only after the event and row are committed
    this.emitUpdate(info);
    if (isTerminal(status)) {
      const live = this.live.get(id);
      this.detach(id); // detach first so emissions during stop() are ignored
      if (live && status !== 'stopped') this.safeStop(live.adapter, `session ${status}`);
    }
  }

  /** Contain a failed session: record, stop its adapter, mark error. Never throws. */
  private fail(id: string, err: unknown): void {
    const reason = message(err);
    const code = typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
    try {
      if (!this.isTerminalNow(id)) this.record(id, { type: 'error', message: reason, ...(code !== undefined ? { code } : {}) });
    } catch (e) {
      this.internal(e);
    }
    const live = this.live.get(id);
    this.detach(id); // detach first so a synchronous emission during stop() cannot change the outcome
    if (live) this.safeStop(live.adapter, reason);
    try {
      this.setStatus(id, 'error');
    } catch (e) {
      this.internal(e);
      try {
        this.deps.sessions.updateStatus(id, 'error', this.now());
      } catch (e2) {
        this.internal(e2);
      }
    }
    this.detach(id);
  }

  private isTerminalNow(id: string): boolean {
    const info = this.get(id);
    return !info || isTerminal(info.status);
  }

  private safeStop(adapter: SessionAdapter, reason: string): void {
    try {
      adapter.stop(reason).catch((e) => this.internal(e));
    } catch (e) {
      this.internal(e);
    }
  }

  private internal(err: unknown): void {
    try {
      this.deps.onInternalError?.(err);
    } catch {
      // never throw from error handling
    }
  }

  private detach(id: string): void {
    const live = this.live.get(id);
    if (!live) return;
    this.live.delete(id);
    try {
      live.unsubscribe();
    } catch (e) {
      this.internal(e);
    }
  }

  private saveResumeState(id: string): void {
    const live = this.live.get(id);
    if (!live) return;
    const state = live.adapter.resumeState();
    if (state !== undefined && state !== live.lastResumeState) {
      this.deps.sessions.setResumeState(id, state);
      live.lastResumeState = state;
    }
  }

  private persist(id: string, event: SessionEvent): StoredEvent {
    return this.deps.events.append(id, event);
  }

  private broadcast(stored: StoredEvent): void {
    for (const l of this.eventListeners) {
      try {
        l(stored);
      } catch {
        // A faulty listener must never break persistence or other listeners.
      }
    }
  }

  private record(id: string, event: SessionEvent): StoredEvent {
    const stored = this.persist(id, event); // persisted first …
    this.broadcast(stored); // … then broadcast
    return stored;
  }

  private emitUpdate(info: SessionInfo): void {
    for (const l of this.updateListeners) {
      try {
        l(info);
      } catch {
        // see record()
      }
    }
  }

  private requireLive(id: string): Live {
    const live = this.live.get(id);
    if (!live) throw new Error(`session ${id} is not active`);
    return live;
  }

  private mustGet(id: string): SessionInfo {
    const info = this.get(id);
    if (!info) throw new Error(`session ${id} not found`);
    return info;
  }

  private protectedPaths(): readonly string[] {
    return this.deps.protectedPaths ?? [];
  }

  private autonomyFor(projectRoot: string): AutonomyLevel {
    try {
      return this.deps.autonomy?.(projectRoot) ?? 'perguntar';
    } catch (err) {
      this.internal(err);
      return 'perguntar';
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
