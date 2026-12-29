import { splitSentences } from './tts';

/**
 * Speaks one sentence (a single line, no controls); resolves when its audio was handed over, and should resolve once
 * the signal aborts it. The queue does not rely on that: an aborted or timed-out sentence is left behind at once.
 */
export type Synth = (sentence: string, signal: AbortSignal) => Promise<void>;

export const SPEECH_QUEUE_MAX = 50;
/** A sentence that has not finished after base + per-char × length is aborted, so "falando" can never stick. */
export const SENTENCE_TIMEOUT_BASE_MS = 5_000;
export const SENTENCE_TIMEOUT_PER_CHAR_MS = 150;

export interface SpeechQueueOptions {
  timeouts?: { baseMs?: number; perCharMs?: number };
  /** Injectable timer functions (fake clocks in tests); default: the global ones. */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

const nonNegative = (v: number | undefined, fallback: number) => (v !== undefined && Number.isFinite(v) && v >= 0 ? v : fallback);

/**
 * Sentences waiting to be spoken, one at a time. `clear()` aborts the current one and drops the rest (barge-in and
 * "parar"). `onBusy(true)` when it starts, `onBusy(false)` once it is empty again. A sentence that fails, times out
 * or is aborted is skipped, even if the synth never settles.
 */
export class SpeechQueue {
  readonly #items: string[] = [];
  readonly #synth: Synth;
  readonly #onBusy: (busy: boolean) => void;
  readonly #baseMs: number;
  readonly #perCharMs: number;
  readonly #setTimeout: (fn: () => void, ms: number) => unknown;
  readonly #clearTimeout: (handle: unknown) => void;
  #running = false;
  #abort: AbortController | undefined;

  constructor(synth: Synth, onBusy: (busy: boolean) => void, options: SpeechQueueOptions = {}) {
    this.#synth = synth;
    this.#onBusy = onBusy;
    this.#baseMs = nonNegative(options.timeouts?.baseMs, SENTENCE_TIMEOUT_BASE_MS);
    this.#perCharMs = nonNegative(options.timeouts?.perCharMs, SENTENCE_TIMEOUT_PER_CHAR_MS);
    this.#setTimeout = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimeout = options.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  get busy(): boolean {
    return this.#running;
  }

  enqueue(text: string): void {
    for (const s of splitSentences(text)) {
      if (this.#items.length >= SPEECH_QUEUE_MAX) break;
      this.#items.push(s);
    }
    void this.#pump();
  }

  clear(): void {
    this.#items.length = 0;
    this.#abort?.abort();
  }

  #notify(busy: boolean): void {
    try {
      this.#onBusy(busy);
    } catch {
      // the UI callback cannot wedge the queue
    }
  }

  async #speak(sentence: string): Promise<void> {
    const ac = new AbortController();
    this.#abort = ac;
    const aborted = new Promise<void>((resolve) => ac.signal.addEventListener('abort', () => resolve(), { once: true }));
    let timer: unknown;
    try {
      timer = this.#setTimeout(() => ac.abort(), this.#baseMs + this.#perCharMs * sentence.length);
      const said = this.#synth(sentence, ac.signal);
      // a late rejection after an abort must not surface as an unhandled rejection
      Promise.resolve(said).catch(() => {});
      await Promise.race([said, aborted]);
    } catch {
      // a failed sentence is skipped; the engine reports its own error
    } finally {
      if (timer !== undefined) this.#clearTimeout(timer);
      if (this.#abort === ac) this.#abort = undefined;
    }
  }

  async #pump(): Promise<void> {
    if (this.#running || this.#items.length === 0) return;
    this.#running = true;
    this.#notify(true);
    while (this.#items.length > 0) await this.#speak(this.#items.shift()!);
    this.#running = false;
    this.#notify(false);
  }
}
