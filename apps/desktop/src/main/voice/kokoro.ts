import type { KokoroVoice } from '@jarbas/protocol';
import type { PiperCommand } from './engines';
import { PiperEngine, type PiperOptions } from './piper';
import { NEUTRAL_SHAPE, type SpeechShape, playbackRate, synthSpeed } from './speech-shape';

/**
 * Kokoro-82M (kokoro-multi-lang v1.0) as a second speech engine. The wire protocol is Piper's — one sentence per stdin
 * line, raw 16-bit mono PCM on stdout, here at 24 kHz — so the same engine class (one sentence at a time, discard of an
 * aborted one, crash backoff) drives `resources/voice/kokoro-worker.mjs`, which runs the official sherpa-onnx Node addon
 * (CPU: the GPU belongs to Whisper).
 */
export const KOKORO_SAMPLE_RATE = 24_000;

/** The stock voicepacks used, by speaker id in k2-fsa's voices.bin (the model's own `id2speaker`). */
export const KOKORO_SPEAKER = { am_onyx: 17, bm_lewis: 27, pf_dora: 42, pm_alex: 43, pm_santa: 44 } as const;

/**
 * Jarbas's own voices: original blends of two stock male voicepacks (never a real person's voice), written into slot 53
 * (`em_santa`, a Spanish voice this app never uses) of a copy of voices.bin made by the worker at start. The Brazilian
 * half keeps the accent; am_onyx and bm_lewis bring the pitch down (measured: ~140 Hz for `jarbas`, ~110 and ~121 Hz for
 * the other two). Change the weights here to retune one (they must sum to 1).
 */
export const JARBAS_SLOT = 53;
type BlendVoice = 'jarbas' | 'jarbas_grave' | 'jarbas_britanico';
export const JARBAS_BLENDS: Readonly<Record<BlendVoice, readonly { voice: keyof typeof KOKORO_SPEAKER; weight: number }[]>> = {
  jarbas: [
    { voice: 'pm_alex', weight: 0.6 },
    { voice: 'pm_santa', weight: 0.4 },
  ],
  jarbas_grave: [
    { voice: 'pm_alex', weight: 0.5 },
    { voice: 'am_onyx', weight: 0.5 },
  ],
  jarbas_britanico: [
    { voice: 'pm_alex', weight: 0.5 },
    { voice: 'bm_lewis', weight: 0.5 },
  ],
};

/** Threads of the CPU synthesis: enough for ~0.4 real-time factor, leaving cores for the rest of the machine. */
export const KOKORO_THREADS = 6;

/** The worker's argv (after the fixed `--rt` / `--model-dir` of the engine set) for a voice, synthesized at `speed` (1 = the voice's own). */
export function kokoroArgs(voice: KokoroVoice, speed = 1): string[] {
  const common = [...(speed === 1 ? [] : ['--speed', speed.toFixed(3)]), '--threads', String(KOKORO_THREADS), '--lang', 'pt-br'];
  if (!(voice in JARBAS_BLENDS)) return ['--sid', String(KOKORO_SPEAKER[voice as Exclude<KokoroVoice, BlendVoice>]), ...common];
  const blend = JARBAS_BLENDS[voice as BlendVoice].map((b) => `${KOKORO_SPEAKER[b.voice]}:${b.weight}`).join(',');
  return ['--sid', String(JARBAS_SLOT), '--blend', `${JARBAS_SLOT}=${blend}`, ...common];
}

export interface KokoroOptions extends Omit<PiperOptions, 'cmd' | 'voice' | 'args'> {
  cmd(): PiperCommand | undefined;
  voice(): KokoroVoice;
  /** Rate and pitch (default: the voice's own). */
  shape?(): SpeechShape;
}

/** A sentence is done 150 ms after its audio stops arriving (the worker writes a whole sentence at once). */
const KOKORO_IDLE_MS = 150;

/**
 * Kokoro speaks about 8 dB quieter than Piper (measured: -22 dB with peaks at half scale, against -14 dB), so switching to it
 * made Jarbas sound weak. Twice the level, held at full scale.
 */
export const KOKORO_GAIN = 2;
export const louder = (pcm: Int16Array): Int16Array => pcm.map((v) => Math.max(-32_768, Math.min(32_767, v * KOKORO_GAIN)));

export function createKokoroEngine(o: KokoroOptions): PiperEngine {
  const { voice, shape = () => NEUTRAL_SHAPE, ...rest } = o;
  return new PiperEngine({
    idleMs: KOKORO_IDLE_MS,
    // a sentence lost to a dead worker rejects: the voice service speaks it with Piper
    strict: true,
    ...rest,
    onPcm: (pcm, sampleRate) => rest.onPcm(louder(pcm), sampleRate),
    voice: () => ({ model: voice(), sampleRate: playbackRate(KOKORO_SAMPLE_RATE, shape()) }),
    args: (v) => kokoroArgs(v.model as KokoroVoice, synthSpeed(shape())),
  });
}
