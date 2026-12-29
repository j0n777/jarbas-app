// OSC (BEL or ST terminated), CSI and other two-character escapes.
const ANSI = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
// Bidi controls and zero-width characters can disguise text.
// Also the soft hyphen, word joiner and invisible operators (U+2060\u20132064), the Unicode line/paragraph separators, the
// Mongolian vowel separator, Hangul fillers, variation selectors (U+FE00\u2013FE0F, U+E0100\u2013E01EF) and the Tag characters
// (U+E0000\u2013E007F: invisible ASCII, a known prompt-injection carrier).
const INVISIBLE = /[\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0f\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

/** Make untrusted text safe for a terminal: no escape sequences, no control characters, one line. */
export function sanitize(text: string, max?: number): string {
  const out = text
    .replace(ANSI, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL, '')
    .replace(INVISIBLE, '');
  return max !== undefined && out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/** Like sanitize but keeps line structure (for multi-line terminal output printed outside attach). */
export function sanitizeBlock(text: string): string {
  return text
    .replace(ANSI, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
    .replace(INVISIBLE, '');
}

/** Exact, unambiguous echo of a stored string: JSON quoting plus escapes for C1/DEL characters. */
export function quote(text: string): string {
  return JSON.stringify(text).replace(/[\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
