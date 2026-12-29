import { randomBytes } from 'node:crypto';

/** Invisible/format characters (the set the core memory scan treats as invisible); tab and newline excluded. */
const INV = String.raw`[\p{Cf}\p{Zl}\p{Zp}\u0000-\u0008\u000b-\u001f\u007f-\u009f]`;
/** Tag names as atoms; `null` stands for "another letter in the accent spots". */
const TAG_NAMES: readonly (string | null)[][] = [
  ['sa', null, 'da_de_sess', null, 'o'],
  ['dados_n', null, 'o_confi', null, 'veis'],
  ['hist', null, 'rico'],
  ['conversa_anterior'],
  ['mem', null, 'rias'],
  ['tarefa'],
  ['alma'],
  ['notas_do_vault'],
  ['mapa_do_vault'],
  ['trecho_n', null, 'o_confi', null, 'vel'],
  ['skill'],
  // the grounding check's own blocks (a forged one inside a memory or a note must not read as the real thing)
  ['falas_do_usuario'],
  ['nunca_evid', null, 'ncia'],
  ['mem', null, 'rias_propostas'],
  ['verifica', null, null, 'o_n', null, 'o_confi', null, 'vel'],
];
/**
 * Cyrillic/Greek letters NFKC does not fold that look like a Latin letter (lowercase; the matching is case-insensitive).
 * Used both to fold the pack marks below and to let a tag name match its look-alike spellings.
 */
export const CONFUSABLE: Readonly<Record<string, string>> = {
  а: 'a', α: 'a', ь: 'b', в: 'b', β: 'b', с: 'c', ϲ: 'c', ς: 'c', ԁ: 'd', е: 'e', ε: 'e', ҽ: 'e', ғ: 'f', ϝ: 'f',
  һ: 'h', հ: 'h', і: 'i', ι: 'i', ı: 'i', ј: 'j', ϳ: 'j', ӏ: 'l', ǀ: 'l', м: 'm', ո: 'n', п: 'n', η: 'n',
  ο: 'o', о: 'o', σ: 'o', օ: 'o', р: 'p', ρ: 'p', г: 'r', ѕ: 's', т: 't', τ: 't', υ: 'u', ս: 'u', ν: 'v', ѵ: 'v',
  // Greek mu (its capital looks like M) and the micro sign
  μ: 'm', µ: 'm',
  // Latin small capitals
  ᴀ: 'a', ʙ: 'b', ᴄ: 'c', ᴅ: 'd', ᴇ: 'e', ꜰ: 'f', ɪ: 'i', ᴊ: 'j', ᴍ: 'm', ᴏ: 'o', ᴘ: 'p', ʀ: 'r', ꜱ: 's', ᴛ: 't',
};
/** A letter of a tag name as a class: the letter and every look-alike (`o` also matches Cyrillic `о`). */
const letterClass = (ch: string): string => {
  const like = Object.entries(CONFUSABLE).filter(([, latin]) => latin === ch).map(([c]) => c);
  return like.length === 0 ? ch : `[${ch}${like.join('')}]`;
};
const atoms = (parts: readonly (string | null)[]): string[] =>
  parts.flatMap((p) => (p === null ? [String.raw`\p{L}`] : [...p].map(letterClass)));
const NAMES = TAG_NAMES.map((parts) => atoms(parts).join(`${INV}*`)).join('|');
/** ONE class (no alternation under a star: \s and the invisibles overlap, so `(?:\s|INV)*` backtracks exponentially). */
const SP_CLASS = String.raw`[\s\p{Cf}\p{Zl}\p{Zp}\u0000-\u0008\u000e-\u001f\u007f-\u009f]`;
const SP = `${SP_CLASS}*`;
/**
 * Any spelling of a wrapper tag the brain may see (case, whitespace, invisible characters anywhere inside, another
 * letter in the accent spots), after NFKC: session output, untrusted data, history, previous conversation,
 * memories, tasks (3M-2) and the Alma.
 */
const TAG_LIKE = new RegExp(String.raw`<(${SP}(?:\/${SP})?(?:${NAMES}))`, 'giu');
const INVISIBLE_CHAR = new RegExp(`^${INV}$`, 'u');
const MARKS = /\p{M}/gu;
/**
 * The pack header/footer and the daemon's notices, as seen in the folded text (lowercase, no accents, confusables
 * mapped, invisibles dropped): spaces, "_" and "-" between the words, or nothing. Only fixed literals after the
 * class run: linear (each "[" tries one lookahead whose star gives back at most its own run).
 */
const PACK_MARK = /\[(?=[\s_-]*(?:sistema[\s_-]*jarbas|fim[\s_-]*do[\s_-]*pacote))/g;

/** One code point folded for the PACK_MARK match (possibly empty, possibly several characters). */
function foldChar(ch: string): string {
  if (INVISIBLE_CHAR.test(ch)) return '';
  let out = '';
  for (const c of ch.toLowerCase().normalize('NFKD').replace(MARKS, '')) out += CONFUSABLE[c] ?? c;
  return out;
}

/**
 * The literal pack header/footer lines and "[sistema Jarbas: …]" notices must not be forgeable from inside stored
 * text in any spelling: the match runs on a folded copy and the original "[" is replaced by "&#91;".
 */
function neutralizePackMarks(value: string): string {
  if (!value.includes('[')) return value;
  let folded = '';
  const origin: number[] = []; // folded index → index in `value`
  let i = 0;
  for (const ch of value) {
    const f = foldChar(ch);
    for (let k = 0; k < f.length; k++) origin.push(i);
    folded += f;
    i += ch.length;
  }
  const at = new Set<number>();
  for (const m of folded.matchAll(PACK_MARK)) at.add(origin[m.index]!);
  if (at.size === 0) return value;
  let out = '';
  let last = 0;
  for (const j of [...at].sort((a, b) => a - b)) {
    out += `${value.slice(last, j)}&#91;`;
    last = j + 1;
  }
  return out + value.slice(last);
}

/** NFKC-normalizes (fullwidth/small `<` become `<`), then neutralizes every look-alike of the wrapper tags. */
export function neutralizeTags(value: string): string {
  return neutralizePackMarks(value.normalize('NFKC').replace(TAG_LIKE, '&lt;$1'));
}

/** Untrusted content between tags carrying a per-block nonce the content cannot know. */
export function untrusted(tag: string, nonce: string, body: string): string {
  return `<${tag} id="${nonce}" nao_confiavel="true">\n${neutralizeTags(body)}\n</${tag} id="${nonce}">`;
}

/** 96 random bits, hex. */
export const newNonce = (): string => randomBytes(12).toString('hex');
