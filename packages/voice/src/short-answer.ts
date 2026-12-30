import { spokenBare, spokenCardAnswer, spokenConfirm, spokenPermit } from './commands';
import { confirmBody, parseWhisperOutput, stripWakeWord } from './whisper-output';

/** Whether the parser knows this transcript as an answer (yes or no), with or without the wake word. */
export function readsAsAnswer(text: string): boolean {
  const said = parseWhisperOutput(text);
  return [said, confirmBody(said), stripWakeWord(said)].some((s) => !!(spokenCardAnswer(s) || spokenConfirm(s) || spokenBare(s)) || spokenPermit(s));
}

/** 300 ms at 16 kHz. */
export const RETRY_PAD_SAMPLES = 4800;
const NOISE_PEAK = 98;

/**
 * The clip with 300 ms of low noise on each side, for a second hearing of a short answer the engine could not read.
 * The noise is the same on every call, so the same clip is always heard the same way.
 */
export function padForRetry(pcm: Int16Array): Int16Array {
  const out = new Int16Array(pcm.length + 2 * RETRY_PAD_SAMPLES);
  let seed = 1;
  const noise = () => Math.round((((seed = (seed * 48271) % 2147483647) / 2147483647) * 2 - 1) * NOISE_PEAK);
  for (let i = 0; i < RETRY_PAD_SAMPLES; i++) out[i] = noise();
  out.set(pcm, RETRY_PAD_SAMPLES);
  for (let i = RETRY_PAD_SAMPLES + pcm.length; i < out.length; i++) out[i] = noise();
  return out;
}
