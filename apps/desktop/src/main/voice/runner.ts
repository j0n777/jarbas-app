import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type SpawnFn = typeof spawn;

/**
 * A child exactly as main builds it: absolute command, argv fixed in code. `cwd` names the engine's run directory,
 * `<dataDir>/voice/run/<engine>` (see runDirOf): the child itself runs in a FRESH EMPTY subdirectory created there
 * immediately before every spawn (also every restart) and removed after it exits — so nothing planted in the voice root
 * or a previous run's directory is in the Windows DLL search order through the current directory.
 */
export interface ProcSpec {
  command: string;
  args: readonly string[];
  cwd: string;
  extraEnv?: Record<string, string>;
  /** More directories whose PATH entries are dropped (the voice dir and the data dir always are). */
  pathDeny?: readonly string[];
}

const RUN = 'run';
const ENGINE_NAME = /^[a-z0-9-]{1,40}$/;

/** `<voiceDir>/run/<engine>`: the base of the fresh per-spawn working directories of one engine. */
export function runDirOf(voiceDir: string, engine: string): string {
  if (!ENGINE_NAME.test(engine)) throw new Error(`nome de motor inválido: ${engine}`);
  return path.join(voiceDir, RUN, engine);
}

/** The voice dir of a run directory, or a throw: a spec whose cwd is not `<voiceDir>/run/<engine>` never spawns. */
function voiceDirOfRun(runDir: string): string {
  const abs = path.resolve(runDir);
  if (!ENGINE_NAME.test(path.basename(abs)) || path.basename(path.dirname(abs)) !== RUN) {
    throw new Error(`diretório de trabalho fora de <voice>/run/<motor>: ${runDir}`);
  }
  return path.dirname(path.dirname(abs));
}

const isJarbas = (k: string) => k.toUpperCase().startsWith('JARBAS_');

/** Windows: only what a native console program needs to start (names compared case-insensitively). */
const ALLOW_WIN: readonly string[] = ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP'];
const ALLOW_POSIX: readonly string[] = ['PATH', 'HOME', 'LANG'];
/**
 * CUDA variables passed to the engines: none. The cuBLAS build of whisper.cpp ships cudart/cublas next to
 * whisper-cli.exe and the driver (nvcuda.dll) is loaded from System32, so CUDA_PATH & co. are not needed — and
 * CUDA_VISIBLE_DEVICES-style knobs are not ours to forward. Listed here so adding one is an explicit decision.
 */
export const CUDA_ENV: readonly string[] = [];

export interface ChildEnvOptions {
  osName?: NodeJS.Platform;
  /** PATH entries inside any of these directories are dropped. */
  pathDeny?: readonly string[];
  /** Resolves links before the inside-dir check (default fs.realpathSync.native); undefined drops the entry. */
  realpath?(p: string): string | undefined;
  /** More variable names to pass (Plan 3B.1: "Preparar ambiente" needs LOCALAPPDATA & co.). Never JARBAS_*. */
  allow?: readonly string[];
}

const DRIVE_ABS = /^[A-Za-z]:[\\/]/;

const defaultRealpath = (p: string): string | undefined => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
};

function insideOrSame(osName: NodeJS.Platform, parent: string, child: string): boolean {
  const win = osName === 'win32';
  const pm = win ? path.win32 : path.posix;
  const fold = (p: string) => (win ? p.toLowerCase() : p);
  const rel = pm.relative(fold(pm.resolve(parent)), fold(pm.resolve(child)));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${pm.sep}`) && !pm.isAbsolute(rel));
}

/**
 * Only absolute entries (drive-absolute on Windows: no UNC, no root-relative, no quotes) that resolve (realpath: a
 * link into the data dir is judged by where it points; an entry that does not resolve is dropped) outside the denied
 * dirs (compared both as given and resolved). The kept entry is the resolved path.
 */
function sanitizePath(value: string, osName: NodeJS.Platform, deny: readonly string[], realpath: (p: string) => string | undefined): string {
  const win = osName === 'win32';
  const sep = win ? ';' : ':';
  const abs = (p: string) => (win ? DRIVE_ABS.test(p) : p.startsWith('/'));
  const denied = deny.filter(abs).flatMap((d) => {
    const r = realpath(d);
    return r && r !== d ? [d, r] : [d];
  });
  const kept: string[] = [];
  for (const e of value.split(sep)) {
    if (e.length === 0 || !abs(e)) continue;
    const real = realpath(e);
    if (real === undefined || !abs(real)) continue;
    if (denied.some((d) => insideOrSame(osName, d, e) || insideOrSame(osName, d, real))) continue;
    kept.push(real);
  }
  return kept.join(sep);
}

/**
 * The child's whole environment (spec §5): PATH (sanitized), SystemRoot/TEMP/TMP on Windows, HOME/LANG on POSIX, plus
 * fixed extras from code. Never JARBAS_* (hook token, test switches) — an extra JARBAS_* is a programming error.
 */
export function childEnv(source: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}, o: ChildEnvOptions = {}): Record<string, string> {
  for (const k of Object.keys(extra)) if (isJarbas(k)) throw new Error(`variável ${k} não pode ir para um motor de voz (JARBAS_*)`);
  const osName = o.osName ?? process.platform;
  const win = osName === 'win32';
  for (const k of o.allow ?? []) if (isJarbas(k)) throw new Error(`variável ${k} não pode ir para um processo filho (JARBAS_*)`);
  const allow = [...(win ? ALLOW_WIN : ALLOW_POSIX), ...(o.allow ?? []).map((k) => (win ? k.toUpperCase() : k))];
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || isJarbas(k)) continue;
    const norm = win ? k.toUpperCase() : k;
    if (!allow.includes(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out[k] = norm === 'PATH' ? sanitizePath(v, osName, o.pathDeny ?? [], o.realpath ?? defaultRealpath) : v;
  }
  return { ...out, ...extra };
}

/** Every live voice child (killed when the app quits). */
const LIVE = new Set<ChildProcess>();
/** Children whose whole process tree goes on kill (the wake-word trainer starts its own Python children). */
const TREES = new Set<ChildProcess>();
/** Persistent children to halt (no restart) when the app quits. */
const HALTS = new Set<() => void>();
/** Set by killAllChildren: after the app starts quitting, no voice child is ever spawned again. */
let quitting = false;

const hardKill = (c: ChildProcess) => {
  try {
    c.kill('SIGKILL');
  } catch {
    // already gone
  }
};

/** App quit (`will-quit` / process exit): synchronous SIGKILL of every voice child; no restart or spawn afterwards. */
export function killAllChildren(): void {
  quitting = true;
  for (const halt of [...HALTS]) halt();
  for (const c of LIVE) (TREES.has(c) ? killChildTree : hardKill)(c);
  LIVE.clear();
  TREES.clear();
}

/** Tests: how many voice children are alive. */
export const liveChildCount = (): number => LIVE.size;

/**
 * Kills a child and every process it started (Windows: `taskkill /T /F` from System32, no shell; elsewhere the child
 * itself — Linux/macOS retraining is not validated, see the 3B.1 deferred list).
 */
export function killChildTree(c: ChildProcess): void {
  if (process.platform === 'win32' && c.pid !== undefined && c.exitCode === null) {
    try {
      const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      spawnSync(taskkill, ['/PID', String(c.pid), '/T', '/F'], {
        cwd: path.dirname(taskkill),
        env: childEnv(process.env, {}, {}),
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
        timeout: 5000,
      });
    } catch {
      // the hard kill below still runs
    }
  }
  hardKill(c);
}

/** A child with a FIXED working directory chosen by main (the wake-word trainer: tools/wakeword) — not a run dir. */
export interface FixedSpec {
  command: string;
  args: readonly string[];
  cwd: string;
  extraEnv?: Record<string, string>;
  /** childEnv's `allow`. */
  allowEnv?: readonly string[];
  /** PATH entries inside these are dropped. */
  pathDeny?: readonly string[];
}

/** The ONE place a voice child is spawned: argv as an array, never a shell, hidden window, stdout/stderr piped. */
function isolatedSpawn(spawnFn: SpawnFn, command: string, args: readonly string[], cwd: string, env: Record<string, string>, stdin: 'pipe' | 'ignore'): ChildProcess {
  return spawnFn(command, [...args], { cwd, env, shell: false, windowsHide: true, stdio: [stdin, 'pipe', 'pipe'] });
}

/**
 * Same isolation as the engines (spec 3B §5, 3B.1 §4): absolute command and cwd, argv as an array, `shell:false`,
 * `childEnv` (never JARBAS_*), no stdin, hidden window; tracked so the app's quit kills its whole tree.
 */
export function spawnFixed(spec: FixedSpec, spawnFn: SpawnFn = spawn): ChildProcess {
  if (quitting) throw new Error('o app está fechando');
  if (!path.isAbsolute(spec.command) || !path.isAbsolute(spec.cwd)) throw new Error('comando e pasta de trabalho precisam ser caminhos absolutos');
  const env = childEnv(process.env, spec.extraEnv ?? {}, { pathDeny: spec.pathDeny ?? [], allow: spec.allowEnv ?? [] });
  const child = isolatedSpawn(spawnFn, spec.command, spec.args, spec.cwd, env, 'ignore');
  LIVE.add(child);
  TREES.add(child);
  const forget = () => {
    LIVE.delete(child);
    TREES.delete(child);
  };
  child.once('exit', forget);
  child.once('error', forget);
  return child;
}

function launch(spec: ProcSpec, spawnFn: SpawnFn): ChildProcess {
  if (quitting) throw new Error('o app está fechando');
  const voiceDir = voiceDirOfRun(spec.cwd);
  const deny = [voiceDir, path.dirname(voiceDir), ...(spec.pathDeny ?? [])];
  // a fresh, empty working directory for this spawn only (mkdtemp: it did not exist before)
  fs.mkdirSync(spec.cwd, { recursive: true });
  const cwd = fs.mkdtempSync(path.join(spec.cwd, 'c-'));
  const cleanup = () => {
    void fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  };
  let child: ChildProcess;
  try {
    child = isolatedSpawn(spawnFn, spec.command, spec.args, cwd, childEnv(process.env, spec.extraEnv, { pathDeny: deny }), 'pipe');
  } catch (e) {
    cleanup();
    throw e;
  }
  LIVE.add(child);
  child.once('exit', () => {
    LIVE.delete(child);
    cleanup();
  });
  child.once('error', () => {
    LIVE.delete(child);
    cleanup();
  });
  return child;
}

export type RunError = 'timeout' | 'output_overflow' | 'aborted' | 'spawn_failed';

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Output went over a cap (the child was killed). */
  truncated: boolean;
  /** Why the call did not finish on its own. */
  error?: RunError;
}

/** After a SIGKILL, give up waiting for `close` after this long (a pipe held open elsewhere). */
const CLOSE_GRACE_MS = 5000;

/**
 * One call (whisper-cli, tar): stdin in, stdout/stderr capped in bytes — beyond a cap the child is killed and the call
 * reports `output_overflow` — killed at `timeoutMs` or on abort.
 */
export function runOnce(
  spec: ProcSpec,
  o: { stdin?: Uint8Array; timeoutMs: number; maxStdout?: number; maxStderr?: number; signal?: AbortSignal; spawnFn?: SpawnFn },
): Promise<RunResult> {
  const maxOut = o.maxStdout ?? 1024 * 1024;
  const maxErr = o.maxStderr ?? 64 * 1024;
  if (o.signal?.aborted) return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: false, truncated: false, error: 'aborted' });
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = launch(spec, o.spawnFn ?? spawn);
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: e instanceof Error ? e.message : String(e), timedOut: false, truncated: false, error: 'spawn_failed' });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let error: RunError | undefined;
    let done = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const kill = (why: RunError) => {
      error ??= why;
      hardKill(child);
      grace ??= setTimeout(() => finish(null), CLOSE_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill('timeout');
    }, o.timeoutMs);
    const onAbort = () => kill('aborted');
    o.signal?.addEventListener('abort', onAbort, { once: true });
    const take = (into: Buffer[], used: number, max: number, d: Buffer): number => {
      if (used + d.length <= max) {
        into.push(d);
        return used + d.length;
      }
      if (max > used) into.push(d.subarray(0, max - used));
      truncated = true;
      kill('output_overflow');
      return max;
    };
    child.stdout?.on('data', (d: Buffer) => {
      if (!truncated) outBytes = take(out, outBytes, maxOut, Buffer.from(d));
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (!truncated) errBytes = take(err, errBytes, maxErr, Buffer.from(d));
    });
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      o.signal?.removeEventListener('abort', onAbort);
      const r: RunResult = { code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut, truncated };
      if (error) r.error = error;
      resolve(r);
    };
    child.once('error', (e) => {
      err.push(Buffer.from(e.message));
      error ??= 'spawn_failed';
      finish(null);
    });
    child.once('close', (code: number | null) => finish(code));
    child.stdin?.on('error', () => {
      // the child may exit before reading everything (crash tests)
    });
    child.stdin?.end(o.stdin ? Buffer.from(o.stdin.buffer, o.stdin.byteOffset, o.stdin.byteLength) : undefined);
  });
}

/** Restart delays after a crash (spec §6): 1 s, 3 s, 9 s; then `gave_up` until restart(). */
export const RESTART_BACKOFF_MS: readonly number[] = [1000, 3000, 9000];
/** A child that ran this long without crashing starts the backoff from 1 s again. */
export const HEALTHY_UPTIME_MS = 60_000;

/** `hung`: the owner found the child alive but unresponsive (Piper: a written line produced no audio) and killed it. */
export type CrashReason = 'exit' | 'output_overflow' | 'spawn_failed' | 'hung';
export type PersistentState = 'idle' | 'running' | 'backoff' | 'gave_up' | 'stopped';

export interface PersistentOptions {
  onStdout(chunk: Buffer): void;
  onStderr?(text: string): void;
  onStart?(): void;
  onCrash?(attempt: number, reason: CrashReason): void;
  onGaveUp?(): void;
  spawnFn?: SpawnFn;
  schedule?(fn: () => void, ms: number): () => void;
  /** Clock for the healthy-uptime reset (default Date.now). */
  now?(): number;
  /** stdout allowed for one write() (one sentence) before the child is killed as output_overflow (default 16 MiB). */
  maxStdoutPerWrite?: number;
  /** stderr allowed per incarnation (default 64 KiB). */
  maxStderr?: number;
}

const defaultSchedule = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

/**
 * A long-lived child (piper): restarted on crash with RESTART_BACKOFF_MS, at most 3 times in a row, then `gave_up`.
 * A crash after HEALTHY_UPTIME_MS of uptime counts as the first again.
 */
export class PersistentChild {
  readonly #spec: ProcSpec;
  readonly #o: PersistentOptions;
  #child: ChildProcess | undefined;
  #crashes = 0;
  #startedAt = 0;
  #stopping = false;
  #state: PersistentState = 'idle';
  #outSinceWrite = 0;
  /** Kills the live child with a given crash reason (set by start for that incarnation). */
  #kill: ((reason: CrashReason) => void) | undefined;
  #cancelRestart: (() => void) | undefined;
  readonly #halt = () => {
    this.#stopping = true;
    this.#cancelRestart?.();
    this.#cancelRestart = undefined;
    this.#child = undefined;
    this.#state = 'stopped';
    HALTS.delete(this.#halt);
  };

  constructor(spec: ProcSpec, o: PersistentOptions) {
    this.#spec = spec;
    this.#o = o;
  }

  get running(): boolean {
    return this.#child !== undefined;
  }

  get state(): PersistentState {
    return this.#state;
  }

  /** The live child's pid (tests, diagnostics). */
  get pid(): number | undefined {
    return this.#child?.pid;
  }

  start(): void {
    if (this.#child) return;
    if (quitting) {
      this.#halt();
      return;
    }
    this.#stopping = false;
    HALTS.add(this.#halt);
    let child: ChildProcess;
    try {
      child = launch(this.#spec, this.#o.spawnFn ?? spawn);
    } catch {
      this.#onExit(undefined, 'spawn_failed');
      return;
    }
    this.#child = child;
    this.#state = 'running';
    this.#startedAt = (this.#o.now ?? Date.now)();
    this.#outSinceWrite = 0;
    let reason: CrashReason = 'exit';
    let errBytes = 0;
    const maxOut = this.#o.maxStdoutPerWrite ?? 16 * 1024 * 1024;
    const maxErr = this.#o.maxStderr ?? 64 * 1024;
    const overflow = () => {
      if (reason === 'output_overflow') return;
      reason = 'output_overflow';
      hardKill(child);
    };
    this.#kill = (r) => {
      if (reason !== 'exit') return;
      reason = r;
      hardKill(child);
    };
    child.stdout?.on('data', (b: Buffer) => {
      if (reason === 'output_overflow' || this.#child !== child) return;
      this.#outSinceWrite += b.length;
      if (this.#outSinceWrite > maxOut) return overflow();
      this.#o.onStdout(b);
    });
    child.stderr?.on('data', (b: Buffer) => {
      if (reason === 'output_overflow' || this.#child !== child) return;
      errBytes += b.length;
      if (errBytes > maxErr) return overflow();
      this.#o.onStderr?.(b.toString('utf8'));
    });
    child.stdin?.on('error', () => {});
    child.once('error', () => this.#onExit(child, reason === 'exit' ? 'spawn_failed' : reason));
    child.once('exit', () => this.#onExit(child, reason));
    this.#o.onStart?.();
  }

  /** false only when there is no live stdin (backpressure is not a failure: the line is queued by the stream). */
  write(data: string): boolean {
    const stdin = this.#child?.stdin;
    if (!stdin || stdin.destroyed) return false;
    this.#outSinceWrite = 0;
    stdin.write(data);
    return true;
  }

  /**
   * The owner found the live child hung: it is killed and its exit is a crash like any other (backoff, counted toward
   * the 3× limit and `gave_up`; a crash after HEALTHY_UPTIME_MS counts as the first again). No child: nothing happens.
   */
  fail(reason: 'hung'): void {
    if (this.#child) this.#kill?.(reason);
  }

  /** The "reiniciar" button: forget the crash count and start again. */
  restart(): void {
    this.#cancelRestart?.();
    this.#cancelRestart = undefined;
    this.#crashes = 0;
    void this.stop().then(() => this.start());
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#cancelRestart?.();
    this.#cancelRestart = undefined;
    this.#state = 'stopped';
    HALTS.delete(this.#halt);
    const c = this.#child;
    this.#child = undefined;
    if (!c) return;
    await new Promise<void>((resolve) => {
      if (c.exitCode !== null || c.signalCode !== null) return resolve();
      const t = setTimeout(resolve, CLOSE_GRACE_MS);
      c.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      hardKill(c);
    });
  }

  #onExit(child: ChildProcess | undefined, reason: CrashReason): void {
    if (child && this.#child !== child) return;
    this.#child = undefined;
    if (this.#stopping) return;
    if (child && (this.#o.now ?? Date.now)() - this.#startedAt >= HEALTHY_UPTIME_MS) this.#crashes = 0;
    if (this.#crashes >= RESTART_BACKOFF_MS.length) {
      this.#state = 'gave_up';
      HALTS.delete(this.#halt);
      this.#o.onGaveUp?.();
      return;
    }
    const delay = RESTART_BACKOFF_MS[this.#crashes]!;
    this.#crashes++;
    this.#state = 'backoff';
    this.#o.onCrash?.(this.#crashes, reason);
    this.#cancelRestart = (this.#o.schedule ?? defaultSchedule)(() => {
      this.#cancelRestart = undefined;
      if (!this.#stopping) this.start();
    }, delay);
  }
}
