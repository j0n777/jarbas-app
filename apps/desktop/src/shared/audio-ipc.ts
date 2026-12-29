/**
 * IPC of the hidden audio window (spec §1/§5). Both directions validated with these schemas: the audio preload before
 * sending and on receipt, main on receipt and before sending.
 *
 * Privacy by construction (spec §2): PCM leaves the window only as `pcm` — one 512-sample frame with its VAD probability
 * — and the page sends it only while main's `config.capture` is on. Outside a listening turn only events cross:
 * `wake {by, peakDb, outputDb}`, `playback`, `devices` and `error` (no mic level: nothing shows one yet). One exception
 * (two-stage wake, on by default): a word-wake candidate crosses as `wake_candidate` with the ~1.6 s around the trigger,
 * so main can check the words; main keeps it in memory for that one check only.
 *
 * Plan 3B.1 (the voice assistant): main may ask for ONE clip with `record {id, ms}` (the window answers, echoing `id`,
 * `recorded {pcm}` — exactly ms·16 samples, 0.5–4 s — or `record_failed {reason}` during a turn, while muted, without a
 * capture graph, with a clip in progress, or when the clip is cut or misses its `ms + 2 s` deadline) and turn a level meter on with `meter {on}` (`level {db}` at most ~4 per second, only
 * while on and outside a turn: a number, never audio). `recorded` is the only other way PCM leaves the window.
 *
 * Never import Node or Electron modules here: the audio preload bundles this file into a sandboxed script.
 */
import { VoiceDevice } from '@jarbas/protocol';
import { z } from 'zod';
import { CANDIDATE_MAX_SAMPLES, CANDIDATE_MIN_SAMPLES, RECORD_DEADLINE_SLACK_MS, RECORD_FAIL_REASONS, RECORD_ID_MAX, RECORD_MAX_MS, RECORD_MIN_MS } from './audio-limits';

export { CANDIDATE_MAX_SAMPLES, CANDIDATE_MIN_SAMPLES, RECORD_DEADLINE_SLACK_MS, RECORD_FAIL_REASONS, RECORD_ID_MAX, RECORD_MAX_MS, RECORD_MIN_MS };
export type { RecordFailReason } from './audio-limits';

export const IPC_AUDIO_TO_MAIN = 'jarbas:audio:a2m';
export const IPC_MAIN_TO_AUDIO = 'jarbas:audio:m2a';
/** One VAD frame (16 kHz, 32 ms): the only PCM shape the window may send (exactly this length, nothing else). */
export const PCM_FRAME_SAMPLES = 512;
const MODEL_MAX = 8 * 1024 * 1024;
const WASM_MAX = 32 * 1024 * 1024;

const int16 = (max: number) => z.custom<Int16Array>((v) => v instanceof Int16Array && v.length <= max, 'pcm');
const frame = z.custom<Int16Array>((v) => v instanceof Int16Array && v.length === PCM_FRAME_SAMPLES, 'pcm frame');
const float32 = (max: number) => z.custom<Float32Array>((v) => v instanceof Float32Array && v.length <= max, 'samples');
const bytes = (max: number) => z.custom<Uint8Array>((v) => v instanceof Uint8Array && v.byteLength <= max, 'bytes');
const db = z.number().finite().min(-120).max(20);
const unit = z.number().min(0).max(1);
const deviceId = z.string().min(1).max(256);
/** Plan 3B.1: correlates a `record` with its answer (main matches it; a stale answer is dropped). */
const recordId = z.number().int().min(1).max(RECORD_ID_MAX);
/** A `recorded` clip: 16 kHz Int16, between RECORD_MIN_MS and RECORD_MAX_MS long. */
const clip = z.custom<Int16Array>(
  (v) => v instanceof Int16Array && v.length >= (RECORD_MIN_MS * 16_000) / 1000 && v.length <= (RECORD_MAX_MS * 16_000) / 1000,
  'clip',
);

/** A `wake_candidate` clip: 16 kHz Int16, 0.2–2 s (the window sends ~1.6 s). */
const candidateClip = z.custom<Int16Array>((v) => v instanceof Int16Array && v.length >= CANDIDATE_MIN_SAMPLES && v.length <= CANDIDATE_MAX_SAMPLES, 'candidate clip');

export const AudioToMain = z.discriminatedUnion('type', [
  /** The page loaded: main answers with the models and the config (anything sent before would be lost). */
  z.object({ type: z.literal('hello') }).strict(),
  /**
   * Models loaded (the VAD always: without it the page reports `error model_failed`); `wake: false` when the wake-word
   * stage is off (no verified `jarbas.onnx`: claps only).
   */
  z.object({ type: z.literal('ready'), wake: z.boolean() }).strict(),
  /**
   * `peakDb`: the clap's peak or the frame level of the word; `outputDb`: what the player was playing (echo gate).
   * `claps: 3` (Plan 3R): three claps — main hands them to the routines and never opens a turn; absent = a double.
   */
  z.object({ type: z.literal('wake'), by: z.enum(['word', 'clap']), peakDb: db, outputDb: db, claps: z.literal(3).optional() }).strict(),
  /**
   * Two-stage word wake (config.wakeTwoStage): stage 1 crossed its threshold. Carries the last ~1.6 s of audio (the only
   * PCM that leaves the window outside a turn) for main to check with whisper; main uses it once and drops it — a
   * verified candidate becomes a normal word wake, a refused one disappears (the window's pre-roll is dropped).
   * `score`: stage 1's score (0–1). `complete`: sent at the speech segment's end, so the clip holds the whole utterance
   * (false: the 1.8 s mark of a longer one, or the no-segment fallback; absent = false).
   */
  z.object({ type: z.literal('wake_candidate'), peakDb: db, outputDb: db, score: unit, pcm: candidateClip, complete: z.boolean().optional() }).strict(),
  /**
   * One 512-sample frame of a listening turn with Silero's probability. `pre: true` (fix voz-real): a word wake's
   * pre-roll — audio from just before the wake word, sent only at the head of the turn that wake opened.
   */
  z.object({ type: z.literal('pcm'), samples: frame, prob: unit, pre: z.literal(true).optional() }).strict(),
  z.object({ type: z.literal('playback'), idle: z.boolean() }).strict(),
  z.object({ type: z.literal('devices'), inputs: z.array(VoiceDevice).max(32), outputs: z.array(VoiceDevice).max(32) }).strict(),
  /** Plan 3B.1: the clip main asked for with `record` — exactly ms·16 samples of 16 kHz PCM — and only then. */
  z.object({ type: z.literal('recorded'), id: recordId, pcm: clip }).strict(),
  /** `record` refused (a turn, mute, no capture graph, a clip in progress, a bad length) or interrupted (also by the deadline). */
  z.object({ type: z.literal('record_failed'), id: recordId, reason: z.enum(RECORD_FAIL_REASONS) }).strict(),
  /**
   * The loudest frame of the last ~256 ms (dBFS), while main's `meter` is on and outside a turn — and, voz-fluida, the
   * loudest frame of every ~64 ms during a captured turn.
   */
  z.object({ type: z.literal('level'), db }).strict(),
  z.object({ type: z.literal('error'), code: z.enum(['mic_denied', 'device_lost', 'model_failed', 'audio_failed']) }).strict(),
]);
export type AudioToMain = z.infer<typeof AudioToMain>;

export const MainToAudio = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('config'),
      /** Stream PCM to main (a listening turn). */
      capture: z.boolean(),
      /** Mute cuts the whole capture graph (spec §2): the worklet stops, nothing is analysed. */
      muted: z.boolean(),
      wakeWord: z.boolean(),
      claps: z.boolean(),
      /** Plan 3R: the clap detector's triple mode (a claps3 routine is enabled). Optional: absent = off. */
      claps3: z.boolean().optional(),
      wakeSensitivity: unit,
      /** Two-stage word wake: the window sends `wake_candidate` (with audio) instead of `wake` for a word. Optional: absent = off. */
      wakeTwoStage: z.boolean().optional(),
      clapSensitivity: unit,
      inputDeviceId: deviceId.nullable(),
      outputDeviceId: deviceId.nullable(),
      /**
       * 'inject' only under the test gate (JARBAS_TEST_VOICE with a temporary data dir; main decides): audio comes
       * from `inject` messages over a −60 dBFS noise floor instead of the microphone (getUserMedia is never called).
       */
      source: z.enum(['mic', 'inject']),
      /** Bumped by main to force the capture to restart (a removed device: back to the system default). */
      epoch: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      type: z.literal('models'),
      ortWasm: bytes(WASM_MAX),
      vad: bytes(MODEL_MAX),
      mel: bytes(MODEL_MAX).optional(),
      embedding: bytes(MODEL_MAX).optional(),
      wake: bytes(MODEL_MAX).optional(),
    })
    .strict(),
  z.object({ type: z.literal('play'), pcm: int16(48_000 * 20), sampleRate: z.number().int().min(8_000).max(48_000), /** The metallic effect, 0..1 (absent = none). */ robot: z.number().min(0).max(1).optional() }).strict(),
  z.object({ type: z.literal('stop_playback') }).strict(),
  z.object({ type: z.literal('chime') }).strict(),
  /** Review r1: main refused a word wake (echo-gated, a turn already open): the window drops its pending pre-roll. */
  z.object({ type: z.literal('drop_preroll') }).strict(),
  /** Plan 3B.1: record one clip of `ms` (the assistant's step ③, after the user's click). */
  z.object({ type: z.literal('record'), id: recordId, ms: z.number().int().min(RECORD_MIN_MS).max(RECORD_MAX_MS) }).strict(),
  /** Plan 3B.1: the level meter of step ② on or off. */
  z.object({ type: z.literal('meter'), on: z.boolean() }).strict(),
  /** TEST ONLY (source 'inject'): 16 kHz float samples played into the capture graph. */
  z.object({ type: z.literal('inject'), samples: float32(16_000 * 30) }).strict(),
]);
export type MainToAudio = z.infer<typeof MainToAudio>;

/** What the audio preload exposes as `window.jarbasAudio`. */
export interface AudioApi {
  send(msg: AudioToMain): void;
  on(cb: (msg: MainToAudio) => void): () => void;
}
