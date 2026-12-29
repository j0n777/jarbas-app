import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import path from 'node:path';
import { redact } from '@jarbas/core';
import { killTree as platformKillTree, minimalEnv } from '@jarbas/platform';
import { JARBAS_SYSTEM_PROMPT } from './prompt';
import { type BrainErrorReason, type BrainEvent, type BrainProvider, BrainStartError } from './provider';

export type BrainLogger = (msg: string, extra?: Record<string, unknown>) => void;
export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface ClaudeBrainProviderOptions {
  /** Absolute path to the native `claude` executable (batch shims are refused: no shell is ever used). */
  claudePath: string;
  /** Absolute; the brain's dedicated empty working directory. */
  workDir: string;
  /** Absolute; MCP config holding only the `jarbas` server (with the brain credential). */
  mcpConfigPath: string;
  model?: string;
  /**
   * Passes `--include-partial-messages` and turns the text deltas of the stream into `streamed` text events (one per
   * sentence) so a voice host can speak the first sentence before the message ends. The host must have probed the flag.
   */
  partialMessages?: boolean;
  /** The system prompt (core + wiki index + the user's Alma). Default JARBAS_SYSTEM_PROMPT. */
  systemPrompt?: string;
  /**
   * Absolute; where the prompt is written at every start and handed to the CLI (`--system-prompt-file`). Default:
   * `system-prompt.md` next to `mcpConfigPath` (the brain's private directory). It never holds the brain credential.
   */
  systemPromptPath?: string;
  /** Default: `child_process.spawn`. */
  spawn?: SpawnFn;
  /** Default: `@jarbas/platform` killTree. */
  killTree?: (pid: number) => Promise<void>;
  /** Default: `process.env`. Only the allowlisted subset reaches the child. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Default: no-op (the daemon's stdout carries the `ready` line, so nothing is printed). */
  log?: BrainLogger;
  /** Fail-closed deadline (ms) for the confinement handshake and for the first `system/init`. Default 30 000. */
  verifyTimeoutMs?: number;
  /**
   * User-registered MCP servers loaded next to `jarbas` (their entries are already in `mcpConfigPath`). Absent or empty: the
   * brain is confined to `jarbas` exactly as before. With servers: `keys` are the exact extra server names the handshake
   * accepts, `allowedTools` the full `mcp__<key>__<tool>` names the user marked "sempre permitir", and every other call goes
   * to `permissionPromptTool` (`--permission-prompt-tool`, the host's card) instead of being denied by `--permission-prompts none`.
   */
  external?: { keys: readonly string[]; allowedTools: readonly string[]; permissionPromptTool: string };
  /**
   * The CLI's own read-only web search (`WebSearch`, run on Anthropic's side: no page is fetched from this machine and no
   * URL is chosen by the brain). On: it is the one built-in tool loaded and allowed, so "vai chover hoje?" is answered
   * without a browser. Its results are untrusted text: the host taints the turn on the `tool` event (`WEB_SEARCH_TOOL`).
   */
  webSearch?: boolean;
}

/**
 * Extra variables the brain may inherit, on top of the platform's minimal allowlist. Env-based credentials
 * (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, …) are intentionally NOT passed:
 * the brain runs on the user's own logged-in Claude Code subscription (credentials under CLAUDE_CONFIG_DIR),
 * never on a key that happens to be in the daemon's environment.
 */
export const BRAIN_ENV_ALLOW = [
  'CLAUDE_CONFIG_DIR',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'CLAUDE_CODE_GIT_BASH_PATH',
] as const;

/**
 * Claude Code MCP timeouts (ms). A jarbas tool call may wait for a user confirmation (TTL 4 min), so the
 * per-call limit must exceed it; connecting to the local `/mcp` endpoint should be fast.
 */
export const BRAIN_MCP_TOOL_TIMEOUT_MS = 330_000;
export const BRAIN_MCP_TIMEOUT_MS = 30_000;

export const MAX_STDOUT_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_SAY_CHARS = 100_000;
export const BRAIN_VERIFY_TIMEOUT_MS = 30_000;
export const CONFINEMENT_NOT_CONFIRMED = 'confinamento do cérebro não confirmado';
/** Upper bound of the system prompt (delivered by file: the core prompt, the wiki index and a 2 000-char Alma are far below it). */
export const MAX_SYSTEM_PROMPT = 40_000;
export const SYSTEM_PROMPT_FILE = 'system-prompt.md';
const MAX_STDERR_LINE_BYTES = 64 * 1024;
const STDERR_LOG_CHARS = 2000;
const EXIT_SETTLE_MS = 250;
const STOP_WAIT_MS = 5000;
const MAX_TOOL_NAME = 200;
const JARBAS_TOOL_PREFIX = 'mcp__jarbas__';
/** The only built-in CLI tool the brain may have (opt-in, `webSearch`). */
export const WEB_SEARCH_TOOL = 'WebSearch';
const JARBAS_SERVER = 'jarbas';
/**
 * Built-in helpers Claude Code adds whenever an MCP server is configured. They only list/read MCP *resources* of
 * the configured servers (2.1.287: "Server … does not support resources" unless the server declares the resources
 * capability) — here only `jarbas`, which declares tools only — and they are not in `--allowedTools` with
 * `--permission-prompts none`. Tolerated in `system/init`; anything else (ReadMcpResourceDirTool included) still
 * fails closed.
 */
const MCP_RESOURCE_TOOLS: ReadonlySet<string> = new Set(['ListMcpResourcesTool', 'ReadMcpResourceTool']);
/** `pending` is how the CLI reports the HTTP server while it is still connecting (probed on 2.1.287). */
const OK_SERVER_STATUS = new Set(['connected', 'pending']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;
const RESULT_SUBTYPE = /^[a-z_]{1,64}$/;

/**
 * Fixed PT-BR details for the CLI's API error codes (assistant `error` field; enum read from claude 2.1.287).
 * The raw error text is never relayed.
 */
const NOT_LOGGED_IN = 'Claude não está logado: rode `claude` e use /login';
const USAGE_LIMIT = 'limite de uso do Claude atingido; tente mais tarde';
const OVERLOADED = 'Claude está sobrecarregado ou indisponível; tente de novo em instantes';
const API_ERRORS: Record<string, string> = {
  authentication_failed: NOT_LOGGED_IN,
  oauth_org_not_allowed: NOT_LOGGED_IN,
  cloud_credential_error: NOT_LOGGED_IN,
  rate_limit: USAGE_LIMIT,
  billing_error: USAGE_LIMIT,
  overloaded: OVERLOADED,
  server_error: OVERLOADED,
  account_on_hold: 'a conta do Claude precisa de atenção: abra o `claude` para ver os detalhes',
  verification_required: 'a conta do Claude precisa de verificação: abra o `claude` para ver os detalhes',
  model_not_found: 'modelo do cérebro não encontrado',
};

export interface LineSplitter {
  push(chunk: Buffer): void;
  /** Emits a trailing unterminated line, if any. */
  end(): void;
}

/**
 * Splits a byte stream into lines (LF or CRLF), across arbitrary chunk boundaries (multibyte UTF-8 is
 * safe: 0x0A never occurs inside a sequence). Empty lines are skipped. A line longer than `maxLineBytes`
 * is never buffered whole: it is discarded up to its newline and reported via `onOversize(bytes)`.
 */
export function createLineSplitter(
  onLine: (line: string) => void,
  opts: { maxLineBytes: number; onOversize: (bytes: number) => void },
): LineSplitter {
  let parts: Buffer[] = [];
  let len = 0;
  let dropping = false;
  let dropped = 0;
  const flush = () => {
    const buf = parts.length === 1 ? parts[0]! : Buffer.concat(parts, len);
    parts = [];
    len = 0;
    let line = buf.toString('utf8');
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.length > 0) onLine(line);
  };
  return {
    push(chunk) {
      let start = 0;
      while (start <= chunk.length) {
        const nl = chunk.indexOf(0x0a, start);
        const end = nl === -1 ? chunk.length : nl;
        const piece = chunk.subarray(start, end);
        if (dropping) {
          dropped += piece.length;
        } else if (len + piece.length > opts.maxLineBytes) {
          dropping = true;
          dropped = len + piece.length;
          parts = [];
          len = 0;
        } else if (piece.length > 0) {
          parts.push(piece);
          len += piece.length;
        }
        if (nl === -1) return;
        if (dropping) {
          opts.onOversize(dropped);
          dropping = false;
          dropped = 0;
        } else {
          flush();
        }
        start = nl + 1;
      }
    },
    end() {
      if (dropping) opts.onOversize(dropped);
      else if (len > 0) flush();
      dropping = false;
      dropped = 0;
      parts = [];
      len = 0;
    },
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A sentence end (.!?… plus closing quotes/brackets) needs whitespace after it, so "3.5" or "a.b" never split; a newline also ends one. */
const SENTENCE_END = /(?:[.!?…]+["'”’)\]]*(?=\s)|\n)/g;
/** A streamed sentence has at least this many visible characters ("Dr." or "1." wait for the next sentence). */
export const MIN_STREAM_CHARS = 8;
/** A block longer than this is no longer streamed (the whole block still arrives at its end). */
const MAX_STREAM_BLOCK = 100_000;

/**
 * Index (exclusive) of the end of the first complete sentence of `buf` starting at `from`, or -1. Only a sentence already
 * followed by whitespace counts: the last one waits for more text (or for the whole message).
 */
export function sentenceEnd(buf: string, from: number): number {
  SENTENCE_END.lastIndex = from;
  for (let m = SENTENCE_END.exec(buf); m !== null; m = SENTENCE_END.exec(buf)) {
    const end = m.index + m[0].length;
    const sentence = buf.slice(from, end);
    if (sentence.trim().length >= MIN_STREAM_CHARS && !endsLikeLeadIn(sentence)) return end;
  }
  return -1;
}

/** The reserved lead-in of a spoken confirmation request ("Jarbas pede"), letters only. */
const RESERVED_LEAD = 'jarbaspede';

/**
 * True when `sentence` could end inside the reserved lead-in ("…o Jarbas." | "Pede…"): its last letters (case, accents and
 * punctuation ignored) are the start of "jarbaspede", or hold a letter outside a-z (a look-alike of another script, which the
 * speech's own filter folds). The speech neutralizes the lead-in per text, so such a sentence is never cut off there: it waits
 * and is spoken together with the next one.
 */
export function endsLikeLeadIn(sentence: string): boolean {
  const letters = sentence.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const tail = letters.slice(-RESERVED_LEAD.length);
  if (/[^a-z0-9]/.test(tail)) return true;
  for (let k = tail.length; k > 0; k--) if (RESERVED_LEAD.startsWith(tail.slice(-k))) return true;
  return false;
}

/** A text content block being streamed: what arrived, and how much of it was already emitted as sentences. */
interface StreamBlock {
  text: boolean;
  buf: string;
  sent: number;
}

/**
 * Exactly `jarbas` (connected or still connecting) plus, at most once each, the registered `extra` servers in any status (an
 * external server that fails to start only loses its own tools); any other name fails closed.
 */
const serversOk = (v: unknown, extra: ReadonlySet<string> = NO_KEYS): boolean => {
  if (!Array.isArray(v) || v.length < 1 || v.length > 1 + extra.size) return false;
  const seen = new Set<string>();
  for (const e of v) {
    if (!isObj(e) || typeof e.name !== 'string' || typeof e.status !== 'string' || seen.has(e.name)) return false;
    seen.add(e.name);
    if (e.name === JARBAS_SERVER) {
      if (!OK_SERVER_STATUS.has(e.status)) return false;
    } else if (!extra.has(e.name)) return false;
  }
  return seen.has(JARBAS_SERVER);
};
const NO_KEYS: ReadonlySet<string> = new Set();

/** `name:status` of each MCP server, bounded; never the rest of the entry (its config holds the credential). */
const serverNames = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.slice(0, 20).map((s) => (isObj(s) ? `${String(s.name).slice(0, 64)}:${String(s.status).slice(0, 32)}` : '?'))
    : [];

type State = 'new' | 'running' | 'exited' | 'stopped';
type HandshakeKind = 'initialize' | 'mcp_status';

/**
 * Context tokens of a stream-json `usage` (input + cache creation + cache read). Advisory: a missing/malformed
 * `input_tokens` or a non-finite total gives undefined (never NaN/Infinity); bad cache fields count as 0.
 */
function contextTokens(usage: unknown): number | undefined {
  if (!isObj(usage) || typeof usage.input_tokens !== 'number' || !Number.isFinite(usage.input_tokens)) return undefined;
  const n = (k: string) => {
    const v = usage[k];
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
  };
  const total = Math.round(n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens'));
  return Number.isFinite(total) ? total : undefined;
}

/**
 * The Jarbas brain: the official Claude Code CLI in headless stream-json mode, on the user's own
 * subscription (never `--bare`, never an API key), confined to the jarbas MCP tools.
 *
 * Fail-closed confinement check: right after spawn the provider asks the CLI (`control_request`
 * initialize + mcp_status, answered without any model turn) for its permission mode and MCP servers;
 * user text is queued until both confirm `default` mode and exactly the `jarbas` server. The CLI only
 * emits `system/init` once the first user message arrives (probed on 2.1.287), so that is checked
 * too: every tool must be `mcp__jarbas__*`, the only server `jarbas`, the mode `default`; any output
 * before it, a mismatch, or no answer within `verifyTimeoutMs` → status error + stop().
 *
 * POSIX: the child is spawned `detached` (own process group) so killTree can signal the whole tree.
 * The flip side: if the daemon dies abruptly the group is not killed with it; the brain then exits
 * on its own when its stdin pipe closes (headless `claude -p` ends on stdin EOF).
 */
export class ClaudeBrainProvider implements BrainProvider {
  private readonly opts: ClaudeBrainProviderOptions;
  private readonly spawnFn: SpawnFn;
  private readonly killTreeFn: (pid: number) => Promise<void>;
  private readonly log: BrainLogger;
  private readonly verifyTimeoutMs: number;
  private readonly listeners = new Set<(e: BrainEvent) => void>();
  private state: State = 'new';
  private child: ChildProcess | undefined;
  private sid: string | undefined;
  private stopping = false;
  private failing = false;
  private stopPromise: Promise<void> | undefined;
  private finalized = false;
  private exited = false;
  private outputClosed = false;
  private settleTimer: NodeJS.Timeout | undefined;
  private verifyTimer: NodeJS.Timeout | undefined;
  private resolveDone: () => void = () => {};
  private done: Promise<void> = Promise.resolve();
  private disposers: (() => void)[] = [];
  private splitters: LineSplitter[] = [];
  private readonly handshake = new Map<string, HandshakeKind>();
  /** What the verified handshake reported (logged once it passes). */
  private readonly handshakeSeen: { permissionMode?: string; servers?: string[] } = {};
  private handshakeOk = false;
  private initOk = false;
  /** Tool names of the verified system/init (the only ones reported as `tool` events). */
  private initTools: ReadonlySet<string> | undefined;
  private userSent = false;
  /** User texts accepted before the handshake was verified; written once it is, dropped if it never is. */
  private queue: string[] = [];
  /** Last assistant text of the turn, held back so a copy identical to the result is not emitted twice. */
  private heldText: string | undefined;
  private apiError: string | undefined;
  /** Context size of the turn's latest model call (its assistant `message.usage`); cleared at every result. */
  private lastCallTokens: number | undefined;
  /** Model id the CLI reported (system/init, then assistant messages); only well-formed ids are kept. */
  private seenModel: string | undefined;
  /** Content blocks of the message being streamed, by index (only with `partialMessages`). */
  private readonly streamBlocks = new Map<number, StreamBlock>();

  constructor(opts: ClaudeBrainProviderOptions) {
    if (!path.isAbsolute(opts.claudePath)) throw new Error('claudePath deve ser absoluto');
    if (/\.(cmd|bat)$/i.test(opts.claudePath)) {
      throw new Error('o cérebro exige o executável nativo do claude (não um .cmd/.bat)');
    }
    if (!path.isAbsolute(opts.workDir)) throw new Error('workDir deve ser absoluto');
    if (!path.isAbsolute(opts.mcpConfigPath)) throw new Error('mcpConfigPath deve ser absoluto');
    if (opts.systemPromptPath !== undefined && !path.isAbsolute(opts.systemPromptPath)) throw new Error('systemPromptPath deve ser absoluto');
    if (opts.model !== undefined && !MODEL.test(opts.model)) throw new Error('modelo inválido');
    if (opts.systemPrompt !== undefined && (opts.systemPrompt.length === 0 || opts.systemPrompt.length > MAX_SYSTEM_PROMPT)) {
      throw new Error('prompt do sistema inválido (vazio ou longo demais)');
    }
    this.opts = opts;
    this.spawnFn = opts.spawn ?? nodeSpawn;
    this.killTreeFn = opts.killTree ?? ((pid) => platformKillTree(pid));
    this.verifyTimeoutMs = opts.verifyTimeoutMs ?? BRAIN_VERIFY_TIMEOUT_MS;
    const log = opts.log ?? (() => {});
    this.log = (msg, extra) => {
      try {
        log(msg, extra);
      } catch {
        // a broken logger must never break the brain
      }
    };
  }

  /** Where the system prompt file lives (private to the brain, next to its MCP config). */
  get systemPromptFile(): string {
    return this.opts.systemPromptPath ?? path.join(path.dirname(this.opts.mcpConfigPath), SYSTEM_PROMPT_FILE);
  }

  /** Writes the prompt for this start (tmp + rename, owner only). No fallback: a failure fails the start. */
  private writeSystemPrompt(): void {
    const file = this.systemPromptFile;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.rmSync(tmp, { force: true });
      fs.writeFileSync(tmp, this.opts.systemPrompt ?? JARBAS_SYSTEM_PROMPT, { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  private externalKeys(): ReadonlySet<string> {
    return this.opts.external && this.opts.external.keys.length > 0 ? new Set(this.opts.external.keys) : NO_KEYS;
  }

  /** The exact argv (user text never goes here: it is only written to stdin; the prompt is in a file). */
  buildArgs(resumeId?: string): string[] {
    const ext = this.opts.external && this.opts.external.keys.length > 0 ? this.opts.external : undefined;
    const web = this.opts.webSearch === true;
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--tools', web ? WEB_SEARCH_TOOL : '',
      '--mcp-config', this.opts.mcpConfigPath,
      '--strict-mcp-config',
      '--allowedTools', ['mcp__jarbas__*', ...(web ? [WEB_SEARCH_TOOL] : []), ...(ext?.allowedTools ?? [])].join(','),
      ...(ext
        ? ['--permission-prompts', 'host', '--permission-prompt-tool', ext.permissionPromptTool]
        : ['--permission-prompts', 'none']),
      '--permission-mode', 'default',
      '--disable-slash-commands',
      '--restricted',
      '--settings', JSON.stringify({ disableAllHooks: true }),
      '--system-prompt-file', this.systemPromptFile,
    ];
    if (this.opts.model !== undefined) args.push('--model', this.opts.model);
    if (this.opts.partialMessages === true) args.push('--include-partial-messages');
    if (resumeId !== undefined) args.push('--resume', resumeId);
    return args;
  }

  async start(opts: { resumeId?: string }): Promise<void> {
    if (this.state !== 'new' || this.stopping) throw new Error('o cérebro já foi iniciado');
    const { resumeId } = opts;
    if (resumeId !== undefined && (typeof resumeId !== 'string' || !UUID.test(resumeId))) {
      throw new Error('id de sessão para retomada inválido');
    }
    this.state = 'running';
    this.done = new Promise((r) => {
      this.resolveDone = r;
    });
    const env = {
      ...minimalEnv(this.opts.baseEnv ?? process.env, BRAIN_ENV_ALLOW),
      MCP_TOOL_TIMEOUT: String(BRAIN_MCP_TOOL_TIMEOUT_MS),
      MCP_TIMEOUT: String(BRAIN_MCP_TIMEOUT_MS),
      // claude.ai connectors are never auto-loaded (2.1.287 treats "false"/"0"/"no"/"off" as disabled); the init
      // check still fails closed if any server other than jarbas shows up
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    };
    try {
      this.writeSystemPrompt();
    } catch (err) {
      const detail = 'falha ao gravar o prompt do cérebro';
      this.log('brain: falha ao gravar o prompt do sistema', { error: (err as NodeJS.ErrnoException).code ?? String(err) });
      this.finalize(detail, 'write_failed');
      throw new BrainStartError(detail, 'write_failed', { cause: err });
    }
    let child: ChildProcess;
    try {
      child = this.spawnFn(this.opts.claudePath, this.buildArgs(resumeId), {
        cwd: this.opts.workDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        // POSIX: own process group, so killTree can signal the whole tree (see the class doc)
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      const detail = `falha ao iniciar o claude (${(err as NodeJS.ErrnoException).code ?? 'erro'})`;
      this.log('brain: falha ao iniciar o claude', { error: (err as NodeJS.ErrnoException).code ?? String(err) });
      this.finalize(detail, 'spawn_failed');
      throw new BrainStartError(detail, 'spawn_failed', { cause: err });
    }
    this.child = child;
    this.attach(child);
    if (child.pid === undefined) return; // spawn failed; the 'error' event finalizes
    this.armVerifyTimer('sem resposta ao handshake de confinamento');
    for (const kind of ['initialize', 'mcp_status'] as const) {
      const id = `jarbas-${kind}-${randomBytes(8).toString('hex')}`;
      this.handshake.set(id, kind);
      this.writeLine({ type: 'control_request', request_id: id, request: { subtype: kind } }).catch(() =>
        this.failClosed('falha ao enviar o handshake de confinamento'),
      );
    }
  }

  async say(text: string): Promise<void> {
    if (typeof text !== 'string') throw new Error('texto inválido');
    if (text.length > MAX_SAY_CHARS) throw new Error('texto longo demais para o cérebro');
    this.assertWritable();
    if (!this.handshakeOk) {
      // Never forward user text before the confinement handshake is verified. Accepted now (the caller is not kept
      // waiting on a slow first start); a later failure is reported as a status error and the text is dropped unsent.
      this.queue.push(text);
      return;
    }
    return this.sendUser(text);
  }

  stop(): Promise<void> {
    this.stopPromise ??= this.doStop();
    return this.stopPromise;
  }

  onEvent(l: (e: BrainEvent) => void): () => void {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  sessionId(): string | undefined {
    return this.sid;
  }

  private assertWritable(): void {
    const stdin = this.child?.stdin;
    if (this.state !== 'running' || this.stopping || this.failing || this.exited || !stdin || !stdin.writable) {
      throw new Error('o cérebro não está rodando');
    }
  }

  private writeLine(obj: unknown): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin || !stdin.writable) return Promise.reject(new Error('o cérebro não está rodando'));
    const line = `${JSON.stringify(obj)}\n`;
    return new Promise<void>((resolve, reject) => {
      stdin.write(line, 'utf8', (err) => (err ? reject(err) : resolve()));
    });
  }

  private async sendUser(text: string): Promise<void> {
    this.assertWritable();
    if (!this.userSent) {
      this.userSent = true;
      // the CLI emits system/init only once the first user message arrives
      if (!this.initOk) this.armVerifyTimer('system/init não chegou');
    }
    try {
      await this.writeLine({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
    } catch (err) {
      this.log('brain: falha ao escrever no stdin do claude', { error: (err as Error).message });
      this.emit({ type: 'status', status: 'error', reason: 'write_failed', detail: 'falha ao enviar a mensagem ao cérebro' });
      throw err;
    }
    this.emit({ type: 'status', status: 'thinking' });
  }

  private armVerifyTimer(reason: string): void {
    clearTimeout(this.verifyTimer);
    this.verifyTimer = setTimeout(() => this.failClosed(reason), this.verifyTimeoutMs);
    this.verifyTimer.unref?.();
  }

  /** Queued texts are never sent once the brain fails or stops (the failure itself is a status event). */
  private dropQueue(): void {
    this.queue.length = 0;
  }

  /** Confinement could not be confirmed: report, stop relaying, and kill the brain. */
  private failClosed(reason: string, extra?: Record<string, unknown>): void {
    if (this.failing || this.stopping || this.finalized) return;
    this.failing = true;
    this.outputClosed = true;
    clearTimeout(this.verifyTimer);
    this.log(`brain: ${CONFINEMENT_NOT_CONFIRMED}`, { reason, ...extra });
    this.emit({ type: 'status', status: 'error', reason: 'confinement', detail: CONFINEMENT_NOT_CONFIRMED });
    this.dropQueue();
    this.stop().catch((err) => this.log('brain: falha ao parar após confinamento não confirmado', { error: String(err) }));
  }

  private async doStop(): Promise<void> {
    this.stopping = true;
    this.outputClosed = true;
    clearTimeout(this.verifyTimer);
    this.dropQueue();
    const child = this.child;
    let killError: unknown;
    if (child) {
      try {
        child.stdin?.end();
      } catch {
        // already closed
      }
      if (!this.exited && child.pid !== undefined) {
        try {
          await this.killTreeFn(child.pid);
        } catch (err) {
          killError = err;
          this.log('brain: falha ao encerrar a árvore do processo', { error: String(err) });
        }
      }
      if (!this.finalized) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([this.done, new Promise<void>((r) => (timer = setTimeout(r, STOP_WAIT_MS)))]);
        clearTimeout(timer);
      }
    }
    this.dispose();
    this.state = 'stopped';
    if (killError !== undefined) {
      this.emit({ type: 'status', status: 'error', reason: 'stop_failed', detail: 'falha ao encerrar o cérebro' });
      throw killError;
    }
    this.emit({ type: 'status', status: 'stopped' });
  }

  private attach(child: ChildProcess): void {
    const out = createLineSplitter((l) => this.handleLine(l), {
      maxLineBytes: MAX_STDOUT_LINE_BYTES,
      onOversize: (bytes) => this.log('brain: linha de stdout acima de 4 MiB descartada', { bytes }),
    });
    // stderr is line-buffered so a secret split across chunks is still redacted as a whole
    const err = createLineSplitter(
      (l) => this.log('brain: stderr do claude', { text: redact(l.slice(0, STDERR_LOG_CHARS * 2)).slice(0, STDERR_LOG_CHARS) }),
      {
        maxLineBytes: MAX_STDERR_LINE_BYTES,
        onOversize: (bytes) => this.log('brain: linha de stderr longa descartada', { bytes }),
      },
    );
    this.splitters = [out, err];
    const on = (emitter: NodeJS.EventEmitter | null | undefined, event: string, fn: (...a: never[]) => void) => {
      if (!emitter) return;
      emitter.on(event, fn as (...a: unknown[]) => void);
      this.disposers.push(() => emitter.off(event, fn as (...a: unknown[]) => void));
    };
    const toBuf = (chunk: Buffer | string) => (typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    on(child.stdout, 'data', (chunk: Buffer | string) => out.push(toBuf(chunk)));
    on(child.stderr, 'data', (chunk: Buffer | string) => err.push(toBuf(chunk)));
    on(child.stdin, 'error', (e: Error) => this.log('brain: erro no stdin do claude', { error: e.message }));
    on(child, 'error', (e: NodeJS.ErrnoException) => {
      this.log('brain: erro no processo do claude', { error: e.code ?? e.message });
      if (child.pid === undefined) this.finalize(`falha ao iniciar o claude (${e.code ?? 'erro'})`, 'spawn_failed');
    });
    on(child, 'exit', (code: number | null, signal: NodeJS.Signals | null) => {
      this.exited = true;
      const detail = `o processo do cérebro terminou inesperadamente (código ${code ?? signal ?? '?'})`;
      // let buffered stdout drain ('close'), but never depend on it: a leftover grandchild may hold the pipe
      this.settleTimer = setTimeout(() => this.finalize(detail), EXIT_SETTLE_MS);
      this.settleTimer.unref?.();
      this.disposers.push(() => clearTimeout(this.settleTimer));
      on(child, 'close', () => this.finalize(detail));
    });
    // keep a sink for late errors after the real listeners are disposed (an unhandled 'error' would crash)
    child.on('error', () => {});
    child.stdin?.on('error', () => {});
  }

  /** `reason` defaults to an exit, before or after the verified init. */
  private finalize(detail: string, reason?: BrainErrorReason): void {
    if (this.finalized) return;
    this.finalized = true;
    this.exited = true;
    clearTimeout(this.settleTimer);
    clearTimeout(this.verifyTimer);
    for (const s of this.splitters) s.end(); // trailing output is still handled unless stopping/failing
    this.outputClosed = true;
    if (this.state === 'running') this.state = 'exited';
    this.dropQueue();
    if (!this.stopping && !this.failing) {
      this.emit({ type: 'status', status: 'error', reason: reason ?? (this.initOk ? 'exited' : 'exited_before_init'), detail });
    }
    this.resolveDone();
  }

  private dispose(): void {
    for (const d of this.disposers.splice(0)) d();
  }

  private handleLine(line: string): void {
    if (this.outputClosed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log('brain: linha inválida ignorada', { bytes: line.length });
      return;
    }
    if (!isObj(msg)) {
      this.log('brain: linha inválida ignorada (não é objeto)', { bytes: line.length });
      return;
    }
    switch (msg.type) {
      case 'control_response':
        this.handleControlResponse(msg);
        return;
      case 'control_request':
        this.refuseControlRequest(msg);
        return;
      case 'system':
        if (msg.subtype === 'init') this.handleInit(msg);
        return;
      case 'assistant':
        if (!this.initOk) return this.failClosed('saída do modelo antes do system/init');
        this.handleAssistant(msg);
        return;
      case 'result':
        if (!this.initOk) return this.failClosed('resultado antes do system/init');
        this.handleResult(msg);
        return;
      case 'stream_event':
        if (this.opts.partialMessages === true && this.initOk) this.handleStreamEvent(msg);
        return;
      default:
        return; // unknown types (user echoes, …) are ignored
    }
  }

  /**
   * Only the text deltas of the model's own text blocks matter: they become one `streamed` event per complete sentence.
   * Tool input (input_json_delta), thinking and every other delta are ignored, so they can never reach the speech. Text
   * that opens with `<` (the silence token, markup) is held back until the whole message arrives.
   */
  private handleStreamEvent(msg: Record<string, unknown>): void {
    if (msg.parent_tool_use_id != null) return; // a sub-agent's stream is not the brain's answer
    const ev = msg.event;
    if (!isObj(ev)) return;
    const index = typeof ev.index === 'number' ? ev.index : undefined;
    if (ev.type === 'message_start') {
      this.streamBlocks.clear();
    } else if (ev.type === 'content_block_start' && index !== undefined && isObj(ev.content_block)) {
      this.streamBlocks.set(index, { text: ev.content_block.type === 'text', buf: '', sent: 0 });
      if (typeof ev.content_block.text === 'string') this.streamText(index, ev.content_block.text);
    } else if (ev.type === 'content_block_delta' && index !== undefined && isObj(ev.delta)) {
      if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') this.streamText(index, ev.delta.text);
    }
  }

  private streamText(index: number, delta: string): void {
    const block = this.streamBlocks.get(index);
    if (!block?.text || delta.length === 0 || block.buf.length + delta.length > MAX_STREAM_BLOCK) return;
    block.buf += delta;
    if (block.buf.trimStart().startsWith('<')) return;
    for (let end = sentenceEnd(block.buf, block.sent); end !== -1; end = sentenceEnd(block.buf, block.sent)) {
      const text = block.buf.slice(block.sent, end);
      block.sent = end;
      this.emit({ type: 'text', text, final: false, streamed: true });
    }
  }

  private handleControlResponse(msg: Record<string, unknown>): void {
    const resp = msg.response;
    if (!isObj(resp) || typeof resp.request_id !== 'string') return;
    const kind = this.handshake.get(resp.request_id);
    if (!kind) return;
    this.handshake.delete(resp.request_id);
    // never log the body: mcp_status echoes the server config, including the brain credential header
    if (resp.subtype !== 'success' || !isObj(resp.response)) return this.failClosed(`handshake ${kind} falhou`);
    const body = resp.response;
    if (kind === 'initialize' && body.current_permission_mode !== 'default') {
      return this.failClosed('modo de permissão diferente de default');
    }
    if (kind === 'mcp_status' && !serversOk(body.mcpServers, this.externalKeys())) {
      return this.failClosed('servidores MCP diferentes de "jarbas" e dos registrados', {
        servers: Array.isArray(body.mcpServers) ? body.mcpServers.map((s) => (isObj(s) ? String(s.name) : '?')) : [],
      });
    }
    if (kind === 'initialize') this.handshakeSeen.permissionMode = String(body.current_permission_mode);
    else this.handshakeSeen.servers = serverNames(body.mcpServers);
    if (this.handshake.size > 0 || this.failing) return;
    this.handshakeOk = true;
    clearTimeout(this.verifyTimer);
    // names and statuses only: mcp_status also echoes each server's config (the credential header)
    this.log('brain: handshake verificado', { ...this.handshakeSeen });
    // a failed write already reported write_failed (status error)
    for (const text of this.queue.splice(0)) this.sendUser(text).catch(() => {});
  }

  private refuseControlRequest(msg: Record<string, unknown>): void {
    const id = typeof msg.request_id === 'string' && msg.request_id.length <= 200 ? msg.request_id : undefined;
    const subtype = isObj(msg.request) && typeof msg.request.subtype === 'string' ? msg.request.subtype.slice(0, 64) : '?';
    this.log('brain: pedido de controle do claude recusado', { subtype });
    if (id === undefined) return;
    this.writeLine({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'não suportado pelo Jarbas' } }).catch(
      () => {},
    );
  }

  private handleInit(msg: Record<string, unknown>): void {
    const tools = msg.tools;
    const extra = this.externalKeys();
    const extraPrefixes = [...extra].map((k) => `mcp__${k}__`);
    const toolsOk =
      Array.isArray(tools) &&
      tools.every(
        (t) =>
          typeof t === 'string' &&
          (t.startsWith(JARBAS_TOOL_PREFIX) || MCP_RESOURCE_TOOLS.has(t) || (this.opts.webSearch === true && t === WEB_SEARCH_TOOL) || extraPrefixes.some((p) => t.startsWith(p))),
      );
    if (!toolsOk || !serversOk(msg.mcp_servers, extra) || msg.permissionMode !== 'default') {
      return this.failClosed('system/init fora do confinamento', {
        tools: Array.isArray(tools) ? tools.filter((t) => typeof t === 'string').slice(0, 50) : 'ausente',
        servers: Array.isArray(msg.mcp_servers) ? msg.mcp_servers.map((s) => (isObj(s) ? String(s.name) : '?')) : 'ausente',
        permissionMode: typeof msg.permissionMode === 'string' ? msg.permissionMode : 'ausente',
      });
    }
    this.initOk = true;
    this.noteModel(msg.model);
    this.initTools = new Set(tools as string[]);
    if (this.handshakeOk) clearTimeout(this.verifyTimer);
    this.log('brain: system/init verificado', {
      tools: (tools as string[]).slice(0, 50),
      servers: serverNames(msg.mcp_servers),
      permissionMode: msg.permissionMode,
    });
    if (typeof msg.session_id === 'string' && UUID.test(msg.session_id)) this.sid = msg.session_id;
    else this.log('brain: session_id ausente ou inválido no init');
  }

  private noteModel(model: unknown): void {
    if (typeof model === 'string' && MODEL.test(model)) this.seenModel = model;
  }

  /**
   * The model to size the context window by. The CLI reports the resolved id without the `[1m]` marker, so a configured
   * `[1m]` model keeps it; a configured alias ("opus") is replaced by what the CLI reported.
   */
  private modelForUsage(): string | undefined {
    const configured = this.opts.model;
    if (configured !== undefined && /\[1m\]$/i.test(configured)) return configured;
    return this.seenModel ?? configured;
  }

  private flushHeld(): void {
    if (this.heldText === undefined) return;
    const text = this.heldText;
    this.heldText = undefined;
    this.emit({ type: 'text', text, final: false });
  }

  private handleAssistant(msg: Record<string, unknown>): void {
    if (typeof msg.error === 'string' || msg.is_api_error_message === true) {
      // synthetic API-error message (e.g. "Not logged in"): never relayed, mapped on the result
      this.apiError = typeof msg.error === 'string' ? msg.error : 'unknown';
      return;
    }
    // the context the model saw on this call: result.usage may add up every call of the turn's tool loop
    if (isObj(msg.message)) this.noteModel(msg.message.model);
    const callTokens = isObj(msg.message) ? contextTokens(msg.message.usage) : undefined;
    if (callTokens !== undefined) this.lastCallTokens = callTokens;
    const content = isObj(msg.message) && Array.isArray(msg.message.content) ? msg.message.content : [];
    for (const block of content) {
      if (!isObj(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        this.flushHeld();
        this.heldText = block.text;
      } else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name.length > 0) {
        this.flushHeld();
        // Only tools of the verified init are reported (shown to the user as "↳ name"); anything else is dropped.
        if (this.initTools?.has(block.name)) this.emit({ type: 'tool', name: block.name.slice(0, MAX_TOOL_NAME) });
        else this.log('brain: tool_use fora das ferramentas do init ignorado', { name: block.name.slice(0, MAX_TOOL_NAME) });
      }
    }
  }

  private handleResult(msg: Record<string, unknown>): void {
    const subtype = typeof msg.subtype === 'string' && RESULT_SUBTYPE.test(msg.subtype) ? msg.subtype : undefined;
    const apiError = this.apiError;
    this.apiError = undefined;
    const lastCall = this.lastCallTokens;
    this.lastCallTokens = undefined;
    this.streamBlocks.clear();
    if (msg.is_error === true || subtype !== 'success' || apiError !== undefined) {
      this.flushHeld();
      // never relay the result text of a failed turn: it may carry tokens or raw tool output
      const mapped = apiError !== undefined ? API_ERRORS[apiError] : undefined;
      const code = apiError ?? (subtype && subtype !== 'success' ? subtype : 'desconhecido');
      this.emit({ type: 'status', status: 'error', reason: 'turn_failed', detail: mapped ?? `resposta do cérebro com erro (${code})` });
      return;
    }
    // the last model call's context; result.usage only when no assistant event carried a usable one
    const tokens = lastCall ?? contextTokens(msg.usage);
    const model = this.modelForUsage();
    if (tokens !== undefined) this.emit({ type: 'usage', contextTokens: tokens, ...(model === undefined ? {} : { model }) });
    const result = typeof msg.result === 'string' && msg.result.length > 0 ? msg.result : undefined;
    if (result !== undefined) {
      if (this.heldText !== result) this.flushHeld();
      this.heldText = undefined;
      this.emit({ type: 'text', text: result, final: true });
    } else if (this.heldText !== undefined) {
      const text = this.heldText;
      this.heldText = undefined;
      this.emit({ type: 'text', text, final: true });
    }
    this.emit({ type: 'status', status: 'idle' });
  }

  private emit(e: BrainEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (err) {
        this.log('brain: listener de evento falhou', { error: String(err) });
      }
    }
  }
}
