import { foldText, safeCut, sanitizeSpoken } from './text';

/** Final transcripts go to the brain at most this long (brain_say's own limit). */
export const TRANSCRIPT_MAX = 20_000;
/** Partial (grey) captions are cut here; they never reach the brain or the history. */
export const PARTIAL_MAX = 500;
/** whisper-cli stdout looked at, at most (a 30 s turn prints a few KB; anything past this is ignored). */
export const WHISPER_STDOUT_MAX = 131_072;
/** `--prompt` of the final pass (spec §3): domain words Whisper would otherwise mishear. */
export const WHISPER_PROMPT = 'Jarbas, Claude Code, opencode, Codex, Hermes, sessão, confirmo, recuso, pnpm, commit, branch, merge, pull request.';

/** Whisper keeps only the last ~224 tokens of a prompt: the whole prompt, names included, stays well below that. */
export const WHISPER_PROMPT_MAX = 400;
const PROMPT_NAME_MAX = 40;
/** Never taken from a title: they would bias what Whisper hears as a spoken confirmation (or as the wake word). */
const PROMPT_RESERVED: ReadonlySet<string> = new Set(['confirmo', 'recuso']);

/** A title as plain words for the prompt (letters, digits, `. _ -`; bounded), without the reserved words. */
export function promptName(title: string): string {
  const plain = sanitizeSpoken(safeCut(title, 200)).replace(/[^\p{L}\p{N} ._-]+/gu, ' ');
  const kept = plain.split(/[ ]+/).filter((w) => w !== '' && !PROMPT_RESERVED.has(foldText(w)) && !isWakeWord(w.replace(/[._-]+$/, '')));
  return safeCut(kept.join(' '), PROMPT_NAME_MAX).trim();
}

/**
 * The final pass's prompt: the domain words plus the names of the sessions the app knows (first ones first), so "abre a
 * sessão X" is heard right. No usable name: exactly WHISPER_PROMPT.
 */
export function whisperPrompt(names: readonly string[]): string {
  const seen = new Set<string>();
  let list = '';
  for (const title of names) {
    const name = promptName(title);
    const key = foldText(name);
    if (!/[\p{L}\p{N}]/u.test(name) || seen.has(key)) continue;
    const next = list === '' ? name : `${list}, ${name}`;
    if (WHISPER_PROMPT.length + next.length + 2 > WHISPER_PROMPT_MAX) break;
    seen.add(key);
    list = next;
  }
  return list === '' ? WHISPER_PROMPT : `${WHISPER_PROMPT} ${list}.`;
}

/**
 * How Whisper writes the wake word, folded (foldText: lower case, no accents): an explicit allow-list, never a
 * similarity rule — "jamais", "juras", "jantas", "jarras", "jarros", "javas", "jabas" are Portuguese (or too close to
 * it) and must never be taken for the wake word (review voz-real r1: "Jamais apague esses arquivos" lost its "Jamais").
 * Built from the real-loop transcripts (Jarbas, Jaarbas, Jares, Jairbas, Jervas, Jarvis) and the fixtures (Jarvas,
 * Jarbis). Look-alike letters from other scripts are NOT folded here: "Jаrbas" with a Cyrillic "а" is not the wake word.
 */
export const WAKE_SPELLINGS: ReadonlySet<string> = new Set(['jarbas', 'jaarbas', 'jarvas', 'jarvis', 'jervas', 'jares', 'jarbis', 'jairbas']);

/** Greetings Whisper may print before the wake word ("Ei Jarbas", "E Jares", "Em Jairbas"), folded. */
export const WAKE_GREETINGS: ReadonlySet<string> = new Set(['ei', 'e', 'em', 'hey', 'hei', 'oi', 'ai', 'eai', 'ok', 'ola', 'alo', 'opa', 'fala']);
/** The only greeting allowed before the wake word on the confirmation path (the wake phrase "ei Jarbas"). */
const CONFIRM_GREETINGS: ReadonlySet<string> = new Set(['ei']);

const LEAD_SPACE = /^\s*/u;
const GREETING = /^([\p{L}]{1,4})[\s,.!…]+/u;
const WAKE_TOKEN = /^([\p{L}]{4,9})(?![\p{L}\p{N}])[\s,.!?…:;—–-]*/u;

/** Whether a word is one of Whisper's spellings of the wake word (WAKE_SPELLINGS, after foldText). */
export function isWakeWord(word: string): boolean {
  return WAKE_SPELLINGS.has(foldText(word));
}

/**
 * Where the text after ONE leading wake word starts (optionally after one of `greetings`), or undefined when the text
 * does not start with the wake word.
 */
function afterLeadingWake(text: string, greetings: ReadonlySet<string>): number | undefined {
  const at = (from: number): number | undefined => {
    const m = WAKE_TOKEN.exec(text.slice(from));
    return m && isWakeWord(m[1]!) ? from + m[0].length : undefined;
  };
  const sp = LEAD_SPACE.exec(text)![0].length;
  const g = GREETING.exec(text.slice(sp));
  if (g && greetings.has(foldText(g[1]!))) {
    const end = at(sp + g[0].length);
    if (end !== undefined) return end;
  }
  return at(sp);
}

/**
 * The confirmation path (orchestrator ruling, voz-real r1): the user approved "Jarbas, confirmo N" — at most ONE
 * leading wake word, optionally after "ei", is removed; any other greeting ("ok", "hey", "olá") stays, so the text is
 * not a bare `confirmo|recuso <n>` and spokenConfirm refuses it.
 */
export function confirmBody(text: string): string {
  const end = afterLeadingWake(text, CONFIRM_GREETINGS);
  return end === undefined ? text : text.slice(end);
}

/**
 * Fix voz-real: a word wake's turn now carries the wake word itself (the pre-roll), so the transcript usually starts
 * with it — "Jarbas, que dia é hoje?" → "Que dia é hoje?" (first letter capitalised when something was removed).
 * Only one leading occurrence of an allow-listed spelling (isWakeWord); "Jarbas." alone becomes "". The controller
 * calls it only for a turn opened by a word wake (never a clap's or a follow-up's).
 */
export function stripWakeWord(text: string): string {
  const end = afterLeadingWake(text, WAKE_GREETINGS);
  if (end === undefined) return text;
  const rest = text.slice(end).trimEnd();
  if (!/[\p{L}\p{N}]/u.test(rest)) return '';
  return rest.charAt(0).toLocaleUpperCase('pt-BR') + rest.slice(1);
}

/**
 * What Whisper "hears" in silence or noise (spec §3). Compared against the whole utterance only, folded and without
 * punctuation: "Obrigado." alone (or "Obrigado. Tchau.", only entries) is dropped, "obrigado pela ajuda" is speech.
 */
export const WHISPER_HALLUCINATIONS: readonly string[] = Object.freeze([
  'Legendas pela comunidade Amara.org',
  'Legenda Adriana Zanotto',
  'Obrigado.',
  'Obrigada.',
  'Obrigado por assistir.',
  'Tchau.',
  'Tchau, tchau.',
  'Inscreva-se no canal',
  'Até a próxima.',
]);

/**
 * A tag is removed when its `]` is at most MAX_TAG units after its `[`, i.e. the text inside is ≤ 63 characters:
 * `[BLANK_AUDIO]`, `[Música]`, `[00:00:00.000 --> 00:00:02.500]` (28 inside).
 */
const MAX_TAG = 64;
const ESC = 0x1b;

/** End (exclusive) of an ANSI CSI sequence whose `[` is at `open`: `ESC [ params* intermediates* final`. */
function csiEnd(line: string, open: number): number {
  let j = open + 1;
  while (j < line.length && line.charCodeAt(j) >= 0x30 && line.charCodeAt(j) <= 0x3f) j++;
  while (j < line.length && line.charCodeAt(j) >= 0x20 && line.charCodeAt(j) <= 0x2f) j++;
  if (j < line.length && line.charCodeAt(j) >= 0x40 && line.charCodeAt(j) <= 0x7e) j++;
  return j;
}
/** A hallucination is short; longer text is speech without looking further. */
const HALLUCINATION_SCAN_MAX = 1_000;
const HALLUCINATION_WORDS_MAX = 64;

const isAsciiSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0b || c === 0x0c;

/** Folded words only (letters and digits; everything else separates). */
function words(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (const ch of foldText(text.normalize('NFKC'))) {
    if (/^[\p{L}\p{N}]$/u.test(ch)) cur += ch;
    else if (cur) {
      out.push(cur);
      cur = '';
    }
  }
  if (cur) out.push(cur);
  return out;
}

const HALLUCINATION_WORDS: readonly (readonly string[])[] = WHISPER_HALLUCINATIONS.map(words);

/**
 * One line, already without its line break: square-bracket tags removed (timestamps, `[BLANK_AUDIO]`, `[Música]`),
 * a `[` that never closes on this line drops the rest of the line (a timestamp cut off by a timeout). A `[` whose `]`
 * is further than MAX_TAG stays literal. An ANSI CSI sequence (`ESC [ … final`) is removed, never taken as a tag.
 * Linear: `nextClose` only moves forward.
 */
function stripTags(line: string): string {
  const lastClose = line.lastIndexOf(']');
  let out = '';
  let from = 0;
  let nextClose = -1;
  for (let i = 0; i < line.length; i++) {
    if (line.charCodeAt(i) !== 0x5b /* [ */) continue;
    if (i > 0 && line.charCodeAt(i - 1) === ESC) {
      // an ANSI escape, not a tag: drop the sequence and keep the rest of the line
      const end = csiEnd(line, i);
      out += `${line.slice(from, i - 1)} `;
      from = end;
      i = end - 1;
      continue;
    }
    if (i > lastClose) {
      out += line.slice(from, i);
      return out;
    }
    if (nextClose < i) nextClose = line.indexOf(']', i);
    if (nextClose - i <= MAX_TAG) {
      out += `${line.slice(from, i)} `;
      i = nextClose;
      from = nextClose + 1;
    }
  }
  return out + line.slice(from);
}

/** Trim and collapse ASCII spaces/tabs (other whitespace is sanitizeSpoken's). */
function squeeze(text: string): string {
  let out = '';
  let pending = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (isAsciiSpace(c)) {
      pending = out.length > 0;
      continue;
    }
    if (pending) {
      out += ' ';
      pending = false;
    }
    out += text[i];
  }
  return out;
}

/** A whole line that is only a marker: `(música)`, `(risos)`; or only music/emphasis symbols: `♪ ♪`, `* *`. */
function isMarkerLine(line: string): boolean {
  if (line.length >= 2 && line.length <= MAX_TAG + 2 && line.startsWith('(') && line.endsWith(')')) return true;
  for (const ch of line) if (ch !== '♪' && ch !== '♫' && ch !== '*' && ch !== '#' && ch !== ' ') return false;
  return true;
}

/**
 * whisper-cli stdout (`-nt`, or with timestamps, possibly cut off) → one line of text. Untrusted input: bounded to
 * WHISPER_STDOUT_MAX, scanned in linear time without regular expressions.
 */
export function parseWhisperOutput(stdout: string): string {
  const s = safeCut(stdout, WHISPER_STDOUT_MAX);
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i <= s.length; i++) {
    const c = i < s.length ? s.charCodeAt(i) : 0x0a;
    if (c !== 0x0a && c !== 0x0d) continue;
    if (i > start) {
      const line = squeeze(stripTags(s.slice(start, i)));
      if (line.length > 0 && !isMarkerLine(line)) parts.push(line);
    }
    start = i + 1;
  }
  return parts.join(' ');
}

/** Only entries of the table, one after another ("Obrigado.", "Obrigado. Tchau.", "Tchau tchau tchau"). */
export function isHallucination(text: string): boolean {
  if (text.length > HALLUCINATION_SCAN_MAX) return false;
  const w = words(text);
  if (w.length === 0 || w.length > HALLUCINATION_WORDS_MAX) return false;
  // reach[i]: the first i words are a sequence of whole entries.
  const reach = new Uint8Array(w.length + 1);
  reach[0] = 1;
  for (let i = 0; i < w.length; i++) {
    if (!reach[i]) continue;
    for (const entry of HALLUCINATION_WORDS) {
      if (entry.length === 0 || i + entry.length > w.length) continue;
      let k = 0;
      while (k < entry.length && w[i + k] === entry[k]) k++;
      if (k === entry.length) reach[i + entry.length] = 1;
    }
  }
  return reach[w.length] === 1;
}

/** A transcript as it may reach the brain (`ok`), or why it is discarded (a code for the turn diagnostics). */
export type TranscriptVerdict = { outcome: 'ok'; text: string } | { outcome: 'empty' | 'hallucination' };

export function judgeTranscript(raw: string): TranscriptVerdict {
  const text = safeCut(sanitizeSpoken(parseWhisperOutput(raw)), TRANSCRIPT_MAX).trimEnd();
  if (text.length === 0) return { outcome: 'empty' };
  if (isHallucination(text)) return { outcome: 'hallucination' };
  return { outcome: 'ok', text };
}

/** The final transcript as it may reach the brain, or undefined (empty or a known hallucination: discarded). */
export function cleanTranscript(raw: string): string | undefined {
  const v = judgeTranscript(raw);
  return v.outcome === 'ok' ? v.text : undefined;
}
