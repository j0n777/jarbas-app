import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { killTree as platformKillTree, system32 } from '@jarbas/platform';
import { z } from 'zod';
import type { SpawnSpec } from './config';
import type { Log } from './layout-store';

/** Where to reach the daemon. `controlToken` is absent when another process owns it (then: pairing). */
export interface DaemonInfo {
  port: number;
  controlToken?: string;
  readToken: string;
  pid?: number;
  /** True when the daemon was already running (not our child, not supervised). */
  external: boolean;
  /** The daemon's data dir (same dir = same event database: a new connection can continue the old stream). */
  dataDir?: string;
}

export type SupervisorEvent =
  | { type: 'ready'; info: DaemonInfo }
  | { type: 'exited'; code: number | null; signal?: string | null }
  | { type: 'restarting'; attempt: number; delayMs: number }
  | { type: 'failed'; detail: string };

export interface SupervisorOptions {
  spawn: Pick<SpawnSpec, 'command' | 'args'> & Partial<Pick<SpawnSpec, 'cwd' | 'env'>>;
  /** Data dir whose `run/daemon.json` describes an already running daemon. */
  runtimeDir: string;
  /** Every `ready` (the first included), crash, restart and the final give-up. Never carries a token except in `ready`. */
  onEvent?(e: SupervisorEvent): void;
  /** Asks the daemon to shut down gracefully (over the control connection); called by `stop()`. */
  requestShutdown?(): Promise<void>;
  killTree?(pid: number): Promise<void>;
  log?: Log;
  /** How long a spawned daemon may take to print `ready` (default 20 s; a cold `tsx` start in dev needs more). */
  readyTimeoutMs?: number;
  shutdownWaitMs?: number;
  /** How long to wait for `run/daemon.json` of an already running daemon (default: the ready timeout: it may still be starting). */
  runtimeFileWaitMs?: number;
  backoff?: { initialMs: number; maxMs: number; maxRestarts: number; windowMs: number };
}

const ReadyLine = z.object({
  type: z.literal('ready'),
  port: z.number().int().min(1).max(65_535),
  controlToken: z.string().min(1).max(512),
  readToken: z.string().min(1).max(512),
  pid: z.number().int().positive().optional(),
});
const RuntimeFile = z.object({ pid: z.number().int().positive(), port: z.number().int().min(1).max(65_535), readToken: z.string().min(1).max(512) });

const ALREADY_RUNNING_EXIT = 3;
const SHUTDOWN_REQUEST_MS = 5000;
/** After a ready timeout / failure, how long to wait for the killed child to be gone before the next attempt. */
const CHILD_GONE_WAIT_MS = 3000;
const DEFAULT_READY_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Blocking sleep: only for the synchronous last-resort paths (process exit), never on the event loop's normal path. */
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

class AlreadyRunning extends Error {}

/**
 * Starts jarbasd as a child tied to our stdin and keeps it alive: the `ready` line (port + credentials) is parsed and
 * never echoed; a crash restarts it with exponential backoff (1 s → 30 s by default), giving up after 5 restarts in
 * 5 minutes. When a daemon is already running for the data dir, its read credential and port come from
 * `run/daemon.json` and the caller pairs.
 */
export class DaemonSupervisor {
  readonly #o: SupervisorOptions;
  readonly #backoff: NonNullable<SupervisorOptions['backoff']>;
  #child: ChildProcess | undefined;
  #exited: Promise<void> | undefined;
  #stopping = false;
  #restartTimer: ReturnType<typeof setTimeout> | undefined;
  #restarts: number[] = [];
  #attempt = 0;
  #startP: Promise<DaemonInfo> | undefined;
  /** The last bytes the daemon wrote to stderr (the reason a crash is logged with; the log redacts it). */
  #lastStderr = '';
  #stopP: Promise<void> | undefined;

  constructor(opts: SupervisorOptions) {
    this.#o = opts;
    this.#backoff = opts.backoff ?? { initialMs: 1000, maxMs: 30_000, maxRestarts: 5, windowMs: 5 * 60_000 };
  }

  #readyTimeoutMs(): number {
    return this.#o.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  }

  #log(msg: string, extra?: Record<string, unknown>): void {
    this.#o.log?.(msg, extra);
  }

  #emit(e: SupervisorEvent): void {
    try {
      this.#o.onEvent?.(e);
    } catch (err) {
      this.#log('supervisor: event handler failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Resolves with the first successful start (after retries) or rejects once the restart budget is spent.
   * Single-flight; waits for a stop in progress; a stop() while starting rejects it ("parado") and kills the child.
   */
  start(): Promise<DaemonInfo> {
    if (this.#startP) return this.#startP;
    const p = (async () => {
      if (this.#stopP) await this.#stopP;
      this.#stopping = false;
      this.#restarts = [];
      return this.#startLoop();
    })();
    this.#startP = p;
    const clear = () => {
      if (this.#startP === p) this.#startP = undefined;
    };
    p.then(clear, clear);
    return p;
  }

  /** Whether the daemon behind `info` is still running (our child, or the pid of an external one). */
  isAlive(info: DaemonInfo): boolean {
    if (!info.external) return this.#child !== undefined && alive(this.#child) && this.#child.pid === info.pid;
    return info.pid !== undefined && pidAlive(info.pid);
  }

  #startLoop(): Promise<DaemonInfo> {
    return new Promise((resolve, reject) => {
      const attempt = () => {
        this.#launch().then(
          (info) => {
            if (this.#stopping) {
              if (this.#child) this.#kill(this.#child);
              return reject(new Error('parado'));
            }
            this.#emit({ type: 'ready', info });
            resolve(info);
          },
          (err: Error) => {
            if (this.#stopping) return reject(new Error('parado'));
            this.#log('supervisor: start failed', { error: err.message });
            if (!this.#scheduleRestart(attempt, err.message)) reject(err);
          },
        );
      };
      attempt();
    });
  }

  /** Graceful stop: `shutdown` request, stdin closed, then the process tree is killed after `shutdownWaitMs`. */
  stop(): Promise<void> {
    this.#stopping = true;
    this.#stopP ??= this.#stop().finally(() => {
      this.#stopP = undefined;
    });
    return this.#stopP;
  }

  async #stop(): Promise<void> {
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = undefined;
    const child = this.#child;
    if (!child || !alive(child)) return;
    const exited = this.#exited ?? Promise.resolve();
    if (this.#o.requestShutdown) {
      try {
        await Promise.race([this.#o.requestShutdown(), sleep(SHUTDOWN_REQUEST_MS)]);
      } catch {
        /* the connection may close first */
      }
    }
    child.stdin?.end();
    const timedOut = await Promise.race([exited.then(() => false), sleep(this.#o.shutdownWaitMs ?? 10_000).then(() => true)]);
    if (!timedOut) return;
    this.#log('supervisor: daemon did not exit in time; killing it', { pid: child.pid });
    if (child.pid) {
      try {
        await (this.#o.killTree ?? platformKillTree)(child.pid);
      } catch (err) {
        this.#log('supervisor: kill failed', { error: err instanceof Error ? err.message : String(err) });
        child.kill('SIGKILL');
      }
    }
    await Promise.race([exited, sleep(2000)]);
    if (child.pid) this.#sweepAfterKill(child.pid);
  }

  /** Last resort on process exit (synchronous): never leave the daemon behind. */
  killSync(): void {
    const child = this.#child;
    if (!child?.pid || !alive(child)) return;
    const pid = child.pid;
    let killed = false;
    if (process.platform === 'win32') {
      try {
        spawnSync(system32('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killed = true;
      } catch {
        /* fall through: direct child only */
      }
    }
    if (!killed) child.kill('SIGKILL');
    this.#sweepAfterKill(pid);
  }

  /**
   * A killed daemon cannot clean up after itself: once its pid is really gone, drop the `run/daemon.json` it wrote and
   * its lock file (a stale one would only be detected, never removed, until the next daemon starts). Never touches
   * the files of a daemon that is still alive or of another pid.
   */
  #sweepAfterKill(pid: number): void {
    for (let i = 0; i < 10 && pidAlive(pid); i++) sleepSync(50);
    if (pidAlive(pid)) return;
    const runDir = path.join(this.#o.runtimeDir, 'run');
    try {
      // Only what that daemon itself recorded: no file (killed while starting) leaves nothing that needs sweeping
      // (the OS dropped its lock), and another pid's file belongs to another daemon.
      const recorded = RuntimeFile.safeParse(JSON.parse(fs.readFileSync(path.join(runDir, 'daemon.json'), 'utf8')));
      if (!recorded.success || recorded.data.pid !== pid) return;
    } catch {
      return;
    }
    for (const f of ['daemon.json', 'daemon.lock.db', 'daemon.lock.db-journal', 'daemon.lock.db-wal', 'daemon.lock.db-shm']) {
      try {
        fs.rmSync(path.join(runDir, f), { force: true });
      } catch {
        /* held or gone: the next start copes (stale detection) */
      }
    }
  }

  /** Schedules `run` after the backoff delay; false (and a `failed` event) once the budget is spent. */
  #scheduleRestart(run: () => void, reason: string): boolean {
    const now = Date.now();
    this.#restarts = this.#restarts.filter((t) => now - t < this.#backoff.windowMs);
    if (this.#restarts.length >= this.#backoff.maxRestarts) {
      this.#log('supervisor: giving up on the daemon', { reason, restarts: this.#restarts.length });
      this.#emit({ type: 'failed', detail: reason });
      return false;
    }
    const delayMs = Math.min(this.#backoff.initialMs * 2 ** this.#restarts.length, this.#backoff.maxMs);
    this.#restarts.push(now);
    this.#log('supervisor: restarting the daemon', { attempt: this.#attempt + 1, delayMs, reason });
    this.#emit({ type: 'restarting', attempt: ++this.#attempt, delayMs });
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = undefined;
      if (!this.#stopping) run();
    }, delayMs);
    return true;
  }

  /** After a crash of a running daemon: restart until ready again or the budget is spent. */
  #restartAfterCrash(reason: string): void {
    const attempt = () => {
      this.#launch().then(
        (info) => {
          if (this.#stopping) {
            if (this.#child) this.#kill(this.#child);
            return;
          }
          this.#emit({ type: 'ready', info });
        },
        (err: Error) => {
          if (this.#stopping) return;
          this.#log('supervisor: restart failed', { error: err.message });
          this.#scheduleRestart(attempt, err.message);
        },
      );
    };
    this.#scheduleRestart(attempt, reason);
  }

  #launch(): Promise<DaemonInfo> {
    return this.#spawnUntilReady().catch(async (err: unknown) => {
      if (!(err instanceof AlreadyRunning)) throw err;
      return this.#readRuntimeFile();
    });
  }

  #spawnUntilReady(): Promise<DaemonInfo> {
    const { command, args, cwd, env } = this.#o.spawn;
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // POSIX: own process group, so killTree can take the whole tree.
      detached: process.platform !== 'win32',
    });
    this.#child = child;
    child.stdin?.on('error', () => {});
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    this.#exited = exited;
    let stderrTail = '';
    this.#lastStderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000);
      this.#lastStderr = stderrTail;
    });
    child.on('error', () => {}); // reported through 'exit' / the spawn failure below

    return new Promise<DaemonInfo>((resolve, reject) => {
      let settled = false;
      let buf = '';
      const timer = setTimeout(() => {
        fail(new Error('o Jarbas não ficou pronto a tempo (ready)'));
      }, this.#readyTimeoutMs());
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#kill(child); // never leave a half-started daemon behind (no-op once it exited)
        // The next attempt starts only after this child is gone: a slow child still holding the instance lock would
        // make that attempt print `already_running` for a daemon that is being killed.
        void Promise.race([exited, sleep(CHILD_GONE_WAIT_MS)]).then(() => {
          if (child.pid) this.#sweepAfterKill(child.pid);
          reject(err);
        });
      };
      child.once('error', (err) => fail(new Error(`não foi possível iniciar o Jarbas: ${err.message}`)));
      child.stdout?.on('data', (d: Buffer) => {
        if (settled) return; // after ready: drained, never logged
        buf += d.toString();
        if (buf.length > 64 * 1024) buf = buf.slice(-64 * 1024);
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          let msg: { type?: unknown; message?: unknown };
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg?.type === 'ready') {
            const r = ReadyLine.safeParse(msg);
            if (!r.success) return fail(new Error('linha ready inválida'));
            settled = true;
            clearTimeout(timer);
            this.#watch(child);
            return resolve({
              port: r.data.port,
              controlToken: r.data.controlToken,
              readToken: r.data.readToken,
              pid: child.pid,
              external: false,
              dataDir: this.#o.runtimeDir,
            });
          }
          if (msg?.type === 'already_running') return fail(new AlreadyRunning());
          if (msg?.type === 'error') return fail(new Error(`erro do Jarbas: ${typeof msg.message === 'string' ? msg.message.slice(0, 500) : 'desconhecido'}`));
        }
      });
      child.once('exit', (code) => {
        if (code === ALREADY_RUNNING_EXIT) return fail(new AlreadyRunning());
        fail(new Error(`o Jarbas saiu (código ${code}) antes de ficar pronto${stderrTail ? `: ${stderrTail.trim().slice(-500)}` : ''}`));
      });
    });
  }

  /** A ready child: a later exit that we did not ask for is a crash. */
  #watch(child: ChildProcess): void {
    child.once('exit', (code) => {
      if (this.#child !== child || this.#stopping) return;
      this.#log('supervisor: daemon exited', { code });
      this.#emit({ type: 'exited', code });
      this.#restartAfterCrash(`o Jarbas saiu (código ${code})`);
    });
  }

  #kill(child: ChildProcess): void {
    if (!child.pid || !alive(child)) return;
    void (this.#o.killTree ?? platformKillTree)(child.pid).catch(() => child.kill('SIGKILL'));
  }

  async #readRuntimeFile(): Promise<DaemonInfo> {
    const file = path.join(this.#o.runtimeDir, 'run', 'daemon.json');
    // The other daemon may still be starting (a cold start is slow): wait as long as we would for our own child.
    const deadline = Date.now() + (this.#o.runtimeFileWaitMs ?? this.#readyTimeoutMs());
    for (;;) {
      try {
        const r = RuntimeFile.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
        if (r.success && pidAlive(r.data.pid)) return { port: r.data.port, readToken: r.data.readToken, pid: r.data.pid, external: true, dataDir: this.#o.runtimeDir };
      } catch {
        /* missing or being written: retry */
      }
      if (Date.now() >= deadline) throw new Error('o Jarbas já está rodando, mas não encontrei run/daemon.json válido');
      await sleep(100);
    }
  }
}

const alive = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
