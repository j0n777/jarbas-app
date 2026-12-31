import fs from 'node:fs';
import path from 'node:path';
import {
  type BrainErrorReason,
  type BrainEvent,
  type BrainProvider,
  BrainStartError,
  JARBAS_SYSTEM_PROMPT,
  MAX_SYSTEM_PROMPT,
  SYSTEM_PROMPT_FILE,
  type Reflector,
  type Grounder,
  type Summarizer,
} from '@jarbas/brain';
import type { MissionReviewer, SessionOrganizer } from '@jarbas/brain';
import { type AuditActor, type ConversationRepo, type Store } from '@jarbas/core';
import type { BrainSayOrigin, ServerMessage } from '@jarbas/protocol';
import { isSilence, isVoiceOrigin, SILENCE_REFUSED_TEXT, withChannelMarker } from './channel';
import type { BrainCredential } from './mcp-route';

type Logger = (msg: string, extra?: Record<string, unknown>) => void;

/** kv key holding the provider session id of the brain conversation (resumed with `--resume`). */
export const BRAIN_SESSION_KEY = 'brain:session';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Shown (as a non-error `brain_status idle`) when a saved conversation could not be resumed. */
export const NEW_CONVERSATION_NOTICE = 'não foi possível retomar a conversa anterior; seguindo numa nova conversa';
export const BRAIN_DIR_ERROR = 'não foi possível preparar o diretório do cérebro';
/** Failed resume starts (before a verified init, confinement excluded) tolerated before the saved id is dropped. */
const MAX_RESUME_FAILURES = 2;
const NOT_RESUME_FAILURES: ReadonlySet<BrainErrorReason> = new Set(['confinement', 'spawn_failed', 'write_failed']);
const MAX_TEXT = 100_000;
const MAX_DETAIL = 2000;
const MAX_TOOL_NAME = 128;
const TMP_CONFIG = /^mcp\.json\.\d+\.tmp$/;
const TMP_PROMPT = /^system-prompt\.md\.[^/\\]+\.tmp$/;
/** Placeholder in `Instance.origins` for the closing turn: it owns a result in the FIFO but has no origin to answer. */
const CLOSING = 'closing';
type TurnOrigin = BrainSayOrigin | typeof CLOSING;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Where the brain's conversation id is kept between daemon runs. */
export interface BrainSessionStore {
  get(): string | undefined;
  set(id: string): void;
  clear(): void;
}

export function kvBrainSession(store: Store): BrainSessionStore {
  return {
    get: () => {
      const row = store.db.prepare('SELECT value FROM kv WHERE key = ?').get(BRAIN_SESSION_KEY) as { value: string } | undefined;
      return row && UUID.test(row.value) ? row.value : undefined;
    },
    set: (id) => {
      if (!UUID.test(id)) throw new Error('invalid brain session id');
      store.db
        .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(BRAIN_SESSION_KEY, id);
    },
    clear: () => {
      store.db.prepare('DELETE FROM kv WHERE key = ?').run(BRAIN_SESSION_KEY);
    },
  };
}

/**
 * Plan 3M-1: the provider conversation id lives on the open conversation (conversations.brain_session_id). Closing a
 * conversation (rotation) is therefore what makes its provider conversation impossible to resume, atomically.
 */
export function conversationBrainSession(repo: ConversationRepo): BrainSessionStore {
  return {
    get: () => {
      const id = repo.brainSession();
      return id !== undefined && UUID.test(id) ? id : undefined;
    },
    set: (id) => {
      if (!UUID.test(id)) throw new Error('invalid brain session id');
      repo.setBrainSession(id);
    },
    clear: () => repo.clearBrainSession(),
  };
}

export const brainConfigPath = (dataDir: string) => path.join(dataDir, 'brain', 'mcp.json');

/**
 * Best effort: deletes `<dataDir>/brain/mcp.json` and leftover `mcp.json.<pid>.tmp` files (the only files holding a brain
 * token), and the prompt file `system-prompt.md` with its `system-prompt.md.<pid>.tmp` leftovers (it carries the user's Alma).
 */
export function removeBrainConfig(dataDir: string, log: Logger): void {
  const file = brainConfigPath(dataDir);
  const dir = path.dirname(file);
  try {
    fs.rmSync(file, { force: true });
    fs.rmSync(path.join(dir, SYSTEM_PROMPT_FILE), { force: true });
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      // no brain dir (or not a directory): nothing to sweep
    }
    for (const name of names) if (TMP_CONFIG.test(name) || TMP_PROMPT.test(name)) fs.rmSync(path.join(dir, name), { force: true });
  } catch (err) {
    log('could not remove the brain MCP config', { error: errText(err) });
  }
}

/**
 * The user's registered MCP servers as one brain start needs them. `servers` carry the exact entry for the brain's
 * `mcp.json` (the secret values already inside: this object only lives in memory and in that file); `revision` says
 * whether the configuration changed (never holds a value). `permissionPromptTool` is the full name of the card tool.
 */
export interface ExternalLaunch {
  servers: { key: string; entry: Record<string, unknown> }[];
  allowedTools: string[];
  permissionPromptTool: string;
  revision: string;
}

/** `model`: the CLI alias the brain runs on; undefined = the CLI's own default (no `--model`). */
export type CreateBrainProvider = (cfg: {
  workDir: string;
  mcpConfigPath: string;
  systemPrompt: string;
  model?: string;
  /** Only the keys, the allowed tool names and the card tool: never an entry (they hold the secrets). */
  external?: { keys: string[]; allowedTools: string[]; permissionPromptTool: string };
}) => BrainProvider | Promise<BrainProvider>;

/**
 * How jarbasd runs its brain: a provider factory, or why there is none (shown as `cérebro indisponível: <motivo>`).
 * `testOnly` marks the scripted test brain (src/testing): the daemon audits and logs that it is active.
 */
export type BrainSetup =
  | {
      createProvider: CreateBrainProvider;
      testOnly?: 'scripted';
      /** Plan 3S-2: the hand-off summarizer (absent: handoff_summary answers summary_failed). */
      summarize?: Summarizer;
      /** Front 3: the reflection after finished work (same confined `claude -p` core; absent: reflections are `indisponivel`). */
      reflect?: Reflector;
      /** The grounding check of the automatic memory (same confined `claude -p` core, haiku; absent: with no Jev either, no memory is saved on its own). */
      ground?: Grounder;
      /** "Aprovação por missão": the reviewer of a session's command (same confined `claude -p` core, haiku; absent: every request goes to a card). */
      mission?: MissionReviewer;
      /** Session board "com o Claude": the confined call over titles and folder names. */
      organize?: SessionOrganizer;
      /** Fase 4: the commit / PR message drafter (same confined `claude -p` core, haiku; absent: the message is built from the file list). */
      draft?: (excerpt: string, cfg: { workDir: string }) => Promise<string>;
      /** The claude probe saw `--permission-prompt-tool`: registered MCP servers may be loaded. Absent/false: they are not. */
      promptTool?: boolean;
    }
  | { unavailable: string };

export interface BrainHostOptions {
  dataDir: string;
  createProvider: CreateBrainProvider;
  /** Issued at each brain start (which revokes the previous token), revoked when the brain goes away. */
  credential: BrainCredential;
  /** `http://127.0.0.1:<port>/mcp`; read when a brain starts. */
  mcpUrl(): string;
  session: BrainSessionStore;
  /** brain_message / brain_status (the server delivers brain pushes to control clients only). */
  broadcast(msg: ServerMessage): void;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  /** The brain that may have asked for confirmations is gone (or replaced): refuse them. */
  onBrainGone(): void;
  log: Logger;
  /** The system prompt for each start (core + the user's Alma). Default JARBAS_SYSTEM_PROMPT. */
  systemPrompt?(): string;
  /** Prefixed (blank line between) to the first text a fresh, non-resumed brain receives; undefined adds nothing. */
  openingPack?(): string | undefined;
  /**
   * The model for each start (CLI alias; undefined = the CLI's default). Read at every start and before every text: a
   * brain running on another model is restarted (conversation resumed) when it is idle.
   */
  model?(): string | undefined;
  /**
   * A string that changes when the running brain must be replaced for a reason the model alias does not cover (another
   * provider, API model, address or key). Read at every start and before every text, like `model`: an idle brain started
   * under another value is restarted (conversation resumed); one in a turn finishes it first. Absent: never.
   */
  backend?(): string;
  /**
   * The registered MCP servers to load at each start (undefined or empty: only `jarbas`). Read at every start and before every
   * text: an idle brain running another `revision` is restarted (conversation resumed) like it is for a model change.
   */
  external?(): ExternalLaunch | undefined;
  /** The local clock for the channel marker (tests). Default: `new Date()`. */
  now?(): Date;
  /** Context size the provider reported after a turn (rotation trigger). */
  onUsage?(contextTokens: number, model?: string): void;
  /** The brain used a tool (its name only). The server taints the turn on the web search: its results are untrusted. */
  onTool?(name: string): void;
  /**
   * A turn ended (answer, failure, or the brain went away): the per-turn untrusted-content taint is cleared. `info` tells
   * which channel the turn came from (never 'closing': the internal closing turn does not report) and whether it ended
   * normally (idle) rather than in a failure; Front 3's reflection on a finished routine reads it.
   */
  onTurnEnd?(info?: { origin: BrainSayOrigin; ok: boolean }): void;
}

interface Instance {
  provider: BrainProvider;
  off: () => void;
  resumedFrom: string | undefined;
  gone: boolean;
  /** The provider reported a (UUID) session id: its conversation exists. */
  verified: boolean;
  /** User texts (marker included) given to this instance before it was verified: re-sent once if its resume turns out to be gone. */
  unconfirmed: { text: string; origin: BrainSayOrigin; risky: boolean }[];
  /** Origin of each user text whose turn has not ended yet, oldest first: the head is the turn now answering. */
  origins: TurnOrigin[];
  /** Parallel to `origins`: the router flagged that turn as high risk. It lives and dies with its own turn. */
  risks: boolean[];
  /** The turn now answering used a tool (a tool event came since it began): its silence is never honored. */
  toolUsed: boolean;
  /** Set when this instance's failed resume is being replaced by a fresh conversation. */
  recovery?: Promise<void>;
  failureNoted: boolean;
  cleaned?: Promise<void>;
  /** Started without `--resume`: its first text carries the opening pack. */
  fresh: boolean;
  packed: boolean;
  /** Texts handed to the provider whose turn has not ended yet, counted one result (idle) per text. */
  turns: number;
  idleWaiters: (() => void)[];
  /**
   * Set once the closing text is out: sees every event first and returns true for the closing turn's own events
   * (never relayed), false for those of an earlier turn still answering (relayed as usual).
   */
  capture?: (e: BrainEvent) => boolean;
  /** Earlier turns still to answer before the closing turn's own result (undefined: no closing turn). */
  closingPending?: number;
  /** The model this instance was started with. */
  model: string | undefined;
  /** The `backend()` value this instance was started with. */
  backend: string;
  /** The `revision` of the external servers this instance was started with ('' = none). */
  externalRevision: string;
  /**
   * Sentences of a spoken turn already sent as `streamed` pushes, in order, not yet matched to the whole block they
   * belong to (which then goes out carrying `spoken`). Cleared when the turn ends.
   */
  streamed: string[];
}

/**
 * The daemon's single brain. Started on demand by the first `brain_say` (resuming the saved conversation),
 * stopped by `brain_stop` / `brain_reset`, by daemon shutdown, or retired when the provider reports an error —
 * the next `brain_say` then starts a new process that resumes the conversation. Every start issues a fresh brain
 * credential written only to `<dataDir>/brain/mcp.json` (0600, removed when the brain goes away); the token is
 * never logged nor put in argv (the provider gets the file path).
 *
 * Resume failures are decided on the provider's structured `reason`, never on its text:
 * - `exited_before_init` on a resume start: the saved conversation is gone (the CLI exits with "No conversation
 *   found"). The saved id is dropped (audit `brain_session_reset`) and the texts that instance had received are
 *   re-sent once to a fresh conversation, with a non-error notice;
 * - any other failure before a verified init (confinement excluded) on a resume start counts; two in a row drop
 *   the saved id, and the next `brain_say` starts fresh.
 */
export class BrainHost {
  readonly brainDir: string;
  readonly workDir: string;
  readonly mcpConfigPath: string;
  private current: Instance | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;
  private saved: string | undefined;
  private resumeFailures = 0;

  constructor(private readonly opts: BrainHostOptions) {
    this.brainDir = path.join(opts.dataDir, 'brain');
    this.workDir = path.join(this.brainDir, 'work');
    this.mcpConfigPath = brainConfigPath(opts.dataDir);
    // left behind by a crashed daemon: its token is dead (credentials live in memory), but the file must go
    this.removeConfig();
  }

  /**
   * Sends user text to the brain, starting (or resuming) it if needed. The brain gets it behind the daemon's channel
   * marker (`[sistema Jarbas: canal …]`, always the first line); the audit and the stored conversation keep the plain text.
   */
  async say(text: string, origin: BrainSayOrigin = 'typed', opts: { risky?: boolean } = {}): Promise<void> {
    // only the size: the audit is append-only, and a message the user deletes must really be gone (spec 3M §5.3)
    this.opts.audit('user', 'brain_say', { chars: text.length });
    const entry = { text: withChannelMarker(text, origin, this.opts.now?.() ?? new Date()), origin, risky: opts.risky === true };
    const b = await this.serial(async () => {
      await this.restartForModel();
      return this.ensureStarted();
    });
    if (!b.verified) b.unconfirmed.push(entry);
    try {
      await this.deliver(b, entry.text, origin, entry.risky);
    } catch (err) {
      // the recovery re-sends this text (it is in `unconfirmed`) to the fresh conversation
      if (b.recovery) return b.recovery;
      const i = b.unconfirmed.lastIndexOf(entry);
      if (i !== -1) b.unconfirmed.splice(i, 1);
      throw err;
    }
  }

  /**
   * Closing turn (spec 3M §2.2): resumes the saved conversation when no brain runs (never a fresh one: there would be
   * nothing to summarize), waits for a turn in flight, sends `text` and captures that turn's final answer without
   * relaying it. Always stops the brain afterwards, so the next text starts clean. The caller never waits longer than
   * `timeoutMs`, counted from this call (queueing behind other brain work and the resume start included); undefined
   * on timeout, failure, or when there is no conversation.
   */
  closeConversation(text: string, timeoutMs: number): Promise<string | undefined> {
    const deadline = Date.now() + timeoutMs;
    return new Promise<string | undefined>((resolve) => {
      let settled = false;
      const finish = (v: string | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };
      // only for the wait in the queue: once running, every step below is bounded by the deadline itself, and the
      // brain is told to stop before the caller is answered
      const timer = setTimeout(() => finish(undefined), Math.max(0, timeoutMs));
      void this.serial(async () => {
        clearTimeout(timer);
        let summary: string | undefined;
        let b: Instance | undefined;
        try {
          if (!this.closed && Date.now() < deadline && (this.current || this.opts.session.get() !== undefined)) {
            const starting = this.ensureStarted();
            starting.catch(() => {}); // a start still pending at the deadline fails once its brain is retired below
            b = this.current;
            const started = await this.beforeDeadline(starting, deadline);
            if (started) {
              b = started;
              summary = await this.captureTurn(started, text, deadline);
            }
          }
        } catch (err) {
          this.opts.log('closing turn failed', { error: errText(err) });
        }
        // the provider is told to stop (synchronously) before the caller is answered; its exit is awaited in the queue
        const stopping = this.stopCurrent('rotation');
        const cleaning = b?.gone ? this.cleanup(b, 'rotation', 'system') : undefined;
        this.saved = undefined;
        this.resumeFailures = 0;
        this.opts.audit('system', 'brain_closing_turn', { summarized: summary !== undefined });
        finish(summary);
        await stopping;
        await cleaning;
      });
    });
  }

  /** Stops the brain and forgets its conversation without a closing turn (the conversation was deleted). */
  async forget(): Promise<void> {
    await this.serial(async () => {
      await this.stopCurrent('user');
      this.opts.session.clear();
      this.saved = undefined;
      this.resumeFailures = 0;
    });
  }

  /** Hands text to the provider; the first text of a fresh conversation carries the opening pack. */
  private async deliver(b: Instance, text: string, origin: BrainSayOrigin, risky = false): Promise<void> {
    let payload = text;
    if (b.fresh && !b.packed) {
      b.packed = true;
      let pack: string | undefined;
      try {
        pack = this.opts.openingPack?.();
      } catch (err) {
        this.opts.log('could not build the opening pack', { error: errText(err) });
      }
      if (pack) {
        // the channel marker stays the very first line: the pack goes between it and the message
        const nl = text.indexOf('\n');
        payload = nl === -1 ? `${pack}\n\n${text}` : `${text.slice(0, nl)}\n${pack}\n\n${text.slice(nl + 1)}`;
      }
    }
    b.turns++;
    b.origins.push(origin);
    b.risks.push(risky);
    try {
      await b.provider.say(payload);
    } catch (err) {
      b.turns = Math.max(0, b.turns - 1);
      const i = b.origins.lastIndexOf(origin);
      if (i !== -1) {
        b.origins.splice(i, 1);
        b.risks.splice(i, 1);
      }
      throw err;
    }
  }

  /** `p`'s value, or undefined if the deadline comes first. */
  private async beforeDeadline<T>(p: Promise<T>, deadline: number): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), Math.max(0, deadline - Date.now())))),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Waits (bounded) until every text handed to the provider was answered, one result per text. Never guesses: if
   * the provider folded several texts into one result the count never settles and this is false at the deadline
   * (the conversation then closes without a summary, the safe failure of spec 3M §2.2).
   */
  private waitTurns(b: Instance, deadline: number): Promise<boolean> {
    if (b.turns === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const waiter = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const i = b.idleWaiters.indexOf(waiter);
        if (i !== -1) b.idleWaiters.splice(i, 1);
        resolve(false);
      }, Math.max(0, deadline - Date.now()));
      b.idleWaiters.push(waiter);
    });
  }

  /**
   * Waits for the turns in flight, then sends `text` and captures the final answer of the result that follows it:
   * results still owed to earlier texts (`pending`, normally none after the wait) are relayed as usual and neither
   * end the capture nor clear the closing turn's taint.
   */
  private async captureTurn(b: Instance, text: string, deadline: number): Promise<string | undefined> {
    if (!(await this.waitTurns(b, deadline)) || b.gone) return undefined;
    let pending = b.turns;
    // every earlier turn has ended: the closing turn starts clean (its own untrusted reads still taint it)
    if (pending === 0) this.notifyTurnEnd();
    return new Promise<string | undefined>((resolve) => {
      let last: string | undefined;
      let settled = false;
      const done = (v: string | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (b.capture === capture) b.capture = undefined;
        b.closingPending = undefined;
        resolve(v);
      };
      const timer = setTimeout(() => done(undefined), Math.max(0, deadline - Date.now()));
      const capture = (e: BrainEvent): boolean => {
        if (e.type === 'status' && (e.status === 'error' || e.status === 'stopped')) {
          done(undefined);
          return true;
        }
        if (e.type === 'status' && e.status === 'thinking') return true;
        if (pending > 0) {
          if (e.type === 'status' && e.status === 'idle') b.closingPending = --pending;
          return false;
        }
        if (e.type === 'text') {
          if (e.final) done(e.text);
          else last = e.text;
        } else if (e.type === 'status' && e.status === 'idle') {
          done(last);
        }
        return true;
      };
      b.capture = capture;
      b.closingPending = pending;
      b.turns++;
      // the closing turn owns a result in the FIFO like any text: it must never consume a real turn's origin
      b.origins.push(CLOSING);
      b.risks.push(false);
      b.provider.say(text).catch(() => {
        const i = b.origins.lastIndexOf(CLOSING);
        if (i !== -1) {
          b.origins.splice(i, 1);
          b.risks.splice(i, 1);
        }
        done(undefined);
      });
    });
  }

  /** Texts handed to the running brain that have not been answered yet (0 without a brain). */
  pendingTurns(): number {
    return this.current?.turns ?? 0;
  }

  /**
   * A turn the router flagged as high risk is still pending on the running brain. Per turn: it ends with that turn (or when the
   * brain goes away and the turn with it), and a brain that restarts before the turn was delivered does not touch it.
   */
  riskRaised(): boolean {
    return this.current?.risks.some(Boolean) ?? false;
  }

  /** The closing turn itself is running (its output is internal: nothing it does may reach the user). */
  inClosingTurn(): boolean {
    return this.current?.closingPending === 0;
  }

  /**
   * The model setting changed: stops an idle brain running on another model (its conversation stays resumable; the next
   * text starts it again on the new one). A brain in the middle of a turn is left alone: `say` restarts it once idle.
   */
  async modelChanged(): Promise<void> {
    await this.serial(() => this.restartForModel());
  }

  private async restartForModel(): Promise<void> {
    const b = this.current;
    if (!b || b.turns > 0 || b.capture !== undefined) return;
    if (b.externalRevision !== this.externalRevision()) {
      this.opts.log('brain connections changed; restarting');
      await this.stopCurrent('connections_change');
      return;
    }
    if (b.backend !== this.backend()) {
      this.opts.log('brain backend changed; restarting');
      await this.stopCurrent('model_change');
      return;
    }
    if (b.model === this.model()) return;
    this.opts.log('brain model changed; restarting', { from: b.model ?? 'default', to: this.model() ?? 'default' });
    await this.stopCurrent('model_change');
  }

  /** `brain_start_failed` with a short code only (a config error's own code, a start reason, or `error`): never the text. */
  private auditStartFailed(err: unknown): void {
    const own = typeof (err as { code?: unknown } | null)?.code === 'string' ? (err as { code: string }).code : undefined;
    const code = own ?? (err instanceof BrainStartError ? err.reason : undefined) ?? 'error';
    this.opts.audit('system', 'brain_start_failed', { code });
  }

  /** The registered servers changed: stops an idle brain running on the old set (the next text starts it on the new one). */
  async connectionsChanged(): Promise<void> {
    await this.serial(() => this.restartForModel());
  }

  private external(): ExternalLaunch | undefined {
    try {
      const x = this.opts.external?.();
      return x && x.servers.length > 0 ? x : undefined;
    } catch (err) {
      // fail closed: without the connections (never with a half-read set)
      this.opts.log('could not read the registered MCP servers; starting without them', { error: errText(err) });
      return undefined;
    }
  }

  private backend(): string {
    try {
      return this.opts.backend?.() ?? '';
    } catch (err) {
      this.opts.log('could not read the brain backend', { error: errText(err) });
      return '';
    }
  }

  private externalRevision(): string {
    return this.external()?.revision ?? '';
  }

  private model(): string | undefined {
    try {
      return this.opts.model?.();
    } catch (err) {
      this.opts.log('could not read the brain model; using the default', { error: errText(err) });
      return undefined;
    }
  }

  /** Stops the brain (the conversation stays resumable). A no-op when none runs. */
  async stop(): Promise<void> {
    await this.serial(() => this.stopCurrent('user'));
  }

  /** Stops the brain and forgets its conversation: the next `brain_say` starts a new one. */
  async reset(): Promise<void> {
    await this.serial(async () => {
      await this.stopCurrent('user');
      this.opts.session.clear();
      this.saved = undefined;
      this.resumeFailures = 0;
      this.opts.audit('user', 'brain_reset', {});
      this.opts.log('brain conversation reset by the user');
    });
  }

  /** Daemon shutdown: stops the brain for good. */
  async shutdown(): Promise<void> {
    this.closed = true;
    await this.serial(() => this.stopCurrent('shutdown'));
    this.removeConfig();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private async ensureStarted(): Promise<Instance> {
    if (this.closed) throw new Error('o daemon está encerrando');
    if (this.current) return this.current;
    // a new credential replaces the previous one: nothing a previous brain asked may still be confirmed
    this.opts.onBrainGone();
    try {
      this.prepareDirs();
    } catch (err) {
      this.opts.log('could not prepare the brain directory', { error: errText(err) });
      throw new Error(BRAIN_DIR_ERROR);
    }
    const token = this.opts.credential.issue();
    const external = this.external();
    try {
      this.writeConfig(token, external);
    } catch (err) {
      this.opts.credential.revoke();
      this.removeConfig();
      this.opts.log('could not write the brain MCP config (brain directory)', { error: errText(err) });
      throw new Error(BRAIN_DIR_ERROR);
    }
    const resumeId = this.opts.session.get();
    this.saved = resumeId;
    let provider: BrainProvider;
    const model = this.model();
    const backend = this.backend();
    try {
      provider = await this.opts.createProvider({
        workDir: this.workDir,
        mcpConfigPath: this.mcpConfigPath,
        systemPrompt: this.systemPrompt(),
        ...(model !== undefined ? { model } : {}),
        ...(external
          ? { external: { keys: external.servers.map((x) => x.key), allowedTools: external.allowedTools, permissionPromptTool: external.permissionPromptTool } }
          : {}),
      });
    } catch (err) {
      this.opts.credential.revoke();
      this.removeConfig();
      this.auditStartFailed(err);
      throw err;
    }
    const b: Instance = {
      provider,
      off: () => {},
      resumedFrom: resumeId,
      gone: false,
      verified: false,
      unconfirmed: [],
      origins: [],
      risks: [],
      toolUsed: false,
      failureNoted: false,
      fresh: resumeId === undefined,
      packed: false,
      turns: 0,
      idleWaiters: [],
      model,
      backend,
      externalRevision: external?.revision ?? '',
      streamed: [],
    };
    b.off = provider.onEvent((e) => this.onEvent(b, e));
    this.current = b;
    try {
      await provider.start(resumeId !== undefined ? { resumeId } : {});
    } catch (err) {
      // a brain retired while starting (a closing turn past its deadline) failed because it was stopped: not counted
      const goneResume = !b.gone && resumeId !== undefined && err instanceof BrainStartError && err.reason === 'exited_before_init';
      const stopped = b.gone;
      if (!stopped && !goneResume) this.noteResumeFailure(b, err instanceof BrainStartError ? err.reason : undefined);
      this.retire(b);
      await this.cleanup(b, goneResume ? 'resume_failed' : 'start_failed', 'system');
      if (!goneResume && !stopped) this.auditStartFailed(err);
      if (goneResume) {
        // a provider that says the conversation is gone from start() itself (the API brain; the Claude CLI says it with an
        // event): the saved id is dropped and the same text starts a fresh conversation, once (no id left to resume)
        this.resetSession('exited_before_init');
        this.opts.broadcast({ type: 'brain_status', status: 'idle', detail: NEW_CONVERSATION_NOTICE });
        return this.ensureStarted();
      }
      throw err;
    }
    if (b.gone) throw new Error('o cérebro não está rodando');
    this.opts.audit('system', 'brain_start', { resumed: resumeId !== undefined });
    this.opts.log('brain started', { resumed: resumeId !== undefined });
    return b;
  }

  /**
   * The Alma never keeps the brain from starting: a prompt the provider would refuse (e.g. an Alma whose NFKC form
   * grew past the argv bound) or one that cannot be built falls back to the base prompt (audited, never the text).
   */
  private systemPrompt(): string {
    if (!this.opts.systemPrompt) return JARBAS_SYSTEM_PROMPT;
    let prompt: string;
    try {
      prompt = this.opts.systemPrompt();
    } catch (err) {
      this.opts.audit('system', 'brain_system_prompt_invalid', { reason: 'build_failed' });
      this.opts.log('could not build the system prompt; using the base prompt', { error: errText(err) });
      return JARBAS_SYSTEM_PROMPT;
    }
    if (typeof prompt !== 'string' || prompt.length === 0) {
      this.opts.audit('system', 'brain_system_prompt_invalid', { reason: 'empty' });
      this.opts.log('the system prompt builder returned nothing; using the base prompt');
      return JARBAS_SYSTEM_PROMPT;
    }
    if (prompt.length > MAX_SYSTEM_PROMPT) {
      this.opts.audit('system', 'brain_soul_too_long', { chars: prompt.length, max: MAX_SYSTEM_PROMPT });
      this.opts.log('the system prompt with the Alma is too long; using the base prompt', { chars: prompt.length });
      return JARBAS_SYSTEM_PROMPT;
    }
    return prompt;
  }

  private async stopCurrent(reason: 'user' | 'shutdown' | 'rotation' | 'model_change' | 'connections_change'): Promise<void> {
    const b = this.current;
    if (!b) return;
    this.retire(b);
    await this.cleanup(b, reason, reason === 'user' ? 'user' : 'system');
    this.opts.broadcast({ type: 'brain_status', status: 'stopped' });
  }

  private onEvent(b: Instance, e: BrainEvent): void {
    if (b.gone) return;
    this.observeSession(b);
    if (e.type === 'text' && e.streamed === true) {
      this.relayStreamed(b, e.text);
      return;
    }
    const ends = e.type === 'status' && (e.status === 'idle' || e.status === 'error' || e.status === 'stopped');
    if (ends) b.streamed.length = 0;
    const capture = b.capture;
    const own = capture !== undefined && capture(e);
    if (ends) {
      // a result still owed to an earlier text after the closing text went out is relayed below as usual, but it must
      // not clear the taint: only the turn it belongs to may (the closing turn's reads may already have set it)
      if (capture !== undefined && !own) {
        b.turns = Math.max(0, b.turns - 1);
        b.origins.shift();
        b.risks.shift();
        b.toolUsed = false;
      } else this.turnEnded(b, e.status !== 'idle');
    }
    if (own) {
      // the closing turn is internal: its texts, tools, usage and idle/thinking never reach the clients
      if (e.type !== 'status' || e.status === 'idle' || e.status === 'thinking') return;
      // its conversation is gone: nothing to recover into a fresh one (no notice either), the rotation is under way
      if (e.status === 'error' && e.reason === 'exited_before_init' && b.resumedFrom !== undefined && !b.verified) {
        this.resetSession('exited_before_init');
        this.retire(b);
        return;
      }
    }
    if (e.type === 'usage') {
      this.opts.onUsage?.(e.contextTokens, e.model);
      return;
    }
    if (e.type === 'text') {
      this.relayText(b, e.text, e.final);
      return;
    }
    if (e.type === 'tool') {
      // the tool's name only (never its input): shown as "↳ name" in the conversation
      b.toolUsed = true;
      const name = e.name.slice(0, MAX_TOOL_NAME);
      if (name.length > 0) this.opts.broadcast({ type: 'brain_tool', name });
      this.opts.onTool?.(e.name);
      return;
    }
    if (e.type !== 'status') return;
    if (e.status === 'idle' || e.status === 'thinking') {
      this.opts.broadcast({ type: 'brain_status', status: e.status });
      return;
    }
    // error (failed turn, exit, confinement…) or an unexpected stop: this process is retired; the next
    // brain_say starts a new one (resuming the conversation unless it was reset).
    if (e.status === 'error' && e.reason === 'exited_before_init' && b.resumedFrom !== undefined && !b.verified) {
      this.resetSession('exited_before_init');
      this.retire(b);
      b.recovery = this.recover(b);
      b.recovery.catch((err: unknown) => this.opts.log('brain recovery failed', { error: errText(err) }));
      return;
    }
    if (e.status === 'error') this.noteResumeFailure(b, e.reason);
    this.opts.broadcast({
      type: 'brain_status',
      status: e.status,
      ...(e.detail !== undefined ? { detail: e.detail.slice(0, MAX_DETAIL) } : {}),
    });
    this.retire(b);
    void this.serial(() => this.cleanup(b, e.status === 'error' ? 'error' : 'exited', 'system'));
  }

  /**
   * The brain's words to the clients. Only final:true is the turn's answer (to be spoken); partial narration goes out
   * marked final:false. The silence token (spec wiki-e-prompt §4) is honored only for the answer to a spoken turn
   * that used no tool: nothing is spoken, shown or stored (`silent`), and the audit gets a code. For a typed or routine
   * turn, or one that used a tool, it is never honored.
   */
  private relayText(b: Instance, raw: string, final: boolean): void {
    if (!isSilence(raw)) {
      const spoken = this.takeStreamed(b, raw);
      this.opts.broadcast({ type: 'brain_message', text: raw.slice(0, MAX_TEXT), final, ...(spoken > 0 ? { spoken } : {}) });
      return;
    }
    if (!final) return; // a stray token in mid-turn narration is never shown
    const origin = b.origins[0] ?? 'typed';
    // a turn that acted (any tool event) is never silent: what it did or failed to do must be said
    if (origin !== CLOSING && isVoiceOrigin(origin) && !b.toolUsed) {
      this.opts.audit('system', 'brain_silent', { origin });
      this.opts.broadcast({ type: 'brain_message', text: '', final: true, silent: true });
      return;
    }
    this.opts.broadcast({ type: 'brain_message', text: SILENCE_REFUSED_TEXT, final: true });
  }

  /**
   * A sentence of a block still being written, for a SPOKEN turn only (typed and routine turns never speak, and the
   * closing turn is internal): pushed at once as `streamed` so the voice can start; never shown or stored. It is queued
   * until the whole block arrives (see `takeStreamed`).
   */
  private relayStreamed(b: Instance, text: string): void {
    const origin = b.origins[0];
    if (origin === undefined || origin === CLOSING || !isVoiceOrigin(origin) || text.length === 0 || text.length > MAX_TEXT) return;
    b.streamed.push(text);
    this.opts.broadcast({ type: 'brain_message', text, final: false, streamed: true });
  }

  /**
   * How many leading characters of the whole block `raw` were already sent as streamed sentences: the longest run of queued
   * sentences that is exactly the start of `raw` (the queue can hold the sentences of the next block too, when the CLI
   * sends the whole blocks after their deltas). The matched sentences leave the queue; if the first one does not match,
   * nothing was spoken of this block (it is spoken whole: a repeated sentence is better than a lost one).
   */
  private takeStreamed(b: Instance, raw: string): number {
    let n = 0;
    let used = 0;
    while (used < b.streamed.length && raw.startsWith(b.streamed[used]!, n)) n += b.streamed[used++]!.length;
    if (used === 0 && b.streamed.length > 0) this.opts.log('streamed sentences do not match the block; speaking it whole', { queued: b.streamed.length });
    b.streamed.splice(0, used);
    return n;
  }

  private turnEnded(b: Instance, all: boolean): void {
    b.toolUsed = false;
    const origin = b.origins[0];
    if (all) {
      b.origins.length = 0;
      b.risks.length = 0;
    } else {
      b.origins.shift();
      b.risks.shift();
    }
    b.turns = all ? 0 : Math.max(0, b.turns - 1);
    this.notifyTurnEnd(origin !== undefined && origin !== CLOSING ? { origin, ok: !all } : undefined);
    if (b.turns === 0) for (const w of b.idleWaiters.splice(0)) w();
  }

  private notifyTurnEnd(info?: { origin: BrainSayOrigin; ok: boolean }): void {
    try {
      this.opts.onTurnEnd?.(info);
    } catch (err) {
      this.opts.log('turn end handler failed', { error: errText(err) });
    }
  }

  /** Replaces an instance whose saved conversation is gone with a fresh one and re-sends its texts once. */
  private async recover(b: Instance): Promise<void> {
    const fresh = await this.serial(async () => {
      await this.cleanup(b, 'resume_failed', 'system');
      this.opts.broadcast({ type: 'brain_status', status: 'idle', detail: NEW_CONVERSATION_NOTICE });
      return this.ensureStarted();
    });
    for (const entry of b.unconfirmed.splice(0)) {
      if (!fresh.verified) fresh.unconfirmed.push(entry);
      await this.deliver(fresh, entry.text, entry.origin, entry.risky);
    }
  }

  /**
   * A resume start that failed before a verified init: two in a row drop the saved id. Failures that say nothing
   * about the saved conversation (confinement, the process could not be spawned, stdin write failed) never count,
   * and mark the instance so a later unstructured report cannot count it either.
   */
  private noteResumeFailure(b: Instance, reason?: BrainErrorReason): void {
    if (b.failureNoted || b.resumedFrom === undefined || b.verified) return;
    b.failureNoted = true;
    if (reason !== undefined && NOT_RESUME_FAILURES.has(reason)) return;
    this.resumeFailures++;
    if (this.resumeFailures >= MAX_RESUME_FAILURES) this.resetSession('resume_failed_twice');
  }

  private resetSession(reason: 'exited_before_init' | 'resume_failed_twice'): void {
    this.opts.session.clear();
    this.saved = undefined;
    this.resumeFailures = 0;
    this.opts.audit('system', 'brain_session_reset', { reason });
    this.opts.log('brain saved conversation dropped', { reason });
  }

  /** Synchronous part of a brain going away: no more events, no more MCP access, no pending confirmations. */
  private retire(b: Instance): void {
    if (b.gone) return;
    b.gone = true;
    b.off();
    b.capture?.({ type: 'status', status: 'stopped' });
    this.turnEnded(b, true);
    if (this.current === b) this.current = undefined;
    // safe: a replacement is only ever created (and its token issued) after this, in the serial chain
    this.opts.credential.revoke();
    this.opts.onBrainGone();
  }

  /** Stops the process and removes its config; once per instance (one `brain_stop` audit row). */
  private cleanup(b: Instance, reason: string, actor: AuditActor): Promise<void> {
    b.cleaned ??= (async () => {
      try {
        await b.provider.stop();
      } catch (err) {
        this.opts.log('brain stop failed', { error: errText(err) });
      }
      // a replacement started meanwhile owns the file now
      if (this.current === undefined) this.removeConfig();
      this.opts.audit(actor, 'brain_stop', { reason });
      this.opts.log('brain stopped', { reason });
    })();
    return b.cleaned;
  }

  private observeSession(b: Instance): void {
    const sid = b.provider.sessionId();
    if (sid === undefined || !UUID.test(sid)) return;
    if (!b.verified) {
      b.verified = true;
      b.unconfirmed = [];
      this.resumeFailures = 0;
    }
    if (sid === this.saved) return;
    try {
      this.opts.session.set(sid);
      this.saved = sid;
    } catch (err) {
      this.opts.log('could not save the brain session id', { error: errText(err) });
    }
  }

  /** `<dataDir>/brain/` inherits the data dir's user-only ACL (Windows) or is 0700; `work/` is recreated empty. */
  private prepareDirs(): void {
    fs.mkdirSync(this.brainDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(this.brainDir, 0o700);
    fs.rmSync(this.workDir, { recursive: true, force: true });
    fs.mkdirSync(this.workDir, { mode: 0o700 });
  }

  private writeConfig(token: string, external?: ExternalLaunch): void {
    const mcpServers: Record<string, unknown> = { jarbas: { type: 'http', url: this.opts.mcpUrl(), headers: { Authorization: `Bearer ${token}` } } };
    // the registered servers never replace `jarbas`: their keys are prefixed (`ext-`), and an entry named jarbas is dropped
    for (const x of external?.servers ?? []) if (x.key !== 'jarbas') mcpServers[x.key] = x.entry;
    const config = { mcpServers };
    const tmp = `${this.mcpConfigPath}.${process.pid}.tmp`;
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, this.mcpConfigPath);
  }

  private removeConfig(): void {
    removeBrainConfig(this.opts.dataDir, this.opts.log);
  }
}
