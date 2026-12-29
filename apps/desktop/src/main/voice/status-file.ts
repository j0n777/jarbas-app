import fs from 'node:fs';
import path from 'node:path';
import { type VoiceState, VoiceStatusFile } from '@jarbas/protocol';
import type { Log } from '../layout-store';

export interface VoiceStatusWriterOptions {
  /** At most one write per this many ms (default 1 s); the last state wins. */
  minIntervalMs?: number;
  now?(): number;
  log?: Log;
  /**
   * Where the new content is written before it is renamed over the file (default `<file>.tmp`). The desktop puts it
   * under `<voice>/run/`: the voice root may hold only its known entries (engines.ts `voiceRootClean`).
   */
  tmpFile?: string;
  /** Tests: the rename (default fs.promises.rename). */
  rename?(from: string, to: string): Promise<void>;
  /** A rename refused with EPERM/EBUSY (a reader has the file open on Windows) is retried once after this (default 50 ms). */
  retryDelayMs?: number;
}

const RETRY_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY']);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * `<dataDir>/voice/status.json` for `pnpm console voice status` (spec §6): phase, mic, engines and the CPU flag — codes
 * only, never heard/partial/detail text nor device labels (the strict VoiceStatusFile schema is the filter). Throttled;
 * written through a temporary file and a rename so a reader never sees half a file. Nothing here ever throws: a state
 * the schema refuses is logged and dropped; a failed write is logged and its state kept for the next write (unless a
 * newer one replaced it).
 */
export class VoiceStatusWriter {
  readonly #file: string;
  readonly #tmp: string;
  readonly #min: number;
  readonly #now: () => number;
  readonly #log: Log | undefined;
  readonly #rename: (from: string, to: string) => Promise<void>;
  readonly #retryMs: number;
  #pending: VoiceStatusFile | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #writing: Promise<void> = Promise.resolve();

  constructor(file: string, o: VoiceStatusWriterOptions = {}) {
    this.#file = file;
    this.#tmp = o.tmpFile ?? `${file}.tmp`;
    this.#min = o.minIntervalMs ?? 1000;
    this.#now = o.now ?? Date.now;
    this.#log = o.log;
    this.#rename = o.rename ?? ((a, b) => fs.promises.rename(a, b));
    this.#retryMs = o.retryDelayMs ?? 50;
  }

  write(s: VoiceState, cpuFallback: boolean): void {
    const r = VoiceStatusFile.safeParse({
      pid: process.pid,
      updatedAt: Math.max(0, Math.floor(this.#now())),
      phase: s.phase,
      mic: s.mic,
      enabled: s.enabled,
      muted: s.muted,
      engines: { whisper: s.engines?.whisper, piper: s.engines?.piper, wake: s.engines?.wake },
      cpuFallback,
    });
    if (!r.success) {
      this.#log?.('voice: status refused');
      return;
    }
    this.#pending = r.data;
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined;
      void this.#write();
    }, this.#min);
  }

  /** Writes what is pending now (app close) and waits for every write in flight. */
  async flush(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#write();
  }

  #write(): Promise<void> {
    this.#writing = this.#writing.then(async () => {
      const data = this.#pending;
      if (!data) return;
      this.#pending = undefined;
      try {
        await fs.promises.mkdir(path.dirname(this.#tmp), { recursive: true });
        await fs.promises.mkdir(path.dirname(this.#file), { recursive: true });
        await fs.promises.writeFile(this.#tmp, `${JSON.stringify(data)}\n`);
        try {
          await this.#rename(this.#tmp, this.#file);
        } catch (e) {
          if (!RETRY_CODES.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
          await sleep(this.#retryMs);
          await this.#rename(this.#tmp, this.#file);
        }
      } catch (e) {
        this.#log?.('voice: status write failed', { error: e instanceof Error ? e.message : String(e) });
        await fs.promises.rm(this.#tmp, { force: true }).catch(() => {});
        // kept for the next write, unless a newer state arrived meanwhile
        this.#pending ??= data;
      }
    });
    return this.#writing;
  }
}
