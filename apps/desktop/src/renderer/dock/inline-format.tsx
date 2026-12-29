export type InlineSeg = { kind: 'text' | 'strong' | 'code'; text: string };

/** Where the line that contains `from` ends (the next newline, or the end of the text). */
function lineEnd(s: string, from: number): number {
  const n = s.indexOf('\n', from);
  return n < 0 ? s.length : n;
}

/**
 * The tiny inline formatter of the brain's replies: `**x**` → strong, `` `x` `` → code, everything else plain text.
 * A marker without a partner on its line (or with nothing between) stays literal, so a streaming reply with an unclosed
 * `**` reads as it is until it closes. No nesting. Linear: each search is bounded by the end of the line and a failed
 * search is remembered for that line, so hostile input (100k `*`) cannot go quadratic. The result is data, never HTML.
 */
export function parseInline(s: string): InlineSeg[] {
  const out: InlineSeg[] = [];
  let buf = '';
  const flush = () => {
    if (buf) out.push({ kind: 'text', text: buf });
    buf = '';
  };
  let end = -1; // end of the current line
  let boldFailedAt = -1; // a `**` search that found no partner on the line ending here
  let codeFailedAt = -1;
  let i = 0;
  while (i < s.length) {
    if (i > end) end = lineEnd(s, i);
    const c = s[i];
    if (c === '*' && s[i + 1] === '*' && boldFailedAt !== end) {
      let j = i + 2;
      while (j < end && !(s[j] === '*' && s[j + 1] === '*')) j++;
      if (j >= end) boldFailedAt = end;
      else if (j > i + 2) {
        flush();
        out.push({ kind: 'strong', text: s.slice(i + 2, j) });
        i = j + 2;
        continue;
      }
    } else if (c === '`' && codeFailedAt !== end) {
      let j = i + 1;
      while (j < end && s[j] !== '`') j++;
      if (j >= end) codeFailedAt = end;
      else if (j > i + 1) {
        flush();
        out.push({ kind: 'code', text: s.slice(i + 1, j) });
        i = j + 1;
        continue;
      }
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

/** The brain's text with `**bold**` and `` `code` `` as elements; everything else is React text. */
export function InlineText({ text }: { text: string }) {
  return (
    <>
      {parseInline(text).map((p, i) => (p.kind === 'strong' ? <strong key={i}>{p.text}</strong> : p.kind === 'code' ? <code key={i}>{p.text}</code> : p.text))}
    </>
  );
}
