import { type Synth, safeCut, sanitizeSpoken } from '@jarbas/voice';
import type { PiperCommand } from './engines';
import { type CrashReason, PersistentChild } from './runner';

/** Fixed argv (spec §4): the verified voice model, raw 16-bit mono PCM on stdout at the voice's sample rate. */
/** `speed` (1 = the voice's own pace): Piper takes its inverse, the length of each sound. */
export const piperArgs = (model: string, speed = 1): string[] => ['--model', model, '--output-raw', ...(speed === 1 ? [] : ['--length_scale', (1 / speed).toFixed(3)])];

/** One stdin line is one utterance: a sentence is cut to this many UTF-16 units. */
export const PIPER_LINE_MAX = 1000;

/**
 * A sentence as exactly one Piper stdin line: CR/LF (and every other control or invisible mark) become spaces —
 * otherwise one sentence would be several utterances and the per-write stdout budget would be miscounted —, capped at
 * PIPER_LINE_MAX, trimmed. '' means "nothing to say" (never written).
 */
export function piperLine(sentence: string): string {
  const flat = typeof sentence === 'string' ? sentence.replace(/[\r\n]+/g, ' ') : '';
  const line = safeCut(sanitizeSpoken(flat), PIPER_LINE_MAX).trim();
  // nothing Piper can voice (":)", "—", "..."): it would write 0 bytes and the sentence would wait for audio that never comes
  return SPEAKABLE.test(line) ? line : '';
}

const SPEAKABLE = /[\p{L}\p{N}]/u;

/** Why the child went away: the runner's reasons (`hung`: a written line produced no audio within the discard cap). */
export type PiperCrashReason = CrashReason;

export interface PiperOptions {
  cmd(): PiperCommand | undefined;
  voice(): { model: string; sampleRate: number } | undefined;
  /** The child's argv after `argsPrefix` for this voice (default: Piper's `--model <model> --output-raw`; Kokoro's worker has its own, see kokoro.ts). */
  args?(voice: { model: string; sampleRate: number }): string[];
  /** `runDirOf(voiceDir, 'piper')`: every (re)start runs in a fresh empty directory under it (Task 6). */
  cwd: string;
  onPcm(pcm: Int16Array, sampleRate: number): void;
  onStart?(): void;
  onCrash?(attempt: number, reason: PiperCrashReason): void;
  onGaveUp?(): void;
  /** A sentence is done after this much stdout silence (default 250 ms); also how quiet the stray audio of an aborted one must go. */
  idleMs?: number;
  /** Tests: a fixed discard cap (default piperHungWaitMs of the written line). */
  discardMaxMs?: number;
  /** Tests: the discard cap for a written line of `chars` characters (wins over discardMaxMs). */
  discardMaxFor?(chars: number): number;
  /** Tests: the child's restart scheduler (the runner's backoff; default setTimeout). */
  schedule?(fn: () => void, ms: number): () => void;
  /**
   * A sentence that ends without any audio because the child died, a write failed or it never answered REJECTS instead of
   * resolving empty, so the caller (Kokoro: the voice service) can speak that sentence another way. Aborts and flushes
   * (barge-in, "parar") still resolve.
   */
  strict?: boolean;
  /** Last resort when a sentence never finishes (default 60 s; the speech queue's own timeout comes first). */
  maxSentenceMs?: number;
}

interface Sentence {
  done(): void;
  fail(e: Error): void;
  idle?: ReturnType<typeof setTimeout>;
  max?: ReturnType<typeof setTimeout>;
  /** Its line went to Piper's stdin (so its audio will come, whatever happens to the sentence). */
  written: boolean;
  /** Some of its audio arrived. */
  heard: boolean;
  /** Its line's length (the hung wait scales with it). */
  chars: number;
}

/** The stray audio of an aborted line is waited for at least this long when none of it has arrived yet. */
export const PIPER_DISCARD_MAX_MS = 10_000;
/** How long a written line may stay without any audio before Piper is taken as hung: longer lines get longer (Task 8 M-a). */
export const piperHungWaitMs = (chars: number): number => Math.max(PIPER_DISCARD_MAX_MS, 5000 + 150 * chars);

interface Discard {
  /** Some stray audio arrived: the window closes after idleMs of silence. */
  heard: boolean;
  idle?: ReturnType<typeof setTimeout>;
  cap: ReturnType<typeof setTimeout>;
}

/**
 * Piper as a persistent child (spec §4): one sanitized line per sentence on stdin, raw 16-bit PCM on stdout forwarded as
 * it arrives. A sentence ends when stdout goes quiet. An aborted sentence resolves at once; when its line was already
 * written, its audio is still coming: it is discarded (waited for until it has started and gone quiet), and the next
 * sentence is written only after that, so it is never cut or mixed with the old one.
 */
export class PiperEngine {
  readonly #o: PiperOptions;
  #child: PersistentChild | undefined;
  #current: Sentence | undefined;
  /** Set while the stray audio of an aborted line is being dropped. */
  #discard: Discard | undefined;
  /** The next sentence's write, waiting for the discard to end. */
  #waiting: (() => void) | undefined;
  #carry: number | undefined;

  constructor(o: PiperOptions) {
    this.#o = o;
  }

  /** Starts the child if the engine and the voice are verified and present. */
  ensure(): boolean {
    if (this.#child && (this.#child.running || this.#child.state === 'backoff')) return true;
    if (this.#child?.state === 'gave_up') return false;
    const cmd = this.#o.cmd();
    const voice = this.#o.voice();
    if (!cmd || !voice) return false;
    this.#child = new PersistentChild(
      { command: cmd.command, args: [...cmd.argsPrefix, ...(this.#o.args ? this.#o.args(voice) : piperArgs(voice.model))], cwd: this.#o.cwd, extraEnv: cmd.extraEnv },
      {
        onStdout: (b) => this.#onStdout(b),
        onStart: () => this.#o.onStart?.(),
        onCrash: (n, reason) => {
          this.#onChildGone();
          this.#o.onCrash?.(n, reason);
        },
        onGaveUp: () => {
          this.#onChildGone();
          this.#o.onGaveUp?.();
        },
        ...(this.#o.schedule ? { schedule: this.#o.schedule } : {}),
      },
    );
    this.#child.start();
    return this.#child.running || this.#child.state === 'backoff';
  }

  readonly synth: Synth = (sentence, signal) =>
    new Promise<void>((resolve, reject) => {
      if (!this.ensure()) return reject(new Error('piper indisponível'));
      const line = piperLine(sentence);
      if (line.length === 0 || signal.aborted) return resolve();
      this.flush();
      const cur: Sentence = { done: resolve, fail: reject, written: false, heard: false, chars: line.length };
      // a sentence that never finishes is treated like an aborted one (its late audio is discarded)
      cur.max = setTimeout(() => {
        if (this.#current !== cur) return;
        const written = cur.written;
        this.#finish(cur, true);
        if (written && !this.#discard) this.#startDiscard(cur.heard, cur.chars);
      }, this.#o.maxSentenceMs ?? 60_000);
      this.#current = cur;
      signal.addEventListener(
        'abort',
        () => {
          if (this.#current === cur) this.flush();
        },
        { once: true },
      );
      const write = () => {
        if (this.#current !== cur) return;
        if (this.#child?.write(`${line}\n`)) cur.written = true;
        else this.#finish(cur, true);
      };
      if (this.#discard) this.#waiting = write;
      else write();
    });

  /**
   * Drops the sentence being spoken (barge-in, "parar", the queue's timeout). If its line was written, the rest of its
   * audio is discarded as it arrives; a sentence still waiting for its turn is simply dropped.
   */
  flush(): void {
    const cur = this.#current;
    this.#finish();
    if (cur?.written && !this.#discard) this.#startDiscard(cur.heard, cur.chars);
  }

  /** The "reiniciar" button: forget the crash count and start again. */
  restart(): void {
    this.#finish();
    this.#endDiscard(false);
    if (this.#child) this.#child.restart();
    else this.ensure();
  }

  async stop(): Promise<void> {
    this.#finish();
    this.#endDiscard(false);
    const c = this.#child;
    this.#child = undefined;
    await c?.stop();
  }

  #startDiscard(heard: boolean, chars: number): void {
    const capMs = this.#o.discardMaxFor?.(chars) ?? this.#o.discardMaxMs ?? piperHungWaitMs(chars);
    const d: Discard = { heard, cap: setTimeout(() => this.#discard === d && this.#onDiscardCap(d), capMs) };
    this.#discard = d;
    // already heard: it may have ended too; a stretch of silence closes the window
    if (heard) this.#armDiscardIdle(d);
  }

  /**
   * The cap: still streaming stray audio → just stop waiting; no audio at all for a written line → Piper is hung: the
   * child is killed as a crash (`hung`) — restarted with the runner's backoff and counted toward its 3× limit, after
   * which the engine gives up until "reiniciar" (Task 8 M-b).
   */
  #onDiscardCap(d: Discard): void {
    if (d.heard) return this.#endDiscard(true);
    this.#finish(undefined, true);
    this.#endDiscard(false);
    this.#child?.fail('hung');
  }

  #armDiscardIdle(d: Discard): void {
    clearTimeout(d.idle);
    d.idle = setTimeout(() => this.#discard === d && this.#endDiscard(true), this.#o.idleMs ?? 250);
  }

  /** Ends the discard; `resume` runs the waiting write (otherwise it is dropped). */
  #endDiscard(resume: boolean): void {
    const d = this.#discard;
    this.#discard = undefined;
    this.#carry = undefined;
    if (d) {
      clearTimeout(d.idle);
      clearTimeout(d.cap);
    }
    const w = this.#waiting;
    this.#waiting = undefined;
    if (resume) w?.();
  }

  /** The child died: whatever it was saying is over; a waiting write tries now (and fails until it is back). */
  #onChildGone(): void {
    this.#finish(undefined, true);
    this.#endDiscard(true);
  }

  /** Ends `only` (or whatever is current) and resolves its promise (`lost`: in strict mode and with no audio heard, rejects it). */
  #finish(only?: Sentence, lost = false): void {
    const cur = this.#current;
    if (!cur || (only && cur !== only)) return;
    this.#current = undefined;
    this.#carry = undefined;
    clearTimeout(cur.idle);
    clearTimeout(cur.max);
    if (lost && this.#o.strict && !cur.heard) cur.fail(new Error('motor de fala sem áudio'));
    else cur.done();
  }

  #onStdout(b: Buffer): void {
    const d = this.#discard;
    if (d) {
      d.heard = true;
      return this.#armDiscardIdle(d);
    }
    const cur = this.#current;
    if (!cur?.written) return; // stray audio after the sentence ended: dropped
    cur.heard = true;
    let bytes = b;
    if (this.#carry !== undefined) {
      bytes = Buffer.concat([Buffer.from([this.#carry]), b]);
      this.#carry = undefined;
    }
    if (bytes.length % 2 === 1) {
      this.#carry = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (bytes.length > 0) {
      const pcm = new Int16Array(bytes.length / 2);
      for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readInt16LE(i * 2);
      const voice = this.#o.voice();
      if (voice) this.#o.onPcm(pcm, voice.sampleRate);
    }
    clearTimeout(cur.idle);
    cur.idle = setTimeout(() => this.#finish(cur), this.#o.idleMs ?? 250);
  }
}
