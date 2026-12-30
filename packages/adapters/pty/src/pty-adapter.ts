import path from 'node:path';
import type { SessionAdapter } from '@jarbas/core';
import { getPlatform, killTree as platformKillTree, minimalEnv, resolveExecutable as platformResolve, type Platform } from '@jarbas/platform';
import type { PermissionDecision, SessionEvent, SessionInfo } from '@jarbas/protocol';
import { spawn as nodePtySpawn } from '@lydell/node-pty';
import type { PresetContext, PtyPreset } from './presets';
import { reapSession as defaultReapSession, type ReapOptions } from './reap';

export interface PtyLike {
  pid: number;
  onData(cb: (d: string) => void): { dispose(): void };
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(d: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export type SpawnPty = (
  file: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; cols: number; rows: number; name: string },
) => PtyLike;

export interface PtyAdapterDeps {
  /** Default: `@lydell/node-pty` spawn. */
  spawnPty?: SpawnPty;
  killTree?: (pid: number) => Promise<void>;
  /**
   * Best-effort kill of leftovers in the pty session (POSIX jobs in other groups); no-op on Windows.
   * `hangup` is true only while the leader is still alive and ours. Default: `reapSession`.
   */
  reapSession?: (pid: number, opts: ReapOptions) => Promise<void>;
  resolveExecutable?: (name: string) => Promise<string | undefined>;
  /** Default: `process.env`. Only the allowlisted subset reaches the child. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Default 50. */
  flushMs?: number;
  /** Default 16 KiB. */
  flushBytes?: number;
  /** Default 10 000. */
  readyTimeoutMs?: number;
}

const STOP_WAIT_MS = 3000;
const DEFAULT_SUBMIT_DELAY_MS = 30;
const COLS = 120;
const ROWS = 32;
const TERM_NAME = 'xterm-256color';

/** Characters cmd.exe would interpret even inside quotes (or that would break the quoting). */
export const CMD_UNSAFE = /["%!\r\n\0]/;

/**
 * How to launch `file args` on `osName`. Windows batch files (`.cmd`/`.bat`) cannot be executed
 * directly: they run via `cmd.exe /d /s /c "<quoted command line>"`. Arguments containing characters
 * that cmd would expand or that would break quoting are rejected (fail closed) instead of escaped.
 */
export function toSpawnCommand(
  file: string,
  args: string[],
  osName: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[] | string } {
  if (osName !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  for (const a of [file, ...args]) {
    if (CMD_UNSAFE.test(a)) throw new Error(`argumento inseguro para cmd.exe: ${JSON.stringify(a)}`);
  }
  const comspec = env.ComSpec || env.COMSPEC;
  const root = env.SystemRoot || env.SYSTEMROOT;
  const shell =
    comspec && path.win32.isAbsolute(comspec) && /^[A-Za-z]:[\\/]/.test(comspec)
      ? comspec
      : root && /^[A-Za-z]:[\\/]/.test(root)
        ? path.win32.join(root, 'System32', 'cmd.exe')
        : 'cmd.exe';
  // CommandLineToArgvW: backslashes right before the closing quote must be doubled, otherwise the
  // last one escapes the quote. Trade-off: this targets the program the shim finally launches (e.g.
  // node.exe via `%*`, which parses with CommandLineToArgvW); a batch file reading `%~1` itself
  // would see the doubled backslashes (`C:\dir\\`), which Windows path APIs tolerate.
  const inner = [file, ...args].map((a) => `"${a.replace(/(\\+)$/, '$1$1')}"`).join(' ');
  // node-pty on Windows accepts a raw command line string; /s strips only the outermost quotes.
  return { file: shell, args: `/d /s /c "${inner}"` };
}

const defaultSpawnPty: SpawnPty = (file, args, opts) => {
  const cmd = toSpawnCommand(file, args);
  return nodePtySpawn(cmd.file, cmd.args, opts);
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class PtyAdapter implements SessionAdapter {
  resume?: (state: string, opts?: { initialPrompt?: string }) => Promise<void>;

  private readonly listeners = new Set<(e: SessionEvent) => void>();
  private readonly spawnPty: SpawnPty;
  private readonly killTreeFn: (pid: number) => Promise<void>;
  private readonly reapFn: (pid: number, opts: ReapOptions) => Promise<void>;
  private readonly resolveFn: (name: string) => Promise<string | undefined>;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly flushMs: number;
  private readonly flushBytes: number;
  private readonly readyTimeoutMs: number;
  private readonly platform: Platform = getPlatform();

  private pty: PtyLike | undefined;
  private subscriptions: Array<{ dispose(): void }> = [];
  private chunks: string[] = [];
  private bufferedBytes = 0;
  private flushTimer: NodeJS.Timeout | undefined;
  private launched = false;
  private exited = false;
  private stopRequested = false;
  private stopping: Promise<void> | undefined;
  private exitWaiters: Array<() => void> = [];
  private pendingReady: { reject(err: Error): void } | undefined;
  /** Sends run one at a time so one send's text and Enter never interleave with another's. */
  private sendQueue: Promise<void> = Promise.resolve();
  /** Pending submit delays, cut short when the session stops or exits. */
  private readonly submitWaits = new Set<() => void>();
  /** Consulted right before the delayed Enter; false while a permission ask is open (see SessionAdapter). */
  private canSubmit: () => boolean = () => true;

  constructor(
    readonly info: SessionInfo,
    private readonly preset: PtyPreset,
    deps: PtyAdapterDeps = {},
  ) {
    this.baseEnv = deps.baseEnv ?? process.env;
    this.spawnPty = deps.spawnPty ?? defaultSpawnPty;
    this.killTreeFn = deps.killTree ?? ((pid) => platformKillTree(pid));
    this.reapFn = deps.reapSession ?? ((pid, opts) => defaultReapSession(pid, opts));
    this.resolveFn = deps.resolveExecutable ?? ((name) => platformResolve(name, this.baseEnv));
    this.flushMs = deps.flushMs ?? 50;
    this.flushBytes = deps.flushBytes ?? 16 * 1024;
    this.readyTimeoutMs = deps.readyTimeoutMs ?? 10_000;
    const resumeArgs = preset.resumeArgs;
    if (resumeArgs) {
      this.resume = (state, o) => this.launch((ctx) => resumeArgs.call(preset, o?.initialPrompt !== undefined ? { ...ctx, resumePrompt: o.initialPrompt } : ctx, state));
    }
  }

  start(): Promise<void> {
    return this.launch((ctx) => this.preset.args(ctx));
  }

  /** The preset passes `initialPrompt` on the command line, so the manager must not type it. */
  get deliversInitialPrompt(): boolean {
    return this.preset.initialPromptAsArg === true;
  }

  setSubmitGuard(canSubmit: () => boolean): void {
    this.canSubmit = canSubmit;
  }

  /**
   * Types `text`, then submits it with Enter as a separate write after the preset's settle delay.
   * If the session stops or exits during the delay the Enter is dropped (never written to a dead pty).
   */
  send(text: string): Promise<void> {
    return this.enqueue(() => this.sendNow(text));
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this.sendQueue.then(fn);
    this.sendQueue = run.catch(() => {});
    return run;
  }

  private async sendNow(text: string): Promise<void> {
    const pty = this.running();
    pty.write(text);
    await this.submitDelay(this.preset.submitDelayMs ?? DEFAULT_SUBMIT_DELAY_MS);
    if (this.pty !== pty || this.exited || this.stopRequested) return;
    // An approval prompt may have opened during the delay: an Enter now could answer it. Fail closed.
    let allowed = false;
    try {
      allowed = this.canSubmit();
    } catch {
      allowed = false;
    }
    if (!allowed) {
      this.emit({ type: 'output', stream: 'system', text: 'Enter não enviado: pergunta de permissão aberta' });
      return;
    }
    pty.write('\r');
  }

  private submitDelay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.submitWaits.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.submitWaits.add(done);
    });
  }

  private cancelSubmitWaits(): void {
    for (const w of [...this.submitWaits]) w();
  }

  /** Raw keys share the send queue, so they never land between a send's text and its Enter. */
  sendRaw(data: string): Promise<void> {
    return this.enqueue(async () => {
      this.running().write(data);
    });
  }

  async respondPermission(_requestId: string, _decision: PermissionDecision): Promise<void> {
    throw new Error('PTY sessions have no permission channel');
  }

  resize(cols: number, rows: number): void {
    if (!this.pty || this.exited) return;
    try {
      this.pty.resize(cols, rows);
    } catch (err) {
      this.emit({ type: 'error', message: `falha ao redimensionar: ${message(err)}`, code: 'resize' });
    }
  }

  stop(_reason: string): Promise<void> {
    this.stopping ??= this.doStop();
    return this.stopping;
  }

  onEvent(listener: (e: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Generic PTY sessions are not resumable (subclasses may override). */
  resumeState(): string | undefined {
    return undefined;
  }

  /** Presets only see the allowlisted environment (never JARBAS_* daemon secrets). */
  protected context(): PresetContext {
    const filtered: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(minimalEnv(this.baseEnv, this.preset.envAllow))) {
      if (!/^JARBAS_/i.test(k)) filtered[k] = v;
    }
    return { info: this.info, platform: this.platform, baseEnv: filtered };
  }

  private running(): PtyLike {
    if (!this.pty || this.exited || this.stopRequested) throw new Error('sessão PTY não está em execução');
    return this.pty;
  }

  private async launch(argsFor: (ctx: PresetContext) => string[]): Promise<void> {
    if (this.launched) throw new Error('sessão PTY já iniciada');
    this.launched = true;
    if (this.stopRequested) throw new Error('sessão PTY parada antes de iniciar');

    const ctx = this.context();
    const command = this.preset.command || this.platform.defaultShell().command;
    const file = await this.resolveFn(command);
    if (!file) throw new Error(`executável não encontrado: ${command}`);
    if (this.stopRequested) throw new Error('sessão PTY parada antes de iniciar');

    const env = { ...minimalEnv(this.baseEnv, this.preset.envAllow), ...(this.preset.extraEnv?.(ctx) ?? {}) };
    const args = argsFor(ctx);
    const pty = this.spawnPty(file, args, { cwd: this.info.worktree?.path ?? this.info.projectRoot, env, cols: COLS, rows: ROWS, name: TERM_NAME });
    this.pty = pty;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingReady = undefined;
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => settle(), this.readyTimeoutMs);
      this.pendingReady = { reject: (err) => settle(err) };

      this.subscriptions.push(
        pty.onData((d) => {
          try {
            settle();
            this.onData(d);
          } catch (err) {
            this.safeError(err);
          }
        }),
        pty.onExit((e) => {
          try {
            settle(new Error(`processo saiu com código ${e.exitCode} antes de ficar pronto`));
            this.onExit(e.exitCode);
            this.reapAfterExit(pty.pid);
          } catch (err) {
            this.safeError(err);
          }
        }),
      );
    });
  }

  private onData(d: string): void {
    if (this.exited) return;
    this.chunks.push(d);
    this.bufferedBytes += Buffer.byteLength(d);
    if (this.bufferedBytes > this.flushBytes) {
      this.flush();
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        try {
          this.flush();
        } catch (err) {
          this.safeError(err);
        }
      }, this.flushMs);
    }
  }

  private flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.chunks.length === 0) return;
    const text = this.chunks.join('');
    this.chunks = [];
    this.bufferedBytes = 0;
    this.emit({ type: 'output', stream: 'stdout', text });
  }

  private onExit(exitCode: number): void {
    if (this.exited) return;
    this.flush();
    this.exited = true;
    this.cancelSubmitWaits();
    this.cleanup();
    if (exitCode === 0) this.emit({ type: 'done' });
    else this.emit({ type: 'error', code: 'exit', message: `processo saiu com código ${exitCode}` });
    for (const w of this.exitWaiters.splice(0)) w();
  }

  private async doStop(): Promise<void> {
    this.stopRequested = true;
    this.cancelSubmitWaits();
    const pty = this.pty;
    if (!pty || this.exited) {
      this.cleanup();
      return;
    }
    try {
      // POSIX: hang up the shell (leader still ours) and kill jobs in other process groups
      await this.reapFn(pty.pid, { hangup: !this.exited });
    } catch {
      // best effort; killTree below is the authoritative kill
    }
    if (this.exited) {
      // exited during the reap: its pid may be recycled from now on, never kill it
      this.cleanup();
      return;
    }
    let killError: unknown;
    try {
      await this.killTreeFn(pty.pid);
    } catch (err) {
      killError = err;
      this.emit({ type: 'error', code: 'kill_failed', message: `falha ao encerrar a árvore de processos: ${message(err)}` });
    }
    try {
      pty.kill();
    } catch {
      // already gone
    }
    const exitedInTime = await this.waitExit(STOP_WAIT_MS);
    if (!exitedInTime) {
      this.flush();
      this.cleanup();
      this.pendingReady?.reject(new Error('sessão PTY parada antes de ficar pronta'));
      if (killError !== undefined) {
        throw new Error(`processo ${pty.pid} pode continuar em execução: ${message(killError)}`);
      }
    }
  }

  /** Natural exit: best-effort reap of anything left behind; never changes the emitted events. */
  private reapAfterExit(pid: number): void {
    if (this.stopRequested) return; // stop() already reaps
    try {
      this.reapFn(pid, { hangup: false }).catch(() => {});
    } catch {
      // ignore
    }
  }

  private waitExit(ms: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.exitWaiters = this.exitWaiters.filter((w) => w !== done);
        resolve(false);
      }, ms);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.exitWaiters.push(done);
    });
  }

  private cleanup(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    for (const s of this.subscriptions.splice(0)) {
      try {
        s.dispose();
      } catch {
        // ignore
      }
    }
  }

  private safeError(err: unknown): void {
    this.emit({ type: 'error', code: 'internal', message: message(err) });
  }

  protected emit(e: SessionEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch {
        // a faulty listener must never break the pty callbacks
      }
    }
  }
}
