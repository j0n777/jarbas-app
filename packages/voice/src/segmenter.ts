import { FRAME_SAMPLES, SAMPLE_RATE } from './audio';

export interface VadSegmenterOptions {
  startThreshold?: number;
  endThreshold?: number;
  startFrames?: number;
  endFrames?: number;
}

/**
 * Speech start/end from Silero's per-frame probability, with hysteresis (a click or one noisy frame never starts
 * speech; one quiet frame never ends it). Phrase closing (1200/800 ms / 20 s / 8 s) is `PhraseSegmenter`'s job.
 */
export class VadSegmenter {
  readonly #start: number;
  readonly #end: number;
  readonly #startFrames: number;
  readonly #endFrames: number;
  #speaking = false;
  #run = 0;

  constructor(o: VadSegmenterOptions = {}) {
    this.#start = o.startThreshold ?? 0.5;
    this.#end = o.endThreshold ?? 0.35;
    this.#startFrames = o.startFrames ?? 2;
    this.#endFrames = o.endFrames ?? 3;
  }

  get speaking(): boolean {
    return this.#speaking;
  }

  get startThreshold(): number {
    return this.#start;
  }

  get endThreshold(): number {
    return this.#end;
  }

  push(prob: number): 'start' | 'end' | undefined {
    const p = Number.isFinite(prob) ? prob : 0;
    if (!this.#speaking) {
      this.#run = p >= this.#start ? this.#run + 1 : 0;
      if (this.#run >= this.#startFrames) {
        this.#speaking = true;
        this.#run = 0;
        return 'start';
      }
      return undefined;
    }
    this.#run = p < this.#end ? this.#run + 1 : 0;
    if (this.#run >= this.#endFrames) {
      this.#speaking = false;
      this.#run = 0;
      return 'end';
    }
    return undefined;
  }

  reset(): void {
    this.#speaking = false;
    this.#run = 0;
  }
}

/**
 * Spec §3, adaptive (hotfix voz-turno): the phrase closes after PHRASE_END_SILENCE_SHORT_MS of silence following voice
 * while it holds less than PHRASE_SHORT_VOICE_MS of voiced audio ("Jarbas, abre…" + a pause to think is not the end),
 * and after PHRASE_END_SILENCE_LONG_MS once it is longer (a long dictation does not wait more than it must).
 */
export const PHRASE_END_SILENCE_SHORT_MS = 1200;
export const PHRASE_END_SILENCE_LONG_MS = 800;
export const PHRASE_SHORT_VOICE_MS = 1500;
/** The longest silence that can close a phrase (the controller's END_OF_PHRASE_MS). */
export const PHRASE_END_SILENCE_MS = PHRASE_END_SILENCE_SHORT_MS;
/** …or after this much time from the first voiced frame, whatever happens. */
export const PHRASE_MAX_MS = 20_000;
/** A turn with no voice at all in this long ends with nothing to transcribe. */
export const PHRASE_NO_VOICE_MS = 8_000;
/**
 * Fix voz-real: a word wake hands the turn the audio from the wake word on (`pre` frames, the hidden window's pre-roll).
 * Voice in the pre-roll becomes the phrase only when it still runs this long after the hand-over ("Jarbas, que dia…" in
 * one breath); a run that ends before that (the wake word alone, its tail) neither opens nor closes the phrase.
 */
export const PRE_ROLL_CARRY_MS = 256;

export interface PhraseSegmenterOptions extends VadSegmenterOptions {
  sampleRate?: number;
  /** Samples per VAD frame when `push` is not told (Silero at 16 kHz: 512 = 32 ms). */
  frameSamples?: number;
  /** End-of-phrase silence once the phrase is long (default PHRASE_END_SILENCE_LONG_MS). */
  endSilenceMs?: number;
  /** …while it is short (default PHRASE_END_SILENCE_SHORT_MS; `endSilenceMs` alone makes the silence fixed). */
  endSilenceShortMs?: number;
  /** Voiced audio that makes a phrase long (default PHRASE_SHORT_VOICE_MS). */
  shortVoiceMs?: number;
  maxPhraseMs?: number;
  noVoiceMs?: number;
}

/**
 * Sample offsets are counted from the start of the turn (construction or `reset`), half-open `[start, end)`.
 * - `voice`: speech began; `start` is the first frame of the run that started it (the audio to keep from).
 * - `phrase`: the phrase is closed; `end` is the end of the last voiced frame (`silence`) or the cap (`max`).
 * - `idle`: no voice in `noVoiceMs`; the turn ends with nothing to transcribe.
 */
export type PhraseEvent =
  | { kind: 'voice'; start: number }
  | { kind: 'phrase'; start: number; end: number; reason: 'silence' | 'max' }
  | { kind: 'idle' };

const positive = (v: number | undefined, fallback: number) => (v !== undefined && Number.isFinite(v) && v > 0 ? v : fallback);

/**
 * One listening turn, driven only by VAD probabilities and sample counts (no wall clock: deterministic and the same
 * for any frame size). After `phrase` or `idle` the turn is done and further frames are ignored until `reset`.
 */
export class PhraseSegmenter {
  readonly #vad: VadSegmenter;
  readonly #frame: number;
  readonly #endSilence: number;
  readonly #endSilenceShort: number;
  readonly #shortVoice: number;
  readonly #maxPhrase: number;
  readonly #noVoice: number;
  #pos = 0;
  #runStart = -1;
  #phraseStart = -1;
  #lastVoiceEnd = -1;
  #voiced = 0;
  #done = false;
  readonly #carry: number;
  /** Where the live audio begins (end of the pre-roll); -1 while only pre-roll frames came. */
  #gate = -1;
  /** A voice run that started in the pre-roll and is not confirmed yet: its first sample and voiced samples so far. */
  #held: { start: number; voiced: number } | undefined;

  constructor(o: PhraseSegmenterOptions = {}) {
    this.#vad = new VadSegmenter(o);
    const perMs = positive(o.sampleRate, SAMPLE_RATE) / 1000;
    this.#frame = Math.max(1, Math.floor(positive(o.frameSamples, FRAME_SAMPLES)));
    const long = positive(o.endSilenceMs, PHRASE_END_SILENCE_LONG_MS);
    this.#endSilence = Math.ceil(long * perMs);
    const short = o.endSilenceShortMs !== undefined || o.endSilenceMs === undefined ? positive(o.endSilenceShortMs, PHRASE_END_SILENCE_SHORT_MS) : long;
    this.#endSilenceShort = Math.ceil(short * perMs);
    this.#shortVoice = Math.ceil(positive(o.shortVoiceMs, PHRASE_SHORT_VOICE_MS) * perMs);
    this.#maxPhrase = Math.ceil(positive(o.maxPhraseMs, PHRASE_MAX_MS) * perMs);
    this.#noVoice = Math.ceil(positive(o.noVoiceMs, PHRASE_NO_VOICE_MS) * perMs);
    this.#carry = Math.ceil(PRE_ROLL_CARRY_MS * perMs);
  }

  /** Samples consumed in this turn. */
  get position(): number {
    return this.#pos;
  }

  get speaking(): boolean {
    return this.#vad.speaking;
  }

  /** Voiced audio in this turn (samples of the runs of voice, the quiet frames the hysteresis rides over excluded). */
  get voicedSamples(): number {
    return this.#voiced;
  }

  /** True once a phrase was closed or the turn went idle. */
  get done(): boolean {
    return this.#done;
  }

  /**
   * One VAD frame: its probability (0..1) and how many samples it covered (default, and for a negative or
   * fractional count: the frame size; 0 counts as 0). `pre`: the frame is pre-roll (audio from before the turn opened,
   * handed over by a word wake); honoured only at the head of the turn, before any live frame.
   */
  push(prob: number, samples?: number, pre = false): PhraseEvent | undefined {
    if (this.#done) return undefined;
    const n = samples !== undefined && Number.isInteger(samples) && samples >= 0 ? samples : this.#frame;
    const p = Number.isFinite(prob) ? prob : 0;
    const frameStart = this.#pos;
    const inPre = pre && this.#gate < 0;
    if (!inPre && this.#gate < 0) this.#gate = frameStart;
    this.#pos += n;

    // Where the current run of loud frames began (the start event comes on its 2nd frame; the audio starts on its 1st).
    if (!this.#vad.speaking) {
      if (p < this.#vad.startThreshold) this.#runStart = -1;
      else if (this.#runStart < 0) this.#runStart = frameStart;
    }
    const edge = this.#vad.push(p);

    let event: PhraseEvent | undefined;
    const voicedFrame = this.#vad.speaking && p >= this.#vad.endThreshold;
    /** This frame's voice was already counted into a held pre-roll run. */
    let counted = false;
    if (this.#held) {
      // a pre-roll run waiting for confirmation: it ends (the wake word alone) or outlives the carry (the command)
      if (edge === 'end') this.#held = undefined;
      else {
        if (voicedFrame) {
          this.#held.voiced += n;
          this.#lastVoiceEnd = this.#pos;
          counted = true;
        }
        if (this.#gate >= 0 && this.#pos - this.#gate >= this.#carry) {
          this.#phraseStart = this.#held.start;
          this.#voiced += this.#held.voiced;
          this.#held = undefined;
          event = { kind: 'voice', start: this.#phraseStart };
        }
      }
    } else if (edge === 'start') {
      const runStart = this.#runStart;
      const earlier = runStart >= 0 ? frameStart - runStart : 0;
      this.#runStart = -1;
      if (this.#phraseStart < 0 && inPre) {
        // started in the pre-roll: held until it outlives the carry
        this.#held = { start: runStart, voiced: earlier + (voicedFrame ? n : 0) };
        if (voicedFrame) this.#lastVoiceEnd = this.#pos;
        counted = true;
      } else {
        if (this.#phraseStart < 0) {
          this.#phraseStart = runStart;
          event = { kind: 'voice', start: this.#phraseStart };
        }
        // the earlier frames of the run that started the voice are voiced too
        this.#voiced += earlier;
      }
    }
    // A voiced frame of the phrase: speaking (or just started) and not one of the quiet frames the hysteresis rides over.
    if (!counted && !this.#held && this.#phraseStart >= 0 && voicedFrame) {
      this.#lastVoiceEnd = this.#pos;
      this.#voiced += n;
    }

    if (this.#phraseStart < 0) {
      if (!inPre && this.#pos - this.#gate >= this.#noVoice) {
        this.#done = true;
        this.#held = undefined;
        return { kind: 'idle' };
      }
      return event;
    }
    if (this.#pos - this.#phraseStart >= this.#maxPhrase) {
      this.#done = true;
      return { kind: 'phrase', start: this.#phraseStart, end: this.#phraseStart + this.#maxPhrase, reason: 'max' };
    }
    // Close on silence, but not on a frame that may be the first of a new voiced run (it would cut a returning voice).
    const endSilence = this.#voiced < this.#shortVoice ? this.#endSilenceShort : this.#endSilence;
    if (!this.#vad.speaking && p < this.#vad.startThreshold && this.#pos - this.#lastVoiceEnd >= endSilence) {
      this.#done = true;
      return { kind: 'phrase', start: this.#phraseStart, end: this.#lastVoiceEnd, reason: 'silence' };
    }
    return event;
  }

  /** A new turn: position back to 0, no voice yet. */
  reset(): void {
    this.#vad.reset();
    this.#pos = 0;
    this.#runStart = -1;
    this.#phraseStart = -1;
    this.#lastVoiceEnd = -1;
    this.#voiced = 0;
    this.#done = false;
    this.#gate = -1;
    this.#held = undefined;
  }
}
