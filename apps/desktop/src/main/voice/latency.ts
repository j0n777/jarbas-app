/**
 * The voice turn's stopwatch (voz-fluida): where the time between "the user stopped talking" and "Jarbas started
 * speaking" goes. Marks are taken by the service at the real events; the summary is numbers only (milliseconds) and is
 * logged by main once the first audio of the answer plays — it is how the live test reads the pipeline.
 */
export type LatencyMark = 'turn_open' | 'first_partial' | 'speech_end' | 'final_text' | 'brain_first' | 'audio_first';

export interface LatencySummary {
  /** Turn opened → first live caption shown. */
  firstPartialMs?: number;
  /** The user stopped (phrase closed) → final transcript. */
  finalMs?: number;
  /** Final transcript → the brain's first text (narration or answer). */
  brainMs?: number;
  /** The brain's first text → first audio samples handed to the player (Piper time to first sound). */
  ttsMs?: number;
  /** The user stopped → first audio: the number the user feels. */
  totalMs?: number;
}

export class LatencyTracker {
  readonly #now: () => number;
  #marks = new Map<LatencyMark, number>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** `turn_open` starts a fresh turn; any other mark counts the first time only. */
  mark(name: LatencyMark): void {
    if (name === 'turn_open') this.#marks.clear();
    if (!this.#marks.has(name)) this.#marks.set(name, this.#now());
  }

  has(name: LatencyMark): boolean {
    return this.#marks.has(name);
  }

  summary(): LatencySummary {
    const m = this.#marks;
    const span = (a: LatencyMark, b: LatencyMark): number | undefined => {
      const x = m.get(a);
      const y = m.get(b);
      return x === undefined || y === undefined || y < x ? undefined : Math.round(y - x);
    };
    const out: LatencySummary = {};
    const set = <K extends keyof LatencySummary>(k: K, v: number | undefined) => {
      if (v !== undefined) out[k] = v;
    };
    set('firstPartialMs', span('turn_open', 'first_partial'));
    set('finalMs', span('speech_end', 'final_text'));
    set('brainMs', span('final_text', 'brain_first'));
    set('ttsMs', span('brain_first', 'audio_first'));
    set('totalMs', span('speech_end', 'audio_first'));
    return out;
  }

  /** The turn is accounted for: nothing more is marked until the next `turn_open`. */
  clear(): void {
    this.#marks.clear();
  }
}
