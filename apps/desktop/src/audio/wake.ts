import { type MakeTensor, type ModelRunner, firstOutput } from './model-runner';

/** openWakeWord streaming constants (utils.AudioFeatures): 80 ms chunks, 3 hops of mel overlap, 76-frame windows. */
export const WAKE_CHUNK = 1280;
const MEL_OVERLAP = 480;
const MEL_BINS = 32;
const MEL_WINDOW = 76;
const EMBEDDINGS = 16;
const EMB_DIM = 96;
const MEL_KEEP = 120;
/**
 * The trained model's threshold (tools/wakeword/RESULTS.md, model metadata `jarbas.threshold`): 71 % detection of speakers/TTS engines
 * never seen in training and 0.9 false triggers/h on held-out synthetic speech (the previous model: 83.6 % on voices it knew). It is also the CEILING: no sensitivity makes the detector stricter.
 */
export const WAKE_THRESHOLD = 0.95;
/** The loosest threshold sensitivity 1 reaches (the previous model: 95 % detection, ~7 false triggers/h; the factory model's curve is in RESULTS.md). */
export const WAKE_THRESHOLD_MIN = 0.5;

/**
 * Sensitivity 0…0.5 keeps the measured threshold (0.95); above 0.5 it relaxes linearly down to 0.5 at sensitivity 1
 * (more detections, more false triggers — RESULTS.md's curve).
 */
export function wakeThreshold(sensitivity: number): number {
  const s = Number.isFinite(sensitivity) ? Math.max(0, Math.min(1, sensitivity)) : 0.5;
  const t = WAKE_THRESHOLD - Math.max(0, s - 0.5) * 2 * (WAKE_THRESHOLD - WAKE_THRESHOLD_MIN);
  return Math.max(WAKE_THRESHOLD_MIN, Math.min(WAKE_THRESHOLD, t));
}

/**
 * Two-stage mode: stage 1 only nominates candidates (whisper checks the words afterwards), so it runs far more
 * sensitive than the single-stage detector. Default sensitivity 0.5 → 0.08; sensitivity 1 → 0.03; sensitivity 0 → 0.30.
 * Real speaker→mic run (2026-11-16): at 0.30 most unseen voices never became a candidate (22/59 woke, only 5 candidates
 * rejected), while stage 2 on the persistent GPU engine costs ~150–380 ms and refused all 30 near-word controls.
 */
export const WAKE_THRESHOLD_TWO_STAGE = 0.08;
const WAKE_THRESHOLD_TWO_STAGE_MIN = 0.03;
const WAKE_THRESHOLD_TWO_STAGE_MAX = 0.3;

export function wakeThresholdTwoStage(sensitivity: number): number {
  const s = Number.isFinite(sensitivity) ? Math.max(0, Math.min(1, sensitivity)) : 0.5;
  const t =
    s >= 0.5
      ? WAKE_THRESHOLD_TWO_STAGE - (s - 0.5) * 2 * (WAKE_THRESHOLD_TWO_STAGE - WAKE_THRESHOLD_TWO_STAGE_MIN)
      : WAKE_THRESHOLD_TWO_STAGE + (0.5 - s) * 2 * (WAKE_THRESHOLD_TWO_STAGE_MAX - WAKE_THRESHOLD_TWO_STAGE);
  return Math.max(WAKE_THRESHOLD_TWO_STAGE_MIN, Math.min(WAKE_THRESHOLD_TWO_STAGE_MAX, t));
}

/**
 * The "Jarbas" detector (spec §2 stage 3), mirroring openWakeWord's streaming features: per 1280-sample chunk, the
 * melspectrogram of the chunk plus 480 samples of overlap (int16 scale, then x/10 + 2), one 96-d embedding of the last
 * 76 mel frames, and the classifier over the last 16 embeddings. Scores are 0 until 16 embeddings exist after reset.
 */
export class WakeWordPipeline {
  readonly #o: { mel: ModelRunner; embedding: ModelRunner; classifier: ModelRunner; tensor: MakeTensor };
  #pending = new Float32Array(0);
  #tail = new Float32Array(MEL_OVERLAP);
  #mel: Float32Array[] = [];
  #emb: Float32Array[] = [];
  #count = 0;

  constructor(o: { mel: ModelRunner; embedding: ModelRunner; classifier: ModelRunner; tensor: MakeTensor }) {
    this.#o = o;
    this.reset();
  }

  reset(): void {
    this.#pending = new Float32Array(0);
    this.#tail = new Float32Array(MEL_OVERLAP);
    this.#mel = Array.from({ length: MEL_WINDOW }, () => new Float32Array(MEL_BINS).fill(1));
    this.#emb = Array.from({ length: EMBEDDINGS }, () => new Float32Array(EMB_DIM));
    this.#count = 0;
  }

  async push(samples: Float32Array): Promise<number[]> {
    const buf = new Float32Array(this.#pending.length + samples.length);
    buf.set(this.#pending);
    buf.set(samples, this.#pending.length);
    const scores: number[] = [];
    let off = 0;
    for (; off + WAKE_CHUNK <= buf.length; off += WAKE_CHUNK) scores.push(await this.#chunk(buf.subarray(off, off + WAKE_CHUNK)));
    this.#pending = buf.slice(off);
    return scores;
  }

  async #chunk(chunk: Float32Array): Promise<number> {
    const { mel, embedding, classifier, tensor } = this.#o;
    const raw = new Float32Array(MEL_OVERLAP + WAKE_CHUNK);
    raw.set(this.#tail);
    raw.set(chunk, MEL_OVERLAP);
    this.#tail = chunk.slice(-MEL_OVERLAP);
    for (let i = 0; i < raw.length; i++) raw[i] = Math.round(Math.max(-1, Math.min(1, raw[i]!)) * 32767);
    const spec = firstOutput(await mel.run({ [mel.inputNames[0]!]: tensor('float32', raw, [1, raw.length]) }), mel);
    for (let f = 0; f + MEL_BINS <= spec.length; f += MEL_BINS) this.#mel.push(spec.slice(f, f + MEL_BINS).map((v) => v / 10 + 2));
    if (this.#mel.length > MEL_KEEP) this.#mel.splice(0, this.#mel.length - MEL_KEEP);
    const window = new Float32Array(MEL_WINDOW * MEL_BINS);
    this.#mel.slice(-MEL_WINDOW).forEach((frame, i) => window.set(frame, i * MEL_BINS));
    const emb = firstOutput(await embedding.run({ [embedding.inputNames[0]!]: tensor('float32', window, [1, MEL_WINDOW, MEL_BINS, 1]) }), embedding);
    this.#emb.push(emb.slice(0, EMB_DIM));
    this.#emb.shift();
    this.#count++;
    if (this.#count < EMBEDDINGS) return 0;
    const feats = new Float32Array(EMBEDDINGS * EMB_DIM);
    this.#emb.forEach((e, i) => feats.set(e, i * EMB_DIM));
    const score = firstOutput(await classifier.run({ [classifier.inputNames[0]!]: tensor('float32', feats, [1, EMBEDDINGS, EMB_DIM]) }), classifier);
    const s = score[0] ?? 0;
    return Number.isFinite(s) ? s : 0;
  }
}

/** Two detections in a row (2 × 80 ms = 160 ms, spec §2), then a refractory period (default 2 s = 25 chunks). */
export class ConsecutiveTrigger {
  #threshold: number;
  readonly #needed: number;
  readonly #refractory: number;
  #run = 0;
  #quiet = 0;

  constructor(o: { threshold: number; needed?: number; refractoryChunks?: number }) {
    this.#threshold = o.threshold;
    this.#needed = o.needed ?? 2;
    this.#refractory = o.refractoryChunks ?? 25;
  }

  setThreshold(t: number): void {
    this.#threshold = t;
  }

  /** Forgets a half-built run (a new utterance, a restarted capture); the refractory period is kept. */
  reset(): void {
    this.#run = 0;
  }

  push(score: number): boolean {
    if (this.#quiet > 0) {
      this.#quiet--;
      return false;
    }
    this.#run = score >= this.#threshold ? this.#run + 1 : 0;
    if (this.#run < this.#needed) return false;
    this.#run = 0;
    this.#quiet = this.#refractory;
    return true;
  }
}
