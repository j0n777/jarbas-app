import { foldText, sanitizeSpoken } from './text';

/** Spoken commands handled by the main process itself (spec §3): never sent to the brain. */
export type LocalCommand = 'parar' | 'cancela' | 'repete' | 'ilha' | 'abrir';

const LOCAL_INPUT_MAX = 100;
const LOCAL: ReadonlyMap<string, LocalCommand> = new Map([
  // stop talking
  ['parar', 'parar'],
  ['para', 'parar'],
  ['pare', 'parar'],
  ['stop', 'parar'],
  ['chega', 'parar'],
  ['silencio', 'parar'],
  // stop the brain too
  ['cancela', 'cancela'],
  ['cancelar', 'cancela'],
  ['esquece', 'cancela'],
  ['para tudo', 'cancela'],
  ['pode parar', 'cancela'],
  ['repete', 'repete'],
  // island mode: put the windows away, or bring them back
  ['minimiza', 'ilha'],
  ['modo ilha', 'ilha'],
  ['recolhe', 'ilha'],
  ['abre o jarbas', 'abrir'],
  ['abre a tela', 'abrir'],
]);
/** The folded phrases of LOCAL (one to three words): the routines' reserved list is built from it. */
export const LOCAL_PHRASES: readonly string[] = [...LOCAL.keys()];
/** Word separators for local commands (after sanitizeSpoken every space/invisible mark is already a plain space). */
const SEPARATORS: ReadonlySet<string> = new Set([' ', '.', ',', '!', '?', ';', ':', '…', '"', "'", '“', '”', '«', '»', '-', '–', '—']);

/**
 * The whole utterance must be the command (one word, or a listed phrase: "para tudo", "abre a tela"), optionally after
 * "jarbas" / "ei jarbas" ("parar o servidor" and "para o servidor" are conversation). Compared after foldText, so accents and case do not matter.
 */
export function localCommand(text: string): LocalCommand | undefined {
  if (typeof text !== 'string' || text.length > LOCAL_INPUT_MAX) return undefined;
  const words: string[] = [];
  let cur = '';
  for (const ch of foldText(sanitizeSpoken(text))) {
    if (SEPARATORS.has(ch)) {
      if (cur.length > 0) words.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.length > 0) words.push(cur);
  let at = 0;
  if (words[0] === 'ei' && words[1] === 'jarbas') at = 2;
  else if (words[0] === 'jarbas') at = 1;
  const rest = words.slice(at);
  return rest.length >= 1 && rest.length <= 3 ? LOCAL.get(rest.join(' ')) : undefined;
}

const NUMBER_WORD_MAX = 20;
const NUMBERS: ReadonlyMap<string, number> = new Map([
  ['um', 1], ['uma', 1], ['dois', 2], ['duas', 2], ['tres', 3], ['quatro', 4], ['cinco', 5], ['seis', 6], ['sete', 7],
  ['oito', 8], ['nove', 9], ['dez', 10], ['onze', 11], ['doze', 12], ['treze', 13], ['catorze', 14], ['quatorze', 14],
  ['quinze', 15], ['dezesseis', 16], ['dezasseis', 16], ['dezessete', 17], ['dezassete', 17], ['dezoito', 18],
  ['dezenove', 19], ['dezanove', 19], ['vinte', 20],
]);

/** 1–20 written as one PT-BR word, after foldText ("vinte e um" is three words: not converted). */
export function numberWord(word: string): number | undefined {
  if (typeof word !== 'string' || word.length > NUMBER_WORD_MAX) return undefined;
  return NUMBERS.get(foldText(word.trim()));
}

export interface SpokenConfirm {
  kind: 'confirmo' | 'recuso';
  /** 1–20 */
  n: number;
}

const CONFIRM_INPUT_MAX = 40;
const CONFIRM_TRAILING = '.!?…';

/** 1–20 in ASCII digits, optionally after one `#`, no leading zero. */
function digitNumber(word: string): number | undefined {
  const d = word.startsWith('#') ? word.slice(1) : word;
  if (d.length === 0 || d.length > 2 || d[0] === '0') return undefined;
  for (const ch of d) if (ch < '0' || ch > '9') return undefined;
  const n = Number(d);
  return n >= 1 && n <= 20 ? n : undefined;
}

/**
 * "confirmo três" → `{kind:'confirmo', n:3}` (spec §3/§5, controller ruling 2). Only the exact form
 * `confirmo|recuso <n>` with n = 1–20 in one PT-BR word or ASCII digits; ASCII spaces between the words and only
 * `. ! ? …` at the end. Any other word (including "destrutivo"), any other character (NBSP, zero-width, look-alike
 * letters, fullwidth digits, commas) → undefined. A confirmo/recuso utterance that does not parse is never sent to the
 * brain: the controller speaks a notice instead. The daemon still decides: a request with risk is never applied by voice.
 */
export function spokenConfirm(text: string): SpokenConfirm | undefined {
  const body = spokenBody(text);
  if (body === undefined) return undefined;
  const words = body.split(' ').filter((w) => w.length > 0);
  if (words.length !== 2) return undefined;
  const [verb, num] = words as [string, string];
  if (verb !== 'confirmo' && verb !== 'recuso') return undefined;
  const n = digitNumber(num) ?? (num.includes('#') ? undefined : numberWord(num));
  return n === undefined ? undefined : { kind: verb, n };
}

/**
 * The folded utterance without leading/trailing spaces and final `. ! ? …`, or undefined when it is too long or holds
 * anything but ASCII letters, digits, `#` and spaces (NBSP, zero-width, look-alike letters, controls).
 */
function spokenBody(text: string): string | undefined {
  if (typeof text !== 'string' || text.length > CONFIRM_INPUT_MAX) return undefined;
  const folded = foldText(text);
  let end = folded.length;
  while (end > 0 && (folded[end - 1] === ' ' || CONFIRM_TRAILING.includes(folded[end - 1]!))) end--;
  let start = 0;
  while (start < end && folded[start] === ' ') start++;
  const body = folded.slice(start, end);
  for (const ch of body) {
    const ok = ch === ' ' || ch === '#' || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
    if (!ok) return undefined;
  }
  return body;
}

/**
 * "permite" / "permito" (nothing else in the utterance): the one spoken way to allow a permission card once. The daemon
 * still applies it only when exactly one card without risk is open, and never as "always".
 */
export function spokenPermit(text: string): boolean {
  const body = spokenBody(text);
  return body === 'permite' || body === 'permito';
}

const SPOKEN_YES: ReadonlySet<string> = new Set(['sim', 'pode', 'confirma', 'confirmo', 'manda ver']);
const SPOKEN_NO: ReadonlySet<string> = new Set(['nao', 'recusa', 'recuso']);

/**
 * The whole utterance is a bare answer ("sim", "pode", "confirma", "confirmo", "manda ver" / "não", "recusa", "recuso"), same
 * strict alphabet as the numbered form. "cancela" stays a local command (it stops the turn). The controller forwards it
 * only in the follow-up window after Jarbas spoke, and as the fixed word 'sim' / 'nao', never the transcript; the daemon
 * applies it only when exactly one non-risk request is open.
 */
export function spokenBare(text: string): 'sim' | 'nao' | undefined {
  const body = spokenBody(text);
  if (body === undefined) return undefined;
  if (SPOKEN_YES.has(body)) return 'sim';
  if (SPOKEN_NO.has(body)) return 'nao';
  return undefined;
}

/** A spoken answer to a session's permission card. `n` absent: a bare word. */
export interface CardAnswer {
  yes: boolean;
  n?: number;
  /** `phrase`: "autorizo o pedido N" / "confirmo N", the only forms that may release a destructive card. */
  form: 'bare' | 'numbered' | 'phrase';
}

const CARD_YES: ReadonlySet<string> = new Set([
  'sim', 'autorizo', 'sim autorizo', 'pode', 'pode sim', 'pode fazer', 'permito', 'permite', 'aprovo', 'aprovado', 'libera', 'confirmo', 'confirma', 'manda ver',
]);
const CARD_NO: ReadonlySet<string> = new Set(['nao', 'nao autorizo', 'nao pode', 'nega', 'nego', 'recuso', 'recusa', 'nao permito', 'nao aprovo', 'negado']);
/** The two yes phrases the transcriber usually writes with a comma; no other comma is accepted. */
const CARD_COMMA: ReadonlyMap<string, string> = new Map([['sim, autorizo', 'sim autorizo'], ['pode, sim', 'pode sim']]);
/** verb (+ "o" or "o pedido") + number. */
const CARD_NUMBERED = /^(nao autorizo|autorizo|confirmo|recuso)(?: (o pedido|o))? (#?[a-z0-9]+)$/;

/** A card number: one PT-BR word up to 20, or up to 4 ASCII digits (the numbers grow with use). */
function cardNumber(word: string): number | undefined {
  const d = word.startsWith('#') ? word.slice(1) : word;
  if (/^[1-9][0-9]{0,3}$/.test(d)) return Number(d);
  return word.startsWith('#') ? undefined : numberWord(word);
}

/**
 * The whole utterance as an answer to a permission card, from a closed list, in the same strict alphabet as the numbered
 * form. Anything longer, mixed or doubtful is undefined: it answers nothing. "cancela" and "para" are not here on
 * purpose (they stop the turn).
 */
export function spokenCardAnswer(text: string): CardAnswer | undefined {
  if (typeof text !== 'string' || text.length > CONFIRM_INPUT_MAX) return undefined;
  const folded = foldText(text).replace(/^ +|[ .!?…]+$/g, '');
  const body = spokenBody(CARD_COMMA.get(folded) ?? text);
  if (body === undefined) return undefined;
  if (CARD_YES.has(body)) return { yes: true, form: 'bare' };
  if (CARD_NO.has(body)) return { yes: false, form: 'bare' };
  const m = CARD_NUMBERED.exec(body);
  if (!m) return undefined;
  const [, verb, middle, word] = m as unknown as [string, string, string | undefined, string];
  const n = cardNumber(word);
  if (n === undefined) return undefined;
  const yes = verb === 'autorizo' || verb === 'confirmo';
  const phrase = (verb === 'autorizo' && middle === 'o pedido') || (verb === 'confirmo' && middle === undefined);
  return { yes, n, form: phrase ? 'phrase' : 'numbered' };
}

/** The only text the controller may forward for a spoken confirmation: `confirmo 3` / `recuso 3`, digits only. */
export function spokenConfirmText(c: SpokenConfirm): string {
  return `${c.kind} ${c.n}`;
}
