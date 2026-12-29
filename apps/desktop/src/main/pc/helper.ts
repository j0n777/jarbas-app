import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Log } from '../layout-store';
import { HELPER_CSHARP, helperPs1 } from './helper-source';

export type HelperReply = Record<string, unknown> & { ok: boolean; error?: string };

/** Thrown when the helper cannot answer (not running, crashed, timed out); the controller turns it into a sentence. */
export class HelperDown extends Error {}

export interface PcHelperOptions {
  /** Where the helper's class file is written (the app's userData). */
  dir: string;
  log: Log;
  /** Processes whose windows the helper never clicks or types into (the Jarbas app). */
  forbidPids: readonly number[];
  blockTypeProcs: readonly string[];
  /** Processes whose windows the helper never clicks, scrolls or brings forward (terminals, remote desktops...). */
  blockPointerProcs: readonly string[];
  /** Tests: replaces spawning Windows PowerShell. */
  spawnFn?: (file: string, args: string[]) => ChildProcessWithoutNullStreams;
  /** Tests: Windows' own folder. */
  systemRoot?: string;
}

const START_TIMEOUT_MS = 30_000;
const SAFE_ROOT = /^[A-Za-z]:\\[A-Za-z0-9_.\\-]*$/;

/**
 * The long-lived native helper (helper-source.ts) behind the Computador tools: started on the first call, one JSON
 * line per request and per answer, restarted after a crash or a timeout (a UI Automation call into a hung app can
 * block it). Windows PowerShell is started by its absolute path, never through PATH.
 */
export class PcHelper {
  readonly #o: PcHelperOptions;
  #proc: ChildProcessWithoutNullStreams | undefined;
  #ready: Promise<void> | undefined;
  #buf = '';
  #seq = 0;
  #waiting = new Map<number, { resolve: (r: HelperReply) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(o: PcHelperOptions) {
    this.#o = o;
  }

  async call(op: string, args: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<HelperReply> {
    await this.#start();
    const proc = this.#proc;
    if (!proc) throw new HelperDown('helper not running');
    const id = ++this.#seq;
    return new Promise<HelperReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        this.#o.log('pc helper: call timed out, restarting', { op });
        this.stop();
        reject(new HelperDown('timeout'));
      }, timeoutMs);
      this.#waiting.set(id, { resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify({ ...args, id, op })}\n`);
    });
  }

  stop(): void {
    const p = this.#proc;
    this.#proc = undefined;
    this.#ready = undefined;
    this.#buf = '';
    for (const [, w] of this.#waiting) {
      clearTimeout(w.timer);
      w.reject(new HelperDown('stopped'));
    }
    this.#waiting.clear();
    if (p && p.exitCode === null) p.kill();
  }

  #start(): Promise<void> {
    if (this.#ready) return this.#ready;
    this.#ready = this.#spawn().catch((e: unknown) => {
      this.stop();
      throw e instanceof HelperDown ? e : new HelperDown(e instanceof Error ? e.message : 'start failed');
    });
    return this.#ready;
  }

  async #spawn(): Promise<void> {
    if (process.platform !== 'win32' && !this.#o.spawnFn) throw new HelperDown('unsupported');
    fs.mkdirSync(this.#o.dir, { recursive: true });
    // the class is a file (too long for a command line); the host script is not, and compiles the file only if its hash
    // is the one written here (another program swapping it between the write and the compile gets exit 3)
    const cs = path.join(this.#o.dir, 'jarbas-pc.cs');
    const bytes = Buffer.from(HELPER_CSHARP, 'utf8');
    fs.writeFileSync(cs, bytes);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const root = this.#o.systemRoot ?? process.env.SystemRoot ?? 'C:\\Windows';
    if (!SAFE_ROOT.test(root)) throw new HelperDown('bad system root');
    const exe = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(helperPs1(cs, sha), 'utf16le').toString('base64')];
    const proc = this.#o.spawnFn ? this.#o.spawnFn(exe, args) : spawn(exe, args, { windowsHide: true, stdio: 'pipe' });
    this.#proc = proc;
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new HelperDown('start timeout')), START_TIMEOUT_MS);
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => this.#data(chunk, () => {
        clearTimeout(timer);
        resolve();
      }));
      proc.once('error', (e) => {
        clearTimeout(timer);
        reject(new HelperDown(e.message));
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new HelperDown(`exited ${code}`));
        if (this.#proc === proc) {
          this.#o.log('pc helper: exited', { code });
          this.stop();
        }
      });
    });
    let err = '';
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (c: string) => {
      if (err.length < 2000) err += c;
    });
    try {
      await ready;
    } catch (e) {
      this.#o.log('pc helper: failed to start', { stderr: err.slice(0, 500) });
      throw e;
    }
    const cfg = await this.#raw({ op: 'config', forbidPids: [...this.#o.forbidPids], blockTypeProcs: [...this.#o.blockTypeProcs], blockPointerProcs: [...this.#o.blockPointerProcs] });
    if (!cfg.ok) throw new HelperDown('config refused');
  }

  /** A request before #ready resolves (the config). */
  #raw(req: Record<string, unknown>): Promise<HelperReply> {
    const proc = this.#proc;
    if (!proc) return Promise.reject(new HelperDown('helper not running'));
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new HelperDown('timeout'));
      }, 10_000);
      this.#waiting.set(id, { resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify({ ...req, id })}\n`);
    });
  }

  #data(chunk: string, onReady: () => void): void {
    this.#buf += chunk;
    for (let i = this.#buf.indexOf('\n'); i >= 0; i = this.#buf.indexOf('\n')) {
      const line = this.#buf.slice(0, i).trim();
      this.#buf = this.#buf.slice(i + 1);
      if (line.length === 0) continue;
      let msg: HelperReply & { id?: unknown; ready?: unknown };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        continue;
      }
      if (msg.ready === true) {
        onReady();
        continue;
      }
      const w = typeof msg.id === 'number' ? this.#waiting.get(msg.id) : undefined;
      if (!w) continue;
      this.#waiting.delete(msg.id as number);
      clearTimeout(w.timer);
      w.resolve(msg);
    }
  }
}
