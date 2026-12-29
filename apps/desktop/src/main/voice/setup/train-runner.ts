import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { type SpawnFn, killChildTree, spawnFixed } from '../runner';
import { type TrainResult, type TrainStepName, TrainLineParser } from './train-protocol';

/** The child type, taken from runner.ts (the only voice module that may touch child processes: voice-security.test.ts). */
type ChildProcess = ReturnType<typeof spawnFixed>;

export interface CmdSpec {
  command: string;
  argsPrefix: readonly string[];
  extraEnv?: Record<string, string>;
  allowEnv?: readonly string[];
}

/** How the trainer runs on this install (real: tools/wakeword; tests: the fake pipeline). */
export interface TrainCommands {
  /** run_pipeline.py in the venv; main appends `--user-dir <dir> --out <dir> --json-progress`. */
  pipeline: CmdSpec;
  /** setup.ps1 through PowerShell ("Preparar ambiente"); undefined where it does not exist (not Windows). */
  prepare?: CmdSpec;
  /** tools/wakeword: every child's working directory. */
  cwd: string;
  /** The venv exists. */
  envReady(): boolean;
  /** run_pipeline.py and setup.ps1 exist (a dev install; the packaged app has no tools/wakeword). */
  available(): boolean;
}

/**
 * spec 3B.1 §4: the whole retraining, at most. 90 min (was 45): the CPU-only pipeline measured ~40 min on the
 * development machine, too close to 45.
 */
export const TRAIN_TIMEOUT_MS = 90 * 60_000;
export const PREPARE_TIMEOUT_MS = 30 * 60_000;
/** `<dataDir>/voice/wake/train.log`: the children's output (never audio), this many bytes at most per run. */
export const TRAIN_LOG_MAX = 1024 * 1024;
/** Fixed in code: UTF-8 pipes, no user site-packages, no .pyc next to the scripts. */
export const PIPELINE_ENV: Readonly<Record<string, string>> = Object.freeze({
  PYTHONIOENCODING: 'utf-8',
  PYTHONUTF8: '1',
  PYTHONNOUSERSITE: '1',
  PYTHONDONTWRITEBYTECODE: '1',
});
/** What `py install 3.11` and pip need beyond the engines' minimal environment (only for "Preparar ambiente"). */
export const PREPARE_ENV_ALLOW_WIN: readonly string[] = Object.freeze(['LOCALAPPDATA', 'USERPROFILE', 'APPDATA', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT']);

export function realTrainCommands(wakewordDir: string, osName: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): TrainCommands {
  const win = osName === 'win32';
  const pm = win ? path.win32 : path.posix;
  const python = win ? pm.join(wakewordDir, '.venv', 'Scripts', 'python.exe') : pm.join(wakewordDir, '.venv', 'bin', 'python');
  const powershell = pm.join(env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return {
    pipeline: { command: python, argsPrefix: [pm.join(wakewordDir, 'run_pipeline.py')], extraEnv: { ...PIPELINE_ENV } },
    ...(win
      ? {
          prepare: {
            command: powershell,
            argsPrefix: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', pm.join(wakewordDir, 'setup.ps1'), '-InstallPython'],
            allowEnv: PREPARE_ENV_ALLOW_WIN,
          },
        }
      : {}),
    cwd: wakewordDir,
    envReady: () => fs.existsSync(python),
    available: () => fs.existsSync(pm.join(wakewordDir, 'run_pipeline.py')) && fs.existsSync(pm.join(wakewordDir, 'setup.ps1')),
  };
}

export type TrainOutcome =
  | { ok: true; result: TrainResult }
  | { ok: false; code: 'train_failed' | 'train_timeout' | 'train_cancelled' | 'verify_failed' | 'protocol'; step?: TrainStepName; result?: TrainResult };

export interface TrainRunnerOptions {
  commands: TrainCommands;
  logFile: string;
  /** PATH entries inside these are dropped (the data dir). */
  pathDeny: readonly string[];
  spawnFn?: SpawnFn;
  timeoutMs?: number;
  prepareTimeoutMs?: number;
}

type Why = 'timeout' | 'cancelled' | 'protocol' | 'spawn_failed' | 'busy';

/** After the trainer's exit (or a kill), wait this long for `close` before ending the run without it. */
const CLOSE_GRACE_MS = 2000;
const LOG_TRUNCATED = Buffer.from('\n[log truncado em 1 MB]\n', 'utf8');

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One trainer child at a time (run_pipeline.py or setup.ps1), killed with its tree on timeout, cancel or quit. */
export class TrainRunner {
  readonly #o: TrainRunnerOptions;
  #child: ChildProcess | undefined;
  #kill: ((why: Why) => void) | undefined;
  #logBytes = 0;
  #logFull = false;

  constructor(o: TrainRunnerOptions) {
    this.#o = o;
  }

  get running(): boolean {
    return this.#child !== undefined;
  }

  /** `--user-dir`/`--out` come from main only (spec 3B.1 §4): the session folder and a fresh
   * `<dataDir>/voice/wake/tmp-<12 hex>` (TRAIN_OUT_PREFIX in voice-setup-service.ts), removed after the run. */
  async train(userDir: string, outDir: string, onProgress: (step: TrainStepName, pct: number) => void): Promise<TrainOutcome> {
    if (this.#child) return { ok: false, code: 'train_failed' };
    if (!path.isAbsolute(userDir) || !path.isAbsolute(outDir)) return { ok: false, code: 'train_failed' };
    this.#startLog('run_pipeline');
    const parser = new TrainLineParser();
    let last: TrainStepName | undefined;
    let result: TrainResult | undefined;
    const r = await this.#run(this.#o.commands.pipeline, ['--user-dir', userDir, '--out', outDir, '--json-progress'], this.#o.timeoutMs ?? TRAIN_TIMEOUT_MS, (text) => {
      const events = parser.push(text);
      if (!events) return false;
      for (const e of events) {
        if (e.kind === 'progress') {
          last = e.step;
          try {
            onProgress(e.step, e.pct);
          } catch {
            // a listener's failure never stops nor fails the run
          }
        } else result = e.result;
      }
      return true;
    });
    const step = last !== undefined ? { step: last } : {};
    if (r.why === 'cancelled') return { ok: false, code: 'train_cancelled', ...step };
    if (r.why === 'timeout') return { ok: false, code: 'train_timeout', ...step };
    if (r.why === 'protocol' || !parser.end()) return { ok: false, code: 'protocol', ...step };
    if (result && !result.verify_ok) return { ok: false, code: 'verify_failed', step: 'verify', result };
    if (r.why !== undefined || r.code !== 0 || !result) return { ok: false, code: 'train_failed', ...step };
    return { ok: true, result };
  }

  /** setup.ps1 (only after the click): ok when it exits 0 AND the venv now exists. */
  async prepareEnv(): Promise<'ok' | 'failed' | 'timeout' | 'cancelled'> {
    const cmd = this.#o.commands.prepare;
    if (!cmd || this.#child) return 'failed';
    this.#startLog('setup.ps1');
    const r = await this.#run(cmd, [], this.#o.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS);
    if (r.why === 'timeout') return 'timeout';
    if (r.why === 'cancelled') return 'cancelled';
    return r.why === undefined && r.code === 0 && this.#o.commands.envReady() ? 'ok' : 'failed';
  }

  cancel(): void {
    this.#kill?.('cancelled');
  }

  #run(cmd: CmdSpec, args: readonly string[], timeoutMs: number, onStdout?: (text: string) => boolean): Promise<{ code: number | null; why?: Why }> {
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawnFixed(
          { command: cmd.command, args: [...cmd.argsPrefix, ...args], cwd: this.#o.commands.cwd, extraEnv: cmd.extraEnv ?? {}, allowEnv: cmd.allowEnv ?? [], pathDeny: this.#o.pathDeny },
          this.#o.spawnFn,
        );
      } catch (e) {
        this.#log(`[spawn failed: ${errText(e)}]\n`);
        resolve({ code: null, why: 'spawn_failed' });
        return;
      }
      this.#child = child;
      let why: Why | undefined;
      let finished = false;
      let exitCode: number | null = null;
      let grace: ReturnType<typeof setTimeout> | undefined;
      /**
       * `close` waits for every holder of the stdout/stderr pipes: a grandchild the trainer started (run_pipeline.py's
       * step) keeps them open after the trainer died, and a kill then only hits a dead pid. So after the exit — or a
       * kill — the run ends at most CLOSE_GRACE_MS later anyway: the pipes are dropped and the outcome stands.
       */
      const armGrace = () => {
        if (grace || finished) return;
        grace = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(exitCode);
        }, CLOSE_GRACE_MS);
        grace.unref?.();
      };
      const kill = (w: Why) => {
        why ??= w;
        killChildTree(child);
        armGrace();
      };
      this.#kill = kill;
      const timer = setTimeout(() => kill('timeout'), timeoutMs);
      const dec = new StringDecoder('utf8');
      child.stdout?.on('data', (b: Buffer) => {
        if (!onStdout) return this.#log(b.toString('utf8'));
        if (why === undefined && !onStdout(dec.write(b))) kill('protocol');
      });
      child.stderr?.on('data', (b: Buffer) => this.#log(b.toString('utf8')));
      const finish = (code: number | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(grace);
        if (this.#child === child) {
          this.#child = undefined;
          this.#kill = undefined;
        }
        resolve(why !== undefined ? { code, why } : { code });
      };
      child.once('error', (e) => {
        this.#log(`[error: ${errText(e)}]\n`);
        why ??= 'spawn_failed';
        finish(null);
      });
      child.once('exit', (code: number | null) => {
        exitCode = code;
        armGrace();
      });
      child.once('close', (code: number | null) => finish(code));
    });
  }

  #startLog(what: string): void {
    this.#logBytes = 0;
    this.#logFull = false;
    try {
      fs.mkdirSync(path.dirname(this.#o.logFile), { recursive: true });
      const header = Buffer.from(`# ${what} ${new Date().toISOString()}\n`, 'utf8');
      fs.writeFileSync(this.#o.logFile, header);
      this.#logBytes = header.length;
    } catch {
      this.#logFull = true;
    }
  }

  /** The whole file — header, output and the truncation marker — stays within TRAIN_LOG_MAX bytes. */
  #log(text: string): void {
    if (this.#logFull) return;
    const b = Buffer.from(text, 'utf8');
    const room = TRAIN_LOG_MAX - LOG_TRUNCATED.length - this.#logBytes;
    try {
      if (b.length <= room) {
        fs.appendFileSync(this.#o.logFile, b);
        this.#logBytes += b.length;
        return;
      }
      fs.appendFileSync(this.#o.logFile, Buffer.concat([b.subarray(0, Math.max(0, room)), LOG_TRUNCATED]));
    } catch {
      // the log is a convenience: the run goes on
    }
    this.#logFull = true;
  }
}
