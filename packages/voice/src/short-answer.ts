import { spokenBare, spokenCardAnswer, spokenConfirm, spokenPermit } from './commands';
import { foldText } from './text';
import { confirmBody, parseWhisperOutput, stripWakeWord } from './whisper-output';

const readings = (text: string): string[] => {
  const said = parseWhisperOutput(text);
  return [said, confirmBody(said), stripWakeWord(said)];
};
const saysYes = (s: string): boolean => spokenCardAnswer(s)?.yes === true || spokenConfirm(s)?.kind === 'confirmo' || spokenBare(s) === 'sim' || spokenPermit(s);

/** Whether the parser knows this transcript as an answer (yes or no), with or without the wake word. */
export function readsAsAnswer(text: string): boolean {
  return readings(text).some((s) => saysYes(s) || !!(spokenCardAnswer(s) || spokenConfirm(s) || spokenBare(s)));
}

/** A word that refuses, stops or puts a condition, in a first hearing that was otherwise unreadable. */
const HOLDS_BACK = /(?:^|[^a-z])(?:nao|nem|nunca|jamais|neg[a-z]*|recus[a-z]*|cancel[a-z]*|par[ae]|espera[a-z]*|calma|mas|depois|so)(?![a-z])/;

/**
 * Whether the second hearing may stand in for the first: it must be an answer, and it is never a yes when the first one
 * held back ("Não alto ali." heard again as "Autorizo.").
 */
export function secondHearingCounts(first: string, second: string): boolean {
  if (!readsAsAnswer(second)) return false;
  return !readings(second).some(saysYes) || !HOLDS_BACK.test(foldText(first));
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
