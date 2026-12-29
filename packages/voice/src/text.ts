/** Same folding as @jarbas/core's foldText (kept here: this package has no dependencies). */
export function foldText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * Cyrillic, Greek and Armenian lower-case letters that look like Latin ones, mapped to them. Used only to RECOGNIZE
 * text (a spoken confirmation attempt, Task 14; the reserved "Jarbas pede" lead-in in brain text), never to build what
 * is sent. Apply after foldText (it lower-cases).
 */
const LATIN_LOOKALIKE: ReadonlyMap<string, string> = new Map([
  ['а', 'a'], ['в', 'b'], ['г', 'r'], ['е', 'e'], ['ё', 'e'], ['и', 'u'], ['к', 'k'], ['м', 'm'], ['н', 'h'], ['о', 'o'],
  ['п', 'n'], ['р', 'p'], ['с', 'c'], ['т', 't'], ['у', 'y'], ['х', 'x'], ['ѕ', 's'], ['і', 'i'], ['ї', 'i'], ['ј', 'j'],
  ['ԁ', 'd'], ['ԛ', 'q'], ['ԝ', 'w'], ['ӏ', 'l'],
  ['α', 'a'], ['β', 'b'], ['ε', 'e'], ['ι', 'i'], ['κ', 'k'], ['ν', 'v'], ['ο', 'o'], ['ρ', 'p'], ['τ', 't'], ['υ', 'u'],
  ['χ', 'x'], ['ϲ', 'c'], ['ϳ', 'j'],
  ['ո', 'n'], ['ս', 'u'], ['օ', 'o'], ['ց', 'g'], ['ւ', 'l'],
]);

/** One (already folded) character as the Latin letter it looks like, or itself. */
export function foldLookalike(ch: string): string {
  return LATIN_LOOKALIKE.get(ch) ?? ch;
}

/**
 * One code point that must not reach the UI or the TTS as itself: C0/C1 controls (DEL too), format characters
 * (bidi embeddings/overrides/isolates, zero-width, BOM, soft hyphen, tag characters), line/paragraph separators,
 * every space separator (NBSP included), plus the invisible marks that are not `Cf`: the combining grapheme joiner,
 * the Hangul fillers and the variation selectors. Same family as @jarbas/core's stripControl and the client's
 * sanitize, but replaced by a space (a transcript is one line of words). Tested on a single code point: no backtracking.
 */
const UNSAFE_CHAR = /^[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}͏ᅟᅠㅤﾠ︀-️\u{e0100}-\u{e01ef}]$/u;

/**
 * A transcript or a spoken line as plain single-line text: NFKC (fullwidth forms, compatibility spaces), unsafe marks
 * and any whitespace become one space, runs collapsed, trimmed. Linear: one pass over the code points.
 */
export function sanitizeSpoken(text: string): string {
  const s = text.normalize('NFKC');
  let out = '';
  let pendingSpace = false;
  for (const ch of s) {
    if (UNSAFE_CHAR.test(ch)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) {
      out += ' ';
      pendingSpace = false;
    }
    out += ch;
  }
  return wellFormed(out);
}

const REPLACEMENT = String.fromCharCode(0xfffd);

/** Lone surrogates → U+FFFD (String.prototype.toWellFormed, without needing the ES2024 lib). Linear. */
export function wellFormed(text: string): string {
  let out = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) continue;
    if (c <= 0xdbff) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        i++;
        continue;
      }
    }
    out += text.slice(from, i) + REPLACEMENT;
    from = i + 1;
  }
  return from === 0 ? text : out + text.slice(from);
}

/** At most `max` UTF-16 units, never ending in a lone high surrogate. */
export function safeCut(text: string, max: number): string {
  if (text.length <= max) return text;
  let keep = Math.max(0, Math.floor(max));
  if (keep > 0) {
    const c = text.charCodeAt(keep - 1);
    if (c >= 0xd800 && c <= 0xdbff) keep--;
  }
  return text.slice(0, keep);
}
