import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { type GgmlModel, WHISPER_PROMPT, WHISPER_STDOUT_MAX, encodeWav } from '@jarbas/voice';
import type { Log } from '../layout-store';
import type { WhisperVariant } from './engines';
import { PersistentChild, type PersistentOptions } from './runner';

/**
 * The persistent whisper engine (voz-fluida): ONE `whisper-server` of the verified whisper.cpp build kept loaded between
 * turns, so a turn no longer pays the process start, the CUDA init and the model load (~1 s of the ~2 s per call) and
 * the live partials can run on the GPU. Everything below is the threat note in code:
 *
 *  - The binary is `whisper-server` of the SAME hash-pinned tree as `whisper-cli` (engine-table.ts): it is looked up
 *    next to the verified CLI, never downloaded or guessed — a tree without it simply has no persistent engine.
 *  - It listens on 127.0.0.1 only (`--host`), on a random free port, and never anywhere else.
 *  - whisper-server v1.9.2 has NO authentication option, answers `Access-Control-Allow-Origin: *`, exposes `/load` (swap
 *    the model from any path) and serves a static folder. The one lever it has is `--request-path`: EVERY route (health,
 *    inference, load, the page) lives under that prefix. It is a random 128-bit per-launch secret, so a web page or a
 *    local process that finds the port still gets a 404 for everything; `--public` points to an empty directory so the
 *    static server has nothing to serve. After the start, the unprefixed routes are probed and a server that answers on
 *    them is refused (fail closed).
 *  - Audio travels in the request body (memory on both sides: without `--convert` the server writes no temp file) and the
 *    text in the response; nothing is written to disk and nothing leaves the loopback.
 *  - It is a voice child like the others (runner.ts): isolated cwd and environment, killed with the app.
 */
export const WHISPER_PERSISTENT = true;
export const SERVER_HOST = '127.0.0.1';
const SERVER_EXE = /^whisper-cli(\.exe)?$/i;

/** whisper-server's path next to the verified `whisper-cli` (same directory, same OS suffix); undefined for any other name. */
export function serverCommandFor(cliCommand: string): string | undefined {
  const m = /^(.*[\\/])([^\\/]+)$/.exec(cliCommand);
  if (!m) return undefined;
  const base = SERVER_EXE.exec(m[2]!);
  return base ? `${m[1]}whisper-server${base[1] ?? ''}` : undefined;
}

/** A fresh 128-bit per-launch secret as the route prefix ("/<32 hex>"). */
export function newRoutePrefix(bytes: () => Buffer = () => randomBytes(16)): string {
  return `/${bytes().toString('hex')}`;
}

/** Fixed argv: code-chosen values only. `prefix` is the secret route prefix; `publicDir` an EMPTY directory. */
export function serverArgs(o: { model: string; port: number; prefix: string; publicDir: string; threads: number }): string[] {
  return ['-m', o.model, '--host', SERVER_HOST, '--port', String(o.port), '--request-path', o.prefix, '--public', o.publicDir, '-l', 'pt', '-nt', '-t', String(o.threads)];
}

/** The multipart fields of one inference (whisper-server v1.9.2 /inference): plain text out, Portuguese, no timestamps. */
export function inferenceFields(stage: 'partial' | 'final', fast: boolean, prompt: string = WHISPER_PROMPT): Record<string, string> {
  const f: Record<string, string> = { response_format: 'text', language: 'pt', no_timestamps: 'true', temperature: '0.0' };
  // a command-length final and every live partial: greedy decoding without the temperature fallback (the CLI's `-bs 1 -nf`)
  if (fast || stage === 'partial') f.temperature_inc = '0.0';
  if (stage === 'final') f.prompt = prompt;
  return f;
}

/** A multipart/form-data body: the text fields, then the WAV as `file`. Values come from code, never from the renderer. */
export function multipartBody(fields: Record<string, string>, wav: Uint8Array, boundary: string): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="turn.wav"\r\nContent-Type: audio/wav\r\n\r\n`));
  parts.push(Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return Buffer.concat(parts);
}

/** A free loopback port (bound and released: the server binds it a moment later; a lost race is a failed start, retried). */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, SERVER_HOST, () => {
      const a = s.address();
      s.close(() => (a && typeof a === 'object' ? resolve(a.port) : reject(new Error('sem porta'))));
    });
  });
}

type HttpError = 'timeout' | 'aborted' | 'connection' | 'overflow';
type HttpResult = { ok: true; status: number; body: string } | { ok: false; error: HttpError };

/** One loopback request (never any other host), capped in bytes and time, abortable. */
function loopbackRequest(o: {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string | number>;
  body?: Buffer;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<HttpResult> {
  return new Promise((resolve) => {
    if (o.signal?.aborted) return resolve({ ok: false, error: 'aborted' });
    let done = false;
    const finish = (r: HttpResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const req = http.request(
      { host: SERVER_HOST, port: o.port, method: o.method, path: o.path, headers: o.headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (d: Buffer) => {
          bytes += d.length;
          if (bytes > WHISPER_STDOUT_MAX) {
            req.destroy();
            return finish({ ok: false, error: 'overflow' });
          }
          chunks.push(d);
        });
        res.on('end', () => finish({ ok: true, status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', () => finish({ ok: false, error: 'connection' }));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, error: 'timeout' });
    }, o.timeoutMs);
    const onAbort = () => {
      req.destroy();
      finish({ ok: false, error: 'aborted' });
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', () => finish({ ok: false, error: 'connection' }));
    req.end(o.body);
  });
}

export type ServerResult = { ok: true; text: string; cpu: boolean } | { ok: false; reason: 'aborted' | 'timeout' | 'error' | 'unavailable' };

/** What WhisperEngine needs of the persistent engine (a double in tests). */
export interface PersistentWhisper {
  readonly ready: boolean;
  readonly model: GgmlModel | undefined;
  transcribe(wav: Uint8Array, o: { stage: 'partial' | 'final'; fast: boolean; signal?: AbortSignal; timeoutMs: number; prompt?: string }): Promise<ServerResult>;
}

export interface WhisperServerOptions {
  /** `runDirOf(voiceDir, 'whisper-server')`: every (re)start runs in a fresh empty directory under it. */
  cwd: string;
  /** An EMPTY directory for `--public` (created here). */
  publicDir: string;
  threads?: number;
  log?: Log;
  /** How long a start may take to answer `/health` (the first CUDA run after a driver change takes ~20 s). Default 90 s. */
  healthTimeoutMs?: number;
  healthPollMs?: number;
  pickPort?(): Promise<number>;
  newPrefix?(): string;
  /** Tests: the server executable of a variant's CLI (default: `whisper-server` next to `whisper-cli`). */
  commandFor?(cliCommand: string): string | undefined;
  /** Tests: the child's spawn and restart scheduler. */
  childOptions?: Pick<PersistentOptions, 'spawnFn' | 'schedule' | 'now'>;
}

const NO_GPU = /no GPU found|no CUDA-capable device/i;
const WARMUP_SAMPLES = 8000;

/**
 * Owner of the persistent `whisper-server`: starts the first usable variant (CUDA first), waits for `/health`, keeps it
 * alive through the runner's restart backoff, serves `transcribe` while healthy and reports `ready` accordingly.
 */
export class WhisperServer implements PersistentWhisper {
  readonly #o: WhisperServerOptions;
  #child: PersistentChild | undefined;
  #healthy = false;
  #port = 0;
  #prefix = '';
  #model: GgmlModel | undefined;
  #variant: 'cuda' | 'cpu' | undefined;
  #noGpu = false;
  #gen = 0;

  constructor(o: WhisperServerOptions) {
    this.#o = o;
  }

  get ready(): boolean {
    return this.#healthy;
  }

  get model(): GgmlModel | undefined {
    return this.#healthy ? this.#model : undefined;
  }

  /** The loaded build is the CPU one (by choice or because CUDA found no device). */
  get cpu(): boolean {
    return this.#variant === 'cpu' || this.#noGpu;
  }

  get variant(): 'cuda' | 'cpu' | undefined {
    return this.#healthy ? this.#variant : undefined;
  }

  /**
   * Starts the server for `model` with the first variant that gets healthy. False: none did (the per-call CLI keeps
   * working). A running server is stopped first.
   */
  async start(variants: readonly WhisperVariant[], model: GgmlModel, modelPath: string): Promise<boolean> {
    await this.stop();
    const gen = ++this.#gen;
    for (const v of variants) {
      if (gen !== this.#gen) return false;
      const command = (this.#o.commandFor ?? serverCommandFor)(v.command);
      if (!command || !fs.existsSync(command)) {
        this.#log('voice: whisper-server unavailable', { variant: v.variant });
        continue;
      }
      if (await this.#launch(gen, { ...v, command }, model, modelPath)) return true;
      await this.#killChild();
    }
    return false;
  }

  async stop(): Promise<void> {
    this.#gen++;
    this.#healthy = false;
    this.#model = undefined;
    this.#variant = undefined;
    this.#noGpu = false;
    await this.#killChild();
  }

  async transcribe(wav: Uint8Array, o: { stage: 'partial' | 'final'; fast: boolean; signal?: AbortSignal; timeoutMs: number; prompt?: string }): Promise<ServerResult> {
    if (!this.#healthy) return { ok: false, reason: 'unavailable' };
    if (o.signal?.aborted) return { ok: false, reason: 'aborted' };
    const boundary = `----jarbas${randomBytes(12).toString('hex')}`;
    const body = multipartBody(inferenceFields(o.stage, o.fast, o.prompt), wav, boundary);
    const r = await loopbackRequest({
      port: this.#port,
      method: 'POST',
      path: `${this.#prefix}/inference`,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length },
      body,
      timeoutMs: o.timeoutMs,
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (r.ok && r.status === 200) return { ok: true, text: r.body, cpu: this.cpu };
    if (!r.ok && r.error === 'aborted') return { ok: false, reason: 'aborted' };
    if (!r.ok && r.error === 'timeout') return { ok: false, reason: 'timeout' };
    // refused / reset: the child is gone or restarting; the owner's restart makes it ready again
    if (!r.ok && r.error === 'connection') this.#healthy = false;
    return { ok: false, reason: 'error' };
  }

  async #launch(gen: number, v: WhisperVariant, model: GgmlModel, modelPath: string): Promise<boolean> {
    let port: number;
    try {
      port = await (this.#o.pickPort ?? freeLoopbackPort)();
      await fs.promises.mkdir(this.#o.publicDir, { recursive: true });
    } catch {
      return false;
    }
    if (gen !== this.#gen) return false;
    const prefix = (this.#o.newPrefix ?? newRoutePrefix)();
    this.#port = port;
    this.#prefix = prefix;
    this.#model = model;
    this.#variant = v.variant;
    this.#noGpu = false;
    const threads = this.#o.threads ?? Math.max(1, Math.min(8, os.availableParallelism() - 1));
    const args = [...v.argsPrefix, ...serverArgs({ model: modelPath, port, prefix, publicDir: this.#o.publicDir, threads })];
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      const child = new PersistentChild(
        { command: v.command, args, cwd: this.#o.cwd, extraEnv: v.extraEnv },
        {
          onStdout: () => {},
          onStderr: (t) => {
            if (NO_GPU.test(t)) this.#noGpu = true;
          },
          onStart: () => {
            this.#healthy = false;
            void this.#awaitHealthy(gen, port, prefix).then((ok) => {
              if (gen !== this.#gen) return settle(false);
              this.#healthy = ok;
              settle(ok);
              if (ok) void this.#warmup();
            });
          },
          onCrash: (attempt, reason) => {
            this.#healthy = false;
            this.#log('voice: whisper-server crashed', { variant: v.variant, attempt, reason });
            // a crash before the first healthy answer: this variant is not usable (the next one is tried)
            settle(false);
          },
          onGaveUp: () => {
            this.#healthy = false;
            this.#log('voice: whisper-server gave up', { variant: v.variant });
            settle(false);
          },
          ...(this.#o.childOptions ?? {}),
        },
      );
      this.#child = child;
      child.start();
    });
  }

  /** `/health` under the secret prefix answers 200; the UNprefixed routes must not (else the server is refused). */
  async #awaitHealthy(gen: number, port: number, prefix: string): Promise<boolean> {
    const deadline = Date.now() + (this.#o.healthTimeoutMs ?? 90_000);
    const poll = this.#o.healthPollMs ?? 250;
    while (Date.now() < deadline) {
      if (gen !== this.#gen) return false;
      const r = await loopbackRequest({ port, method: 'GET', path: `${prefix}/health`, timeoutMs: 2000 });
      if (r.ok && r.status === 200) {
        for (const bare of ['/health', '/']) {
          const open = await loopbackRequest({ port, method: 'GET', path: bare, timeoutMs: 2000 });
          if (open.ok && open.status === 200) {
            this.#log('voice: whisper-server answers without its secret prefix — refused', { route: bare === '/' ? 'root' : 'health' });
            return false;
          }
        }
        return true;
      }
      await new Promise((r) => setTimeout(r, poll));
    }
    return false;
  }

  /** A short silent request: the first real turn finds the CUDA kernels compiled and the model warm. */
  async #warmup(): Promise<void> {
    const t0 = Date.now();
    const r = await this.transcribe(encodeWav(new Int16Array(WARMUP_SAMPLES)), { stage: 'partial', fast: true, timeoutMs: 60_000 });
    this.#log('voice: whisper-server warm-up', { ok: r.ok, ms: Date.now() - t0 });
  }

  async #killChild(): Promise<void> {
    const c = this.#child;
    this.#child = undefined;
    await c?.stop();
  }

  #log(msg: string, extra: Record<string, unknown>): void {
    try {
      this.#o.log?.(msg, extra);
    } catch {
      // a failing log never changes the outcome
    }
  }
}
