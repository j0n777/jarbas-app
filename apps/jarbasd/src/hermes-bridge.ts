import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toSpawnCommand } from '@jarbas/adapter-pty';
import { redact, safeCut, stripControl } from '@jarbas/core';
import { killTree, minimalEnv, resolveExecutable } from '@jarbas/platform';
import { BRIDGE_TEXT_MAX, HERMES_PROFILE_ID_RE, HERMES_SESSION_ID_RE } from '@jarbas/protocol';
import { exitDetail, systemCode, waited, withDetail } from './bridge-detail';

/*
 * Hermes Agent bridge (first slice): detect the CLI, list the user's profiles and their recent sessions, and send ONE
 * prompt to a profile, reading the reply. Everything goes through the `hermes` CLI (no shell, minimal environment,
 * timeouts, size caps) — the bridge never reads Hermes' files (auth.json, .env, state.db) and never receives a secret.
 *
 * The CLI calls (Hermes Agent v0.23.0, source read-only at hermes-lab/src; the resume facts re-read on v0.23.2, hermes-agent/hermes_cli):
 *   hermes --version                                   _startup_fast.py:99-108 (global fast path), :203 prints "Hermes Agent v<ver> (<date>)"
 *   hermes profile list                                subcommands/profile.py:14, table printed by profile_cmd.py:104-128 (no --json exists)
 *   hermes --profile NAME sessions list --limit N      subcommands/sessions.py:53-55, table printed by sessions_cmd.py:312-364 (no --json exists)
 *   hermes --profile NAME chat --query-file F -Q --run-budget S
 *       --profile/-p is stripped before argparse (_parser.py:13-16, main.py:477-516, 595-655);
 *       chat -q/--query-file: _parser.py:237-248; --query-file reads UTF-8 text from a file, nothing is shell-interpreted
 *       (main_query_file.py:9-35); -Q/--quiet prints ONLY the final response to stdout and "session_id: …" to stderr
 *       (_parser.py:274-275, cli_single_query.py:183-330); --run-budget is a wall-clock cap (_parser.py:304-310).
 *       NOT `-z/--oneshot`: it auto-bypasses every approval (_parser.py:148-153, oneshot.py:1-8). In `chat -q` a dangerous
 *       command is DENIED by default (approvals.single_query_mode: deny — config_defaults.py:1643-1655, tools/approval.py:1095-1100).
 *   hermes --profile NAME chat --resume SESSION_ID --query-file F -Q --run-budget S      (v0.23.2: continue a session)
 *       `chat` accepts --resume/-r SESSION_ID after the subcommand (_parser.py:280-282; the top-level one is :181). main.py:1380-1383
 *       resolves it as a title or an id (_resolve_session_by_name_or_id) and keeps the raw value when nothing matches — which is why
 *       the bridge only ever passes a value that matches HERMES_SESSION_ID_RE (it can never start with "-").
 *       With -Q the session id is on stderr as "\nsession_id: <id>" (cli_single_query.py:322; :211 for an interrupted turn); the bridge
 *       keeps a 4 KB tail of stderr ONLY to read that one line.
 *       An unknown id: _load_resumed_history_late prints a LOCALIZED "Session not found: <id>" to stderr and returns False
 *       (cli_agent_setup_mixin.py:593-601, locales/*.yaml cli.resume.session_not_found); _init_agent then fails and the process exits
 *       1 (cli_single_query.py:537-543, _single_query_exit_code: "never ran at all ... exit 1"), the same code as a credentials failure.
 *       So there is NO recognisable exit for "unknown session": it stays `failed`.
 */

export const HERMES_MIN_VERSION: readonly [number, number, number] = [0, 23, 0];

export type HermesCode =
  | 'not_installed'
  | 'version_unknown'
  | 'version_old'
  | 'run_failed'
  | 'timeout'
  | 'bad_output'
  | 'invalid_input'
  | 'empty_reply'
  | 'cancelled'
  | 'no_previous_session'
  | 'busy'
  | 'failed';

/** Fixed PT-BR reasons: what the brain reads when the bridge fails (never a path, a stderr line or a message text). */
export const HERMES_REASON: Readonly<Record<HermesCode, string>> = {
  not_installed: 'o Hermes não está instalado neste computador',
  version_unknown: 'não consegui descobrir a versão do Hermes',
  version_old: `o Hermes está desatualizado: é preciso a versão ${HERMES_MIN_VERSION.join('.')} ou mais nova`,
  run_failed: 'não consegui executar o Hermes',
  timeout: 'o Hermes demorou demais para responder',
  bad_output: 'o Hermes respondeu num formato que não reconheço',
  invalid_input: 'perfil ou texto inválido para o Hermes',
  empty_reply: 'o Hermes terminou sem escrever resposta',
  cancelled: 'o envio ao Hermes foi cancelado',
  no_previous_session: 'ainda não há uma conversa anterior com esse perfil do Hermes por aqui',
  busy: 'já há um envio em andamento para esse perfil do Hermes',
  failed: 'o Hermes terminou com erro',
};

/**
 * `detail`: what the bridge itself measured (exit code, seconds, versions, the system's error code). NEVER anything the
 * program printed: this message reaches the screen and the brain.
 */
export class HermesError extends Error {
  constructor(readonly code: HermesCode, detail?: string) {
    super(withDetail(HERMES_REASON[code], detail));
    this.name = 'HermesError';
  }
}

export interface HermesProfile {
  /** The id Hermes accepts in --profile. */
  name: string;
  /** What Hermes prints for it (display name and id), sanitized — untrusted text. */
  label: string;
  model?: string;
}

export interface HermesSession {
  id: string;
  /** Title or preview and age as Hermes prints them, sanitized — untrusted text. */
  label: string;
}

export interface HermesRunOptions {
  timeoutMs: number;
  maxBytes: number;
  env: Record<string, string>;
  cwd: string;
  /** Aborting kills the process tree; the result says `aborted`. */
  signal?: AbortSignal;
}
export interface HermesRunResult {
  code: number | null;
  stdout: string;
  /** The output went past `maxBytes` (the rest was dropped). */
  truncated: boolean;
  timedOut: boolean;
  /** The signal fired and the process was killed. */
  aborted?: boolean;
  /** The last bytes of stderr (at most STDERR_TAIL_BYTES): read ONLY to extract the session id, never returned, logged or audited. */
  stderrTail?: string;
}
export type HermesRunner = (file: string, args: readonly string[], o: HermesRunOptions) => Promise<HermesRunResult>;

export interface HermesBridgeOptions {
  /** Resolves a bare command name to an executable (default: the platform's resolveExecutable). */
  resolve?(name: string): Promise<string | undefined>;
  /** Overrides the lookup entirely (tests: node + a fake script). */
  binary?: { file: string; args?: readonly string[] };
  run?: HermesRunner;
  env?: NodeJS.ProcessEnv;
  /** Where the one-shot query file lives (default os.tmpdir()). */
  tmpDir?: string;
  now?: () => number;
}

export interface HermesStatus {
  file: string;
  version: string;
}

export interface HermesBridge {
  /** The installed CLI and its version; throws HermesError (not_installed / version_unknown / version_old / run_failed). */
  detect(): Promise<HermesStatus>;
  listProfiles(): Promise<HermesProfile[]>;
  listSessions(profile: string, limit: number): Promise<HermesSession[]>;
  /** One prompt, one reply (sanitized and capped), and the session id Hermes reported when it did. */
  ask(profile: string, text: string, opts?: HermesAskOptions): Promise<HermesAskReply>;
}
export interface HermesAskOptions {
  /** An existing session to continue (HERMES_SESSION_ID_RE). Absent: a new session. */
  session?: string;
  timeoutMs?: number;
  /** Aborting kills the process and rejects with `cancelled`. */
  signal?: AbortSignal;
  /**
   * A single answer with no tools at all (the mission review reads text a session wrote): a toolset that holds nothing, one turn, and a
   * session tagged as a tool's, out of the user's list. The profile's own memory still applies.
   */
  judge?: boolean;
}
/** `hermes chat` options of a judge call. `context_engine` is Hermes's own empty toolset (toolsets.py). */
const JUDGE_ARGS = ['-t', 'context_engine', '--max-turns', '1', '--source', 'tool'];
/** The rules, the mission and the command (never cut; see mission-review.ts). */
const JUDGE_TEXT_MAX = 16_000;
export interface HermesAskReply {
  reply: string;
  sessionId?: string;
}

/** The profile id Hermes accepts (main.py:433, hermes_cli/profiles.py PROFILE_ID_RE): never starts with "-". */
export const HERMES_PROFILE_RE = HERMES_PROFILE_ID_RE;
export const HERMES_ASK_TEXT_MAX = BRIDGE_TEXT_MAX;
export const HERMES_REPLY_MAX = 6000;
export const HERMES_ASK_TIMEOUT_MS = 80_000;
export const HERMES_LIST_LIMIT_MAX = 50;
const PROFILES_MAX = 50;
const LABEL_MAX = 80;
const LIST_TIMEOUT_MS = 30_000;
const LIST_MAX_BYTES = 64 * 1024;
const VERSION_TIMEOUT_MS = 20_000;
const VERSION_MAX_BYTES = 16 * 1024;
const REPLY_MAX_BYTES = 256 * 1024;
const DETECT_OK_TTL_MS = 5 * 60_000;
const DETECT_FAIL_TTL_MS = 30_000;
const BUDGET_MARGIN_S = 10;
const STDERR_TAIL_BYTES = 4 * 1024;

const clean = (s: string): string => redact(stripControl(s));
const oneLine = (s: string, max: number): string => safeCut(s.replace(/\s+/g, ' ').trim(), max);

/** `[major, minor, patch]` from the first line `hermes --version` printed ("Hermes Agent v0.23.0 (…)"), or undefined. */
export function parseHermesVersion(stdout: string): readonly [number, number, number] | undefined {
  const first = stripControl(stdout).split('\n').find((l) => l.trim() !== '') ?? '';
  const m = /\bv?(\d{1,4})\.(\d{1,4})\.(\d{1,6})/.exec(first);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function versionAtLeast(v: readonly number[], min: readonly number[] = HERMES_MIN_VERSION): boolean {
  for (let i = 0; i < min.length; i++) {
    if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i]!;
  }
  return true;
}

/**
 * The table of `hermes profile list`. Rows follow the "─" rule and end at the first blank line (warnings come after it).
 * "No profiles found." is an empty list; anything else without the rule is a format this bridge does not know.
 */
export function parseProfiles(stdout: string): HermesProfile[] {
  const lines = clean(stdout).split('\n');
  const rule = lines.findIndex((l) => /^\s*─{3,}/.test(l));
  if (rule < 0) {
    if (lines.some((l) => /no profiles found/i.test(l))) return [];
    throw new HermesError('bad_output');
  }
  const out: HermesProfile[] = [];
  for (const line of lines.slice(rule + 1)) {
    if (line.trim() === '') break;
    const row = /^[ ◆]{2}(\S.*?)\s+(running|stopped)\b/.exec(line);
    if (!row) continue;
    const left = row[1]!;
    // "Display Name (id)  model" — the id in parentheses counts only when a model column follows it
    const shown = /^(.*?)\s*\(([a-z0-9][a-z0-9_-]{0,63})\)\s+(\S.*)$/.exec(left);
    let name: string;
    let label: string;
    let model: string | undefined;
    if (shown) {
      name = shown[2]!;
      label = `${shown[1]!.trim()} (${name})`.trim();
      model = shown[3];
    } else {
      const [first = '', ...rest] = left.split(/\s+/);
      name = first;
      label = first;
      model = rest.join(' ');
    }
    if (!HERMES_PROFILE_RE.test(name)) continue;
    const m = model !== undefined && model !== '' && model !== '—' ? oneLine(model, 40) : undefined;
    out.push({ name, label: oneLine(label, LABEL_MAX), ...(m ? { model: m } : {}) });
    if (out.length >= PROFILES_MAX) break;
  }
  return out;
}

/** The table of `hermes sessions list`: the id is the last column (all four layouts), the rest is the label. */
export function parseSessions(stdout: string, limit: number): HermesSession[] {
  const lines = clean(stdout).split('\n');
  const rule = lines.findIndex((l) => /^\s*─{3,}/.test(l));
  if (rule < 0) {
    if (lines.some((l) => /no sessions found/i.test(l))) return [];
    throw new HermesError('bad_output');
  }
  const out: HermesSession[] = [];
  for (const line of lines.slice(rule + 1)) {
    if (line.trim() === '') break;
    if (/^\s*use --limit/i.test(line)) break;
    const m = /^(.*?)\s+(\S{3,80})\s*$/.exec(line);
    if (!m || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(m[2]!)) continue;
    out.push({ id: m[2]!, label: oneLine(m[1]!, LABEL_MAX) });
    if (out.length >= limit) break;
  }
  return out;
}

/** The id of the line `session_id: <id>` Hermes prints to stderr with -Q (the last one wins); anything else in the tail is ignored. */
export function parseSessionId(stderrTail: string | undefined): string | undefined {
  if (!stderrTail) return undefined;
  let id: string | undefined;
  for (const m of stderrTail.matchAll(/^session_id: (\S+)[ \t]*\r?$/gm)) if (HERMES_SESSION_ID_RE.test(m[1]!)) id = m[1]!;
  return id;
}

/**
 * Spawns without a shell, drains stdout up to `maxBytes`, keeps only a small tail of stderr (it may carry paths; it is only
 * searched for the session id), kills the tree on timeout or abort.
 */
export const defaultHermesRun: HermesRunner = (file, args, o) =>
  new Promise((resolve, reject) => {
    let cmd: { file: string; args: string[] | string };
    try {
      cmd = toSpawnCommand(file, [...args]);
    } catch {
      reject(new HermesError('run_failed'));
      return;
    }
    const opts = {
      env: o.env,
      cwd: o.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    };
    const child =
      typeof cmd.args === 'string' ? spawn(cmd.file, [cmd.args], { ...opts, windowsVerbatimArguments: true }) : spawn(cmd.file, cmd.args, opts);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let aborted = false;
    let tail = Buffer.alloc(0);
    const abort = () => {
      aborted = true;
      if (child.pid !== undefined) void killTree(child.pid).catch(() => {});
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) void killTree(child.pid).catch(() => {});
    }, o.timeoutMs);
    timer.unref();
    child.stdout.on('data', (b: Buffer) => {
      const room = o.maxBytes - bytes;
      if (room <= 0) {
        truncated = true;
        return;
      }
      chunks.push(b.length > room ? b.subarray(0, room) : b);
      bytes += Math.min(b.length, room);
      if (b.length > room) truncated = true;
    });
    child.stderr.on('data', (b: Buffer) => {
      tail = Buffer.concat([tail, b]);
      if (tail.length > STDERR_TAIL_BYTES) tail = tail.subarray(tail.length - STDERR_TAIL_BYTES);
    });
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', abort);
      fn();
    };
    if (o.signal?.aborted) abort();
    else o.signal?.addEventListener('abort', abort, { once: true });
    child.once('error', (e) => done(() => reject(new HermesError('run_failed', systemCode(e)))));
    child.once('close', (code) => done(() => resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), truncated, timedOut, aborted, stderrTail: tail.toString('utf8') })));
  });

export function createHermesBridge(o: HermesBridgeOptions = {}): HermesBridge {
  const env = o.env ?? process.env;
  const run = o.run ?? defaultHermesRun;
  const resolve = o.resolve ?? ((name: string) => resolveExecutable(name, env));
  const now = o.now ?? Date.now;
  const tmpRoot = o.tmpDir ?? os.tmpdir();
  // a neutral working folder: Hermes loads AGENTS.md and scopes sessions by the working directory
  const cwd = os.tmpdir();
  // Hermes reads its own credentials from its home; nothing secret is passed along. UTF-8 both ways (accents in PT-BR).
  const childEnv = (): Record<string, string> => ({
    ...minimalEnv(env, ['HERMES_HOME']),
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    NO_COLOR: '1',
  });
  const prefix = o.binary?.args ?? [];

  let cache: { at: number; ttl: number; value: HermesStatus | HermesError } | undefined;

  const locate = async (): Promise<string> => {
    if (o.binary) return o.binary.file;
    let file: string | undefined;
    try {
      file = await resolve('hermes');
    } catch {
      file = undefined;
    }
    if (!file && env.LOCALAPPDATA) {
      // the installer's own folder when it is not on PATH (existence check only; nothing in it is read)
      const known = path.join(env.LOCALAPPDATA, 'hermes', 'bin', 'hermes.exe');
      try {
        if (fs.statSync(known).isFile()) file = known;
      } catch {
        file = undefined;
      }
    }
    if (!file) throw new HermesError('not_installed');
    return file;
  };

  const detect = async (): Promise<HermesStatus> => {
    if (cache && now() - cache.at < cache.ttl) {
      if (cache.value instanceof HermesError) throw cache.value;
      return cache.value;
    }
    try {
      const file = await locate();
      let r: HermesRunResult;
      try {
        r = await run(file, [...prefix, '--version'], { timeoutMs: VERSION_TIMEOUT_MS, maxBytes: VERSION_MAX_BYTES, env: childEnv(), cwd });
      } catch (err) {
        throw err instanceof HermesError ? err : new HermesError('run_failed', systemCode(err));
      }
      if (r.timedOut) throw new HermesError('timeout', waited(VERSION_TIMEOUT_MS));
      if (r.code !== 0) throw new HermesError('run_failed', exitDetail(r.code));
      const v = parseHermesVersion(r.stdout);
      if (!v) throw new HermesError('version_unknown');
      if (!versionAtLeast(v)) throw new HermesError('version_old', `a instalada é a ${v.join('.')}`);
      const status = { file, version: v.join('.') };
      cache = { at: now(), ttl: DETECT_OK_TTL_MS, value: status };
      return status;
    } catch (err) {
      const e = err instanceof HermesError ? err : new HermesError('run_failed');
      cache = { at: now(), ttl: DETECT_FAIL_TTL_MS, value: e };
      throw e;
    }
  };

  const call = async (args: readonly string[], opts: { timeoutMs: number; maxBytes: number; signal?: AbortSignal }): Promise<HermesRunResult> => {
    const { file } = await detect();
    let r: HermesRunResult;
    try {
      r = await run(file, [...prefix, ...args], { ...opts, env: childEnv(), cwd });
    } catch (err) {
      throw err instanceof HermesError ? err : new HermesError('run_failed', systemCode(err));
    }
    if (r.aborted) throw new HermesError('cancelled');
    if (r.timedOut) throw new HermesError('timeout', waited(opts.timeoutMs));
    return r;
  };

  return {
    detect,

    listProfiles: async () => {
      const r = await call(['profile', 'list'], { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES });
      if (r.code !== 0) throw new HermesError('failed', exitDetail(r.code));
      return parseProfiles(r.stdout);
    },

    listSessions: async (profile, limit) => {
      if (!HERMES_PROFILE_RE.test(profile)) throw new HermesError('invalid_input');
      const n = Math.max(1, Math.min(HERMES_LIST_LIMIT_MAX, Math.trunc(limit) || 1));
      const r = await call(['--profile', profile, 'sessions', 'list', '--limit', String(n)], { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES });
      if (r.code !== 0) throw new HermesError('failed', exitDetail(r.code));
      return parseSessions(r.stdout, n);
    },

    ask: async (profile, text, opts = {}) => {
      const timeoutMs = opts.timeoutMs ?? HERMES_ASK_TIMEOUT_MS;
      const body = stripControl(text).trim();
      if (!HERMES_PROFILE_RE.test(profile) || body === '' || body.length > (opts.judge ? JUDGE_TEXT_MAX : HERMES_ASK_TEXT_MAX)) throw new HermesError('invalid_input');
      if (opts.session !== undefined && !HERMES_SESSION_ID_RE.test(opts.session)) throw new HermesError('invalid_input');
      if (opts.signal?.aborted) throw new HermesError('cancelled');
      await detect();
      if (opts.signal?.aborted) throw new HermesError('cancelled');
      // the text travels in a private file (--query-file): never on a command line, never through a shell, UTF-8 exact
      const dir = fs.mkdtempSync(path.join(tmpRoot, 'jarbas-hermes-'));
      try {
        const file = path.join(dir, 'query.txt');
        fs.writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 });
        const budget = Math.max(5, Math.floor(timeoutMs / 1000) - BUDGET_MARGIN_S);
        const resume = opts.session !== undefined ? ['--resume', opts.session] : [];
        const r = await call(['--profile', profile, 'chat', ...(opts.judge ? JUDGE_ARGS : resume), '--query-file', file, '-Q', '--run-budget', String(budget)], {
          timeoutMs,
          maxBytes: REPLY_MAX_BYTES,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        if (r.code !== 0) throw new HermesError('failed', exitDetail(r.code));
        const text = clean(r.stdout).trim();
        if (text === '') throw new HermesError('empty_reply');
        const reply = text.length > HERMES_REPLY_MAX || r.truncated ? `${safeCut(text, HERMES_REPLY_MAX)}\n[resposta cortada]` : text;
        const sessionId = parseSessionId(r.stderrTail);
        return { reply, ...(sessionId ? { sessionId } : {}) };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
