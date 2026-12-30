import fs from 'node:fs';
import os from 'node:os';
import { type TinyAsrContext, type TinyAsrPlan, type TinyAsrVariant, tinyAsrPlan } from '@jarbas/voice';
import type { Log } from '../layout-store';
import { HEALTHY_UPTIME_MS, RESTART_BACKOFF_MS } from './runner';

/** The verified files of the fast engine (engine-table.ts), as resolveEngines found them. */
export interface TinyAsrFiles {
  wasm: Record<TinyAsrVariant, string>;
  model: string;
  vad: string;
}

/** The process that holds the model (an Electron utilityProcess running resources/voice/tinyasr-worker.mjs). */
export interface AsrChild {
  post(message: unknown): void;
  kill(): void;
  /** Called once, right after the spawn. */
  on(message: (m: unknown) => void, exit: () => void): void;
}

export type TinyAsrOutcome = { ok: true; text: string } | { ok: false; reason: 'timeout' | 'error' | 'missing' | 'aborted' };
export interface TinyAsrJobOptions {
  context: TinyAsrContext;
  signal?: AbortSignal;
  timeoutMs: number;
}
/** What the voice service needs of the fast engine (tests give it a double). */
export interface TinyAsrHost {
  readonly ready: boolean;
  /** Crashed too many times: nothing runs until the next stop() + start(). */
  readonly gaveUp: boolean;
  start(files: TinyAsrFiles): Promise<boolean>;
  transcribe(pcm: Int16Array, o: TinyAsrJobOptions): Promise<TinyAsrOutcome>;
  stop(): Promise<void>;
}

export interface TinyAsrEngineOptions {
  spawn(): AsrChild;
  processors?: number;
  /** Whether this runtime accepts a build (default: WebAssembly.validate on the file). */
  usable?(file: string): boolean;
  loadTimeoutMs?: number;
  log?: Log;
  onStart?(): void;
  onCrash?(): void;
  onGaveUp?(): void;
}

interface Job {
  id: number;
  pcm: Float32Array;
  context: TinyAsrContext;
  timeoutMs: number;
  done(r: TinyAsrOutcome): void;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const LOAD_TIMEOUT_MS = 30_000;

const wasmUsable = (file: string): boolean => {
  try {
    return WebAssembly.validate(fs.readFileSync(file));
  } catch {
    return false;
  }
};

/**
 * TinyASR kept loaded in its own process: the decode is one synchronous call, so it never runs in main. One job at a
 * time; an abort answers at once (a running decode finishes and is dropped); a job past its deadline kills the process;
 * a process that dies is started again with backoff, up to the same limit as the other engines.
 */
export class TinyAsrEngine implements TinyAsrHost {
  readonly #o: TinyAsrEngineOptions;
  #files: TinyAsrFiles | undefined;
  #key: string | undefined;
  #child: AsrChild | undefined;
  #ready = false;
  #loading: Promise<boolean> | undefined;
  #loaded: ((ok: boolean) => void) | undefined;
  #loadTimer: ReturnType<typeof setTimeout> | undefined;
  #restartTimer: ReturnType<typeof setTimeout> | undefined;
  #queue: Job[] = [];
  #active: Job | undefined;
  #crashes = 0;
  #readyAt = 0;
  #gaveUp = false;
  #nextId = 0;

  constructor(o: TinyAsrEngineOptions) {
    this.#o = o;
  }

  get ready(): boolean {
    return this.#ready;
  }

  get gaveUp(): boolean {
    return this.#gaveUp;
  }

  /** Resolves true once the model is loaded. The same files: the running (or loading) process is kept. */
  start(files: TinyAsrFiles): Promise<boolean> {
    const key = JSON.stringify(files);
    if (key === this.#key && !this.#gaveUp) return this.#loading ?? Promise.resolve(this.#ready);
    this.#end('aborted');
    this.#files = files;
    this.#key = key;
    this.#crashes = 0;
    this.#gaveUp = false;
    return this.#spawn();
  }

  transcribe(pcm: Int16Array, o: TinyAsrJobOptions): Promise<TinyAsrOutcome> {
    if (o.signal?.aborted) return Promise.resolve({ ok: false, reason: 'aborted' });
    if (!this.#files) return Promise.resolve({ ok: false, reason: 'missing' });
    if (this.#gaveUp) return Promise.resolve({ ok: false, reason: 'error' });
    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i]! / 32768;
    return new Promise((resolve) => {
      const onAbort = () => {
        // still waiting: it never reaches the worker
        this.#queue = this.#queue.filter((j) => j !== job);
        job.done({ ok: false, reason: 'aborted' });
      };
      const job: Job = {
        id: ++this.#nextId,
        pcm: samples,
        context: o.context,
        timeoutMs: o.timeoutMs,
        settled: false,
        done: (r) => {
          if (job.settled) return;
          job.settled = true;
          o.signal?.removeEventListener('abort', onAbort);
          resolve(r);
        },
      };
      o.signal?.addEventListener('abort', onAbort, { once: true });
      this.#queue.push(job);
      this.#pump();
    });
  }

  stop(): Promise<void> {
    this.#end('aborted');
    this.#files = undefined;
    this.#key = undefined;
    this.#gaveUp = false;
    return Promise.resolve();
  }

  #plan(files: TinyAsrFiles): TinyAsrPlan | undefined {
    const usable = this.#o.usable ?? wasmUsable;
    return tinyAsrPlan(this.#o.processors ?? os.availableParallelism(), (v) => usable(files.wasm[v]));
  }

  #spawn(): Promise<boolean> {
    const files = this.#files!;
    const plan = this.#plan(files);
    if (!plan) return this.#failForGood();
    this.#loading = new Promise<boolean>((resolve) => (this.#loaded = resolve));
    const loading = this.#loading;
    try {
      const child = this.#o.spawn();
      this.#child = child;
      child.on(
        (m) => this.#onMessage(child, m),
        () => this.#onExit(child),
      );
      child.post({ type: 'load', wasm: files.wasm[plan.variant], model: files.model, vad: files.vad, threads: plan.threads });
      this.#loadTimer = setTimeout(() => this.#onExit(child), this.#o.loadTimeoutMs ?? LOAD_TIMEOUT_MS);
    } catch (e) {
      this.#o.log?.('voice: tinyasr spawn failed', { error: e instanceof Error ? e.message : String(e) });
      return this.#failForGood();
    }
    return loading;
  }

  #failForGood(): Promise<boolean> {
    this.#gaveUp = true;
    this.#settleLoad(false);
    for (const j of this.#queue.splice(0)) j.done({ ok: false, reason: 'error' });
    this.#o.onGaveUp?.();
    return Promise.resolve(false);
  }

  #settleLoad(ok: boolean): void {
    clearTimeout(this.#loadTimer);
    this.#loaded?.(ok);
    this.#loaded = undefined;
    this.#loading = undefined;
  }

  #onMessage(child: AsrChild, m: unknown): void {
    if (child !== this.#child || typeof m !== 'object' || m === null) return;
    const msg = m as { type?: unknown; id?: unknown; text?: unknown; message?: unknown; loadMs?: unknown; rssBytes?: unknown };
    if (msg.type === 'ready') {
      this.#ready = true;
      this.#readyAt = Date.now();
      this.#settleLoad(true);
      this.#o.log?.('voice: tinyasr ready', { loadMs: typeof msg.loadMs === 'number' ? Math.round(msg.loadMs) : -1 });
      this.#o.onStart?.();
      this.#pump();
    } else if (msg.type === 'result' || msg.type === 'error') {
      // the library's own message (never text nor audio): a load or decode failure says why
      if (msg.type === 'error') this.#o.log?.('voice: tinyasr error', { error: typeof msg.message === 'string' ? msg.message.slice(0, 200) : '' });
      const job = this.#active;
      if (!job || msg.id !== job.id) return;
      clearTimeout(job.timer);
      this.#active = undefined;
      job.done(msg.type === 'result' && typeof msg.text === 'string' ? { ok: true, text: msg.text } : { ok: false, reason: 'error' });
      this.#pump();
    }
  }

  #pump(): void {
    if (!this.#ready || this.#active) return;
    const job = this.#queue.shift();
    if (!job) return;
    this.#active = job;
    const child = this.#child!;
    job.timer = setTimeout(() => {
      job.done({ ok: false, reason: 'timeout' });
      // a decode cannot be interrupted: the process goes
      this.#onExit(child);
    }, job.timeoutMs);
    child.post({ type: 'transcribe', id: job.id, pcm: job.pcm, context: job.context });
  }

  /** The process died (or is being killed for not answering): the running job fails, the waiting ones stay. */
  #onExit(child: AsrChild): void {
    if (child !== this.#child) return;
    const wasHealthy = this.#ready && Date.now() - this.#readyAt >= HEALTHY_UPTIME_MS;
    this.#drop();
    const job = this.#active;
    this.#active = undefined;
    clearTimeout(job?.timer);
    job?.done({ ok: false, reason: 'error' });
    this.#o.onCrash?.();
    if (wasHealthy) this.#crashes = 0;
    const delay = RESTART_BACKOFF_MS[this.#crashes++];
    if (delay === undefined) {
      void this.#failForGood();
      return;
    }
    this.#restartTimer = setTimeout(() => void this.#spawn(), delay);
  }

  #drop(): void {
    const child = this.#child;
    this.#child = undefined;
    this.#ready = false;
    try {
      child?.kill();
    } catch {
      // already gone
    }
    this.#settleLoad(false);
  }

  /** Stops the process and answers every job. */
  #end(reason: 'aborted'): void {
    clearTimeout(this.#restartTimer);
    this.#drop();
    const jobs = [...(this.#active ? [this.#active] : []), ...this.#queue.splice(0)];
    this.#active = undefined;
    for (const j of jobs) {
      clearTimeout(j.timer);
      j.done({ ok: false, reason });
    }
  }
}
