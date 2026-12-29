import os from 'node:os';
import { type GgmlModel, SAMPLE_RATE, WHISPER_PROMPT, WHISPER_STDOUT_MAX, encodeWav, whisperPrompt, whisperTimeoutMs } from '@jarbas/voice';
import type { Log } from '../layout-store';
import type { EngineSet } from './engines';
import { type RunResult, runOnce } from './runner';
import type { PersistentWhisper } from './whisper-server';

/**
 * Hotfix voz-turno: a command-length final pass decodes greedily (`-bs 1`: beam size 1 instead of whisper-cli's default
 * 5) and without the temperature fallback (`-nf`, `--no-fallback`: no re-decoding at higher temperatures when a segment
 * looks unsure) — on `medium` that is most of the wait after a short command. Both are options of whisper-cli's own
 * argument parser (examples/cli) in the pinned v1.9.2 (engine-table.ts); this repo carries no engine sources to check
 * them against, so they sit behind this switch (false: the previous argv, byte for byte).
 */
export const WHISPER_FAST_FINAL = true;
/** Finals up to this much audio are command-length (fast decoding); longer dictations keep the default beam search. */
export const WHISPER_FAST_FINAL_MAX_MS = 10_000;

/**
 * Fixed argv (spec §3): Portuguese, no translation, WAV on stdin (`-f -`: the audio never touches the disk), no
 * timestamps, no progress or colours (`-np`); the final pass gets the domain prompt and, when `fast` (a command-length
 * turn), `-bs 1 -nf`. Every value comes from code or the verified engine set — nothing from the renderer.
 *
 * Fix voz-real: `-of out` is REQUIRED with stdin. whisper-cli v1.9.2 names its output after the input, so `-f -` alone
 * means `--output-file -` (stdout reserved for output files): it decodes the whole turn and prints NOTHING — every
 * real final came back empty ("não entendi, repete"). With an output name and no `-o*` format it prints the
 * transcript and writes no file (and the cwd is the per-call scratch directory anyway).
 *
 * R6 (Plan 3B): the CUDA run goes without `-np` (`--no-prints` can swallow the CUDA error lines, and a broken GPU then
 * reads as a plain failure or an empty transcript). The prints go to stderr; the transcript stays alone on stdout.
 */
export function whisperArgs(model: string, threads: number, stage: 'partial' | 'final', fast = false, cuda = false, prompt: string = WHISPER_PROMPT): string[] {
  const base = ['-m', model, '-f', '-', '-of', 'out', '-l', 'pt', '-nt', ...(cuda ? [] : ['-np']), '-t', String(threads)];
  if (stage !== 'final') return base;
  return fast ? [...base, '--prompt', prompt, '-bs', '1', '-nf'] : [...base, '--prompt', prompt];
}

const audioMsOf = (samples: number): number => Math.ceil((samples * 1000) / SAMPLE_RATE);

export type WhisperOutcome = { ok: true; text: string; cpu: boolean } | { ok: false; reason: 'timeout' | 'error' | 'missing' | 'aborted' };

/** The CUDA build ran on the CPU (no device): it works, the caption says "transcrição em CPU". */
const NO_GPU = /no GPU found|no CUDA-capable device/i;
/**
 * A CUDA build that could not start or run its runtime (driver, cudart/cuBLAS DLLs, device memory). Only real failure
 * lines: ggml's normal "ggml_cuda_init: found 1 CUDA devices" banner on a run that failed for another reason must not
 * switch to the CPU build.
 */
const CUDA_FAILURE = /CUDA error|failed to initialize CUDA|cudaMalloc failed|cublas\w* (error|failed)|nvcuda\.dll|cudart64\S* (was )?not found/i;
/** Windows loader failures (STATUS_DLL_NOT_FOUND, STATUS_ENTRYPOINT_NOT_FOUND, STATUS_INVALID_IMAGE_FORMAT), unsigned and signed. */
const LOAD_FAILURE_CODES: ReadonlySet<number> = new Set([0xc0000135, 0xc0000139, 0xc000007b, 0xc0000135 - 2 ** 32, 0xc0000139 - 2 ** 32, 0xc000007b - 2 ** 32]);

/**
 * Whether a failed run of the CUDA build means "CUDA does not work here" (→ the CPU build from then on): a CUDA/cuBLAS
 * message on stderr, or the binary failing to load. A timeout, an abort or an output overflow never is.
 */
export function isCudaFailure(r: RunResult): boolean {
  if (r.timedOut || r.error === 'timeout' || r.error === 'aborted' || r.error === 'output_overflow') return false;
  if (r.error === 'spawn_failed') return true;
  if (r.code === 0) return false;
  return (r.code !== null && LOAD_FAILURE_CODES.has(r.code)) || CUDA_FAILURE.test(r.stderr);
}

export interface WhisperOptions {
  set(): EngineSet;
  /** `runDirOf(voiceDir, 'whisper')`: each call runs in a fresh empty directory under it (Task 6). */
  cwd: string;
  threads?: number;
  run?: typeof runOnce;
  /** Default: the controller's shared `whisperTimeoutMs` (the final's 20 s floor included). */
  timeoutFor?(samples: number, stage: 'partial' | 'final'): number;
  /** The CUDA build failed to run: from now on only the CPU build (once). */
  onCudaFailed?(): void;
  /** Main-process log: one line per call, codes and numbers only (never text, paths or audio). */
  log?: Log;
  /** Tests: the clock of the per-call `ms`. */
  now?(): number;
  /**
   * voz-fluida: the persistent engine (whisper-server kept loaded). While it is ready and holds the asked model it takes
   * every call — partials included, on the GPU — and the per-call CLI below stays as the fallback for a final.
   */
  server?(): PersistentWhisper | undefined;
  /** The session titles the app knows, read at each call: they join the final pass's prompt (whisperPrompt). */
  names?(): readonly string[];
}

/**
 * whisper-cli per call (spec §3): the CUDA build first; if it fails to run for a CUDA reason, the CPU build is tried at
 * once and used from then on (spec §6/§7). The audio goes in as a WAV on stdin, never through the disk. The signal kills
 * the child (a partial whose turn ended, mute, disable).
 *
 * Hotfix voz-turno: a partial (tiny, provisional) runs on the CPU build only — on the GPU it competed with the final
 * pass of the same turn (the final then waited for the partial's model load and run). No CPU build: no partial.
 */
export class WhisperEngine {
  readonly #o: WhisperOptions;
  #cudaBroken = false;

  constructor(o: WhisperOptions) {
    this.#o = o;
  }

  /** True once the CUDA build failed to run in this app session. */
  get cpuOnly(): boolean {
    return this.#cudaBroken;
  }

  /** The CUDA build is worth trying again (downloaded/verified again, or "reiniciar"). */
  retryCuda(): void {
    this.#cudaBroken = false;
  }

  #prompt(): string {
    return whisperPrompt(this.#o.names?.() ?? []);
  }

  /** `speechMs`: the audio from the speech start on (decides a command-length final; default the whole audio). */
  async transcribe(pcm: Int16Array, model: GgmlModel, stage: 'partial' | 'final', signal?: AbortSignal, speechMs?: number): Promise<WhisperOutcome> {
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    const srv = this.#o.server?.();
    if (srv?.ready && srv.model === model) {
      const r = await this.#viaServer(srv, pcm, model, stage, signal, speechMs);
      if (r) return r;
    }
    // a provisional pass only ever runs on the persistent engine or on the CPU `tiny` below; the live caption is skipped
    // (never a slow CPU pass of a bigger model) when the persistent engine is down
    if (stage === 'partial' && model !== 'tiny') return { ok: false, reason: 'error' };
    const set = this.#o.set();
    const modelPath = set.models[model];
    const variants = set.whisper.filter((v) => (stage === 'partial' ? v.variant === 'cpu' : !(v.variant === 'cuda' && this.#cudaBroken)));
    if (!modelPath || variants.length === 0) return { ok: false, reason: 'missing' };
    const wav = encodeWav(pcm);
    const threads = this.#o.threads ?? Math.max(1, Math.min(8, os.availableParallelism() - 1));
    const timeoutMs = (this.#o.timeoutFor ?? whisperTimeoutMs)(pcm.length, stage);
    const audioMs = audioMsOf(pcm.length);
    // command-length by what was said (the leading silence of a turn is not speech to decode)
    const spokenMs = speechMs !== undefined && Number.isFinite(speechMs) && speechMs >= 0 ? Math.min(speechMs, audioMs) : audioMs;
    const fast = WHISPER_FAST_FINAL && stage === 'final' && spokenMs <= WHISPER_FAST_FINAL_MAX_MS;
    const run = this.#o.run ?? runOnce;
    const now = this.#o.now ?? Date.now;
    for (const v of variants) {
      const t0 = now();
      const r = await run(
        { command: v.command, args: [...v.argsPrefix, ...whisperArgs(modelPath, threads, stage, fast, v.variant === 'cuda', this.#prompt())], cwd: this.#o.cwd, extraEnv: v.extraEnv },
        { stdin: wav, timeoutMs, maxStdout: WHISPER_STDOUT_MAX, ...(signal ? { signal } : {}) },
      );
      try {
        // the model's name (an enum), never its path; the exit code (-1: none — killed, timed out, not started)
        this.#o.log?.('voice: whisper call', { model, stage, variant: v.variant, ms: Math.max(0, Math.round(now() - t0)), exitCode: r.code ?? -1, audioMs, timeoutMs });
      } catch {
        // a failing log never changes the outcome
      }
      if (r.error === 'aborted' || signal?.aborted) return { ok: false, reason: 'aborted' };
      if (r.timedOut || r.error === 'timeout') return { ok: false, reason: 'timeout' };
      const clean = r.code === 0 && r.error === undefined;
      // exit 0, nothing transcribed and CUDA error lines: the GPU is broken, the turn is not "silence"
      const mute = clean && r.stdout.trim() === '' && CUDA_FAILURE.test(r.stderr);
      if (clean && !(v.variant === 'cuda' && mute)) return { ok: true, text: r.stdout, cpu: v.variant === 'cpu' || NO_GPU.test(r.stderr) };
      if (v.variant === 'cuda' && (mute || isCudaFailure(r))) {
        this.#cudaBroken = true;
        try {
          this.#o.onCudaFailed?.();
        } catch {
          // the caller's report cannot stop the CPU retry
        }
        continue;
      }
      return { ok: false, reason: 'error' };
    }
    return { ok: false, reason: 'error' };
  }

  /** One call on the persistent engine: its outcome, or undefined when it failed in a way the per-call CLI may still cover (a final). */
  async #viaServer(srv: PersistentWhisper, pcm: Int16Array, model: GgmlModel, stage: 'partial' | 'final', signal: AbortSignal | undefined, speechMs: number | undefined): Promise<WhisperOutcome | undefined> {
    const now = this.#o.now ?? Date.now;
    const audioMs = audioMsOf(pcm.length);
    const spokenMs = speechMs !== undefined && Number.isFinite(speechMs) && speechMs >= 0 ? Math.min(speechMs, audioMs) : audioMs;
    const fast = WHISPER_FAST_FINAL && stage === 'final' && spokenMs <= WHISPER_FAST_FINAL_MAX_MS;
    const timeoutMs = (this.#o.timeoutFor ?? whisperTimeoutMs)(pcm.length, stage);
    const t0 = now();
    const r = await srv.transcribe(encodeWav(pcm), { stage, fast, timeoutMs, prompt: this.#prompt(), ...(signal ? { signal } : {}) });
    try {
      // numbers and codes only, like the per-call line (never text, paths or audio)
      this.#o.log?.('voice: whisper call', { model, stage, variant: 'server', ms: Math.max(0, Math.round(now() - t0)), ok: r.ok, audioMs, timeoutMs });
    } catch {
      // a failing log never changes the outcome
    }
    if (r.ok) return { ok: true, text: r.text, cpu: r.cpu };
    if (r.reason === 'aborted' || signal?.aborted) return { ok: false, reason: 'aborted' };
    if (r.reason === 'timeout') return { ok: false, reason: 'timeout' };
    // the persistent engine failed (down, refused, 5xx): a final is retried once on the per-call CLI, a partial is skipped
    return stage === 'final' ? undefined : { ok: false, reason: 'error' };
  }
}
