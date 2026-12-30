import { spokenBare, spokenCardAnswer, spokenConfirm, spokenPermit } from './commands';
import { confirmBody } from './whisper-output';

/**
 * Names TinyASR writes phonetically, put back by an explicit list of heard forms (whole words only, never a
 * similarity rule). Every form is something that is not ordinary Portuguese. Derived from the tuning half of the bench
 * command sentences (30/12/2026): add a form only after seeing it in a transcript.
 */
const FIXES: readonly (readonly [RegExp, string])[] = (
  [
    ['gerbas|gervas|jerbas|jargas|jarbus', 'Jarbas'],
    ['(?:cloud|clod|cl[aá]udio) (?:code|cod)', 'Claude Code'],
    ['(?:pool|pul|pulle) (?:request|requete|recast)', 'pull request'],
    ['kodex|kodes|cordex', 'Codex'],
    ['hermis|ermis|armis', 'Hermes'],
    ['open (?:code|cod|cot|tod|plod|corde)|open(?:cod|cot|tod|plod|corde)', 'opencode'],
    ['pnpn|pntn', 'pnpm'],
  ] as const
).map(([heard, name]) => [new RegExp(`(?<![\\p{L}\\p{N}])(?:${heard})(?![\\p{L}\\p{N}])`, 'giu'), name] as const);

/** How the utterance reads as an answer to a request: what a correction must never change. */
function answerReading(text: string): string {
  const body = confirmBody(text);
  return JSON.stringify([spokenCardAnswer(body), spokenConfirm(body), spokenBare(body), spokenPermit(body)]);
}

/**
 * The transcript with the known names spelled right. Yes/no words and numbers are not in the list, and a correction
 * that would change how the utterance reads as an approval (a mis-heard wake word becoming a real one in front of
 * "confirmo 2") is not applied at all.
 */
export function correctNames(text: string): string {
  let out = text;
  for (const [heard, name] of FIXES) out = out.replace(heard, name);
  return out === text || answerReading(out) === answerReading(text) ? out : text;
}
