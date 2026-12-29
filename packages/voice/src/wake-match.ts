import { WAKE_GREETINGS, WAKE_SPELLINGS } from './whisper-output';
import { foldText } from './text';

const WAKE = 'jarbas';
/**
 * `exact`: the matcher for a candidate whose stage-1 score was low (lote B): the model did not hear the word, so a
 * fuzzy whisper match ("Jarvas", "Jares", "jabas") is not enough — only the plain word counts.
 */
export interface WakeMatchOptions {
  exact?: boolean;
}
/** The shortest token the similarity rule looks at ("jabas" is 5; shorter ones are too easy to hit by chance). */
export const WAKE_MATCH_MIN_LEN = 5;
/** Greetings glued to the word by the recogniser ("eijarbas", "heyjarbas"). */
const GLUED_GREETINGS = ['ei', 'hey', 'oi'];
/**
 * Real Portuguese words one letter away from "jarbas" that the similarity rule would otherwise take for it
 * ("jarras": plural of jarra). The earlier HIGH finding (stripWakeWord took "Jamais" for the wake word) is why this is
 * an explicit deny-list on top of the rule: a verified wake must never come from an ordinary word.
 */
const NOT_THE_WORD: ReadonlySet<string> = new Set(['jarras']);

/** Levenshtein distance, early-out above `max` (tokens are a few letters: no need for anything smarter). */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]! <= max;
}

/** One folded a–z token: is it the wake word or a one-letter slip of it? Always starts with "j" ("barbas" never does). */
function isWakeToken(t: string): boolean {
  if (t.length < WAKE_MATCH_MIN_LEN || NOT_THE_WORD.has(t)) return false;
  if (WAKE_SPELLINGS.has(t)) return true;
  return t[0] === 'j' && within(t, WAKE, 1);
}

/**
 * Stage 2 of the two-stage wake: does what whisper heard in the window around the trigger contain "Jarbas"?
 * Accents, case and punctuation are folded away; the text is split into plain a–z tokens (look-alike letters from
 * other scripts split a token, they never match). A token matches when it is one of Whisper's known spellings
 * (WAKE_SPELLINGS) or starts with "j" and is at most one edit from "jarbas" and at least five letters long
 * ("jarvas", "jarbaz", "jabas"), also after a leading "d" ("djarbas") or a glued greeting ("eijarbas"). "barbas",
 * "jacaré", "garrafas", "jamais", "jabaquara", "carbonara" and "jarras" do not match.
 */
export function matchesWakeWord(text: string, opts?: WakeMatchOptions): boolean {
  if (typeof text !== 'string') return false;
  for (const token of foldText(text).split(/[^a-z]+/)) {
    if (token.length < WAKE_MATCH_MIN_LEN) continue;
    if (opts?.exact === true) {
      // exact: only the plain word, as the first token of a glued greeting too — no spelling variants, no one-letter slips
      if (token === WAKE) return true;
      for (const g of GLUED_GREETINGS) if (token === g + WAKE) return true;
      continue;
    }
    if (isWakeToken(token)) return true;
    if (token.startsWith('dj') && isWakeToken(token.slice(1))) return true;
    for (const g of GLUED_GREETINGS) if (token.startsWith(g) && isWakeToken(token.slice(g.length))) return true;
  }
  return false;
}

const LEADING_WORD = /^[^\p{L}\p{N}]*([\p{L}]+)[\s,.!?…:;—–-]*/u;

/**
 * The one-breath path (a verified transcript that is the whole command): what follows the wake word when the text STARTS
 * with it — its first word passes matchesWakeWord, optionally after one greeting (ei, oi, hey, e, ok, olá) — with the
 * following punctuation dropped and the first letter capitalised; undefined when the text does not start with the wake
 * word ("Jamais apague…", "Apague isso, Jarbas"). Not stripWakeWord: normal turns keep its allow-list.
 */
export function stripLeadingWakeToken(text: string, opts?: WakeMatchOptions): string | undefined {
  if (typeof text !== 'string') return undefined;
  let rest = text;
  for (let i = 0; i < 3; i++) {
    const m = LEADING_WORD.exec(rest);
    if (!m) return undefined;
    const after = rest.slice(m[0].length);
    if (matchesWakeWord(m[1]!, opts)) return after.length === 0 ? '' : after.charAt(0).toLocaleUpperCase('pt-BR') + after.slice(1);
    if (i < 2 && WAKE_GREETINGS.has(foldText(m[1]!))) rest = after;
    else return undefined;
  }
  return undefined;
}
