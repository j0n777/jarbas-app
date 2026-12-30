import { LOCAL_PHRASES } from './commands';
import { foldLookalike, foldText, safeCut, sanitizeSpoken } from './text';

/*
 * Plan 3R — the pure part of routines (spec §1/§3): phrase folding and matching, the daily trigger's arithmetic and the
 * list limits. No I/O, no clock of its own, and no dependency on @jarbas/protocol (this package has none): the shapes
 * are structural. The limits are kept equal to the protocol's (ROUTINES_MAX, ROUTINE_PHRASE_WORDS_MAX,
 * ROUTINE_DAILY_TOLERANCE_MS); the desktop's routine-store test checks that.
 */
export const ROUTINES_LIMIT = 20;
export const ROUTINE_PHRASE_WORDS = 5;
export const ROUTINE_DAILY_TOLERANCE = 10 * 60_000;
/** A transcript longer than this is cut before folding (a phrase is ≤ 60 characters anyway). */
export const ROUTINE_PHRASE_INPUT_MAX = 200;

const isWordChar = (ch: string): boolean => /^[\p{L}\p{N}]$/u.test(ch);

/** "Bom dia, Jarbas!" → "bom dia jarbas": lower case, no accents, letters and digits only, one space between words. */
export function foldPhrase(text: string): string {
  if (typeof text !== 'string') return '';
  const folded = foldText(sanitizeSpoken(safeCut(text, ROUTINE_PHRASE_INPUT_MAX)));
  let out = '';
  let gap = false;
  for (const ch of folded) {
    if (isWordChar(ch)) {
      if (gap && out.length > 0) out += ' ';
      gap = false;
      out += ch;
    } else gap = true;
  }
  return out;
}

export function phraseWordCount(text: string): number {
  const f = foldPhrase(text);
  return f.length === 0 ? 0 : f.split(' ').length;
}

/** The part of a routine this module reads (the protocol's Routine fits). */
export interface RoutineLike {
  id: string;
  enabled: boolean;
  trigger: { kind: string; text?: string };
  /** Only `brain_say` texts are read (brain_say_reserved). */
  actions?: readonly { kind: string; text?: string }[];
}

/**
 * A folded phrase without the assistant's name at either end ("jarbas bom dia", "ei jarbas bom dia" and "bom dia jarbas" are "bom dia"):
 * what two phrases are compared by. A phrase that is only the name stays as it is.
 */
export function phraseKey(folded: string): string {
  const words = folded.split(' ');
  if (words.length > 2 && (words[0] === 'ei' || words[0] === 'oi') && words[1] === 'jarbas') words.splice(0, 2);
  else if (words.length > 1 && words[0] === 'jarbas') words.shift();
  if (words.length > 1 && words[words.length - 1] === 'jarbas') words.pop();
  return words.join(' ');
}

/**
 * The id of the first enabled phrase routine equal (after folding) to the transcript, else equal once the assistant's name is left out
 * of both; always the whole utterance, never a part of it.
 */
export function matchPhrase(text: string, routines: readonly RoutineLike[]): string | undefined {
  const heard = foldPhrase(text);
  if (heard.length === 0) return undefined;
  const phrases = routines.flatMap((r) => (r.enabled && r.trigger.kind === 'phrase' && typeof r.trigger.text === 'string' ? [{ id: r.id, folded: foldPhrase(r.trigger.text) }] : []));
  const key = phraseKey(heard);
  return (phrases.find((p) => p.folded === heard) ?? phrases.find((p) => phraseKey(p.folded) === key))?.id;
}

/**
 * Local time. Today's hh:mm (epoch ms) when the routine is due now: now within [hh:mm, hh:mm + tolerance] and the last
 * dispatch (stamped at dispatch, so ≥ the due instant) before today's hh:mm. A missed time is never caught up later
 * (an 8:00 routine does not ring at 15:00); a clock set back does not repeat (lastRunAt ≥ due).
 */
export function nextDailyRun(t: { hour: number; minute: number }, now: number, lastRunAt: number | undefined, toleranceMs = ROUTINE_DAILY_TOLERANCE): number | undefined {
  if (!Number.isFinite(now) || !Number.isInteger(t.hour) || !Number.isInteger(t.minute) || t.hour < 0 || t.hour > 23 || t.minute < 0 || t.minute > 59) return undefined;
  const d = new Date(now);
  const due = new Date(d.getFullYear(), d.getMonth(), d.getDate(), t.hour, t.minute, 0, 0).getTime();
  if (now < due || now - due > toleranceMs) return undefined;
  if (lastRunAt !== undefined && lastRunAt >= due) return undefined;
  return due;
}

/**
 * Lote G, the interval trigger: due when it never ran (no `nextRunAt`) or its time has come. The answer is the NEXT run: now + N minutes
 * (never the missed slots added up): after a sleep of hours the routine runs once and the clock restarts, there is no catch-up storm.
 * A clock set back far enough to put `nextRunAt` more than one interval ahead is pulled back to now + N.
 */
export function nextIntervalRun(minutes: number, now: number, nextRunAt: number | undefined): { due: boolean; next: number } {
  const step = minutes * 60_000;
  if (!Number.isFinite(now) || !Number.isInteger(minutes) || minutes < 1) return { due: false, next: nextRunAt ?? now };
  if (nextRunAt === undefined || now >= nextRunAt) return { due: true, next: now + step };
  return { due: false, next: nextRunAt - now > step ? now + step : nextRunAt };
}

/** The local day as YYYY-MM-DD (the key of the interval's daily cap). */
export function localDayKey(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The interval runs already made today, and the counter after one more. */
export function bumpIntervalRuns(runs: { day: string; n: number } | undefined, now: number): { day: string; n: number } {
  const day = localDayKey(now);
  return runs && runs.day === day ? { day, n: runs.n + 1 } : { day, n: 1 };
}
export function intervalRunsToday(runs: { day: string; n: number } | undefined, now: number): number {
  return runs && runs.day === localDayKey(now) ? runs.n : 0;
}

export type RoutineProblemCode =
  | 'too_many'
  | 'duplicate_id'
  | 'phrase_empty'
  | 'phrase_words'
  | 'phrase_reserved'
  | 'phrase_duplicate'
  | 'claps3_duplicate'
  | 'start_duplicate'
  | 'brain_say_reserved';
export interface RoutineProblem {
  code: RoutineProblemCode;
  id?: string;
}

/** The local commands (commands.ts): a routine phrase equal to one would shadow what the user meant. */
export const RESERVED_PHRASES: ReadonlySet<string> = new Set(LOCAL_PHRASES);
const CONFIRM_VERBS = ['confirmo', 'recuso'];

/** Folded words. Reserved: the wake word alone, a local command or a confirmation, each also after "jarbas" / "ei jarbas" (as localCommand accepts). */
function isReserved(words: readonly string[]): boolean {
  let at = 0;
  if (words[0] === 'ei' && words[1] === 'jarbas') at = 2;
  else if (words[0] === 'jarbas') at = 1;
  if (at > 0 && words.length === at) return true;
  const rest = words.slice(at);
  return RESERVED_PHRASES.has(rest.join(' ')) || CONFIRM_VERBS.some((v) => rest[0]!.startsWith(v));
}

/**
 * A text the daemon could take as a confirmation (`confirmo N` / `recuso N`, which it answers before the brain): its
 * first word, folded (case, accents, punctuation, invisible marks, look-alike letters), starts with confirmo/recuso.
 * Wider than the daemon's own parser on purpose: a routine never confirms nor refuses anything (spec 3R §5).
 */
export function isConfirmLike(text: string): boolean {
  if (typeof text !== 'string') return false;
  const first = [...(foldPhrase(text).split(' ')[0] ?? '')].map(foldLookalike).join('');
  return CONFIRM_VERBS.some((v) => first.startsWith(v));
}

/**
 * The list limits of spec §2, over the whole list (disabled routines included): at most 20, unique ids, phrases with
 * 1–5 words after folding, unique after folding and never a reserved one (a local command or a confirmation), at most
 * one claps3 and one start trigger. The first routine keeps its phrase/trigger; the later duplicate is reported.
 * Phrases are compared without the assistant's name (phraseKey).
 * A `brain_say` action whose text reads as a confirmation (isConfirmLike) is brain_say_reserved (once per routine).
 */
export function routineProblems(routines: readonly RoutineLike[], o: { exactPhrases?: boolean } = {}): RoutineProblem[] {
  const out: RoutineProblem[] = [];
  if (routines.length > ROUTINES_LIMIT) out.push({ code: 'too_many' });
  const ids = new Set<string>();
  const phrases = new Set<string>();
  let claps3 = false;
  let start = false;
  for (const r of routines) {
    if (ids.has(r.id)) out.push({ code: 'duplicate_id', id: r.id });
    ids.add(r.id);
    const t = r.trigger;
    if (t.kind === 'phrase') {
      const f = foldPhrase(t.text ?? '');
      const words = f.length === 0 ? [] : f.split(' ');
      if (words.length === 0) out.push({ code: 'phrase_empty', id: r.id });
      else if (words.length > ROUTINE_PHRASE_WORDS) out.push({ code: 'phrase_words', id: r.id });
      else {
        // `exactPhrases`: the rule a file already on disk was saved under (the name counted); loading never gets stricter
        const key = o.exactPhrases ? f : phraseKey(f);
        if (isReserved(words) || isReserved(key.split(' '))) out.push({ code: 'phrase_reserved', id: r.id });
        else if (phrases.has(key)) out.push({ code: 'phrase_duplicate', id: r.id });
        else phrases.add(key);
      }
    } else if (t.kind === 'claps3') {
      if (claps3) out.push({ code: 'claps3_duplicate', id: r.id });
      claps3 = true;
    } else if (t.kind === 'start') {
      if (start) out.push({ code: 'start_duplicate', id: r.id });
      start = true;
    }
    if (r.actions?.some((a) => a.kind === 'brain_say' && isConfirmLike(a.text ?? ''))) out.push({ code: 'brain_say_reserved', id: r.id });
  }
  return out;
}
