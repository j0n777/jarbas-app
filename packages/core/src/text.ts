/**
 * ANSI escape sequences, 7- and 8-bit: OSC (ESC ] / 0x9d) and DCS/SOS/PM/APC (ESC P X ^ _) strings end at their
 * terminator (BEL or ST) or, when unterminated, at the end of the line: a stray introducer swallows the rest of
 * that line only, never all later output. Then CSI (ESC [ / 0x9b) and 2-byte ESC sequences.
 */
const ANSI =
  /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|\x1b[PX^_][^\x1b\x9c\n]*(?:\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g;
/** C0 and C1 controls except \n and \t (DEL included). */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
/** Invisible Unicode format characters (bidi overrides, zero-width, BOM) and line/paragraph separators. */
const FORMAT = /[\p{Cf}\p{Zl}\p{Zp}]/gu;

/** Removes ANSI escape sequences (CSI, OSC, DCS and 2-byte ESC sequences, 7- and 8-bit forms). */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

/**
 * For text crossing the brain boundary: removes ANSI sequences, every C0/C1 control except \n and \t, and
 * Unicode format/separator characters; \r\n and lone \r become \n.
 */
export function stripControl(text: string): string {
  return stripAnsi(text).replace(/\r\n?/g, '\n').replace(CONTROL, '').replace(FORMAT, '');
}

/** Accent- and case-insensitive form (NFD, combining marks removed, lowercase): for duplicate hashing and wording scans. */
export function foldText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** At most `max` UTF-16 units, never ending in a lone high surrogate (a pair at the cut is dropped whole). */
export function safeCut(text: string, max: number): string {
  if (text.length <= max) return text;
  let keep = Math.max(0, Math.floor(max));
  if (keep > 0 && /[\ud800-\udbff]/.test(text.charAt(keep - 1))) keep--;
  return text.slice(0, keep);
}
