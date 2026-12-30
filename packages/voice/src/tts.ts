import { foldLookalike, foldText, safeCut, sanitizeSpoken, wellFormed } from './text';

/** What Piper reads of one answer (spec §4); the rest stays only in the caption/history. */
export const SPEAK_MAX = 600;
/** Untrusted brain text is looked at up to this many UTF-16 units; anything past it is never spoken. */
export const SPEECH_INPUT_MAX = 20_000;
export const NOT_UNDERSTOOD = 'não entendi, repete?';

/** A sentence end is only taken within the last 120 characters of the 600; otherwise the cut is at a word boundary. */
const SENTENCE_LOOKBACK = 120;
const INLINE_CODE_MAX = 30;
const LINK_TEXT_MAX = 200;
const LINK_URL_MAX = 2_000;
const HOST_MAX = 253;
const PATH_MIN_SEGMENTS = 4;
const TITLE_MAX = 60;
const CODE_OMITTED = 'trecho de código omitido.';
const INLINE_OMITTED = 'trecho omitido';
const URL_FALLBACK = 'um link';

// Every helper below looks at single characters or bounded windows: no regex runs over the untrusted text, and each
// scan only moves forward, so normalizing is linear in the (capped) input.

const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t';
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
/** A letter (any script, by case mapping; good enough for word boundaries) or an ASCII digit. */
const isWordChar = (c: string | undefined): boolean =>
  c !== undefined && (isDigit(c) || c.toLowerCase() !== c.toUpperCase());
const isSentenceEnd = (c: string | undefined): boolean => c === '.' || c === '!' || c === '?' || c === '…';
/** A line ending in one of these already reads as a pause; any other line gets a period. */
const ENDS_LINE = '.!?:;,…';
const TOKEN_LEAD = '("\'«“[';
const TOKEN_TRAIL = ')"\'»”.,;:!?]';
const URL_TRAIL = ').,;:!?]\'"»”';
const URL_STOP = '<>"`';
/** Markdown table separators, horizontal rules, setext underlines: nothing to say. */
const RULE_CHARS = '-*_=|:+ \t';

/** The fence marker (``` or ~~~) a line starts with, after any indentation. */
function fenceOf(line: string): { marker: '`' | '~'; at: number } | undefined {
  let i = 0;
  while (isBlank(line[i])) i++;
  const c = line[i];
  if ((c === '`' || c === '~') && line[i + 1] === c && line[i + 2] === c) return { marker: c, at: i };
  return undefined;
}

/** Where the inline text of a line starts once quote markers, a heading's #s or a bullet are skipped. */
function contentStart(line: string): number {
  let i = 0;
  for (;;) {
    while (isBlank(line[i])) i++;
    if (line[i] !== '>') break;
    i++;
  }
  let h = i;
  while (line[h] === '#' && h - i < 7) h++;
  if (h > i && h - i <= 6 && (h === line.length || isBlank(line[h]))) return h;
  const b = line[i];
  if ((b === '-' || b === '*' || b === '+') && isBlank(line[i + 1])) return i + 2;
  return i;
}

function isRuleLine(s: string, from: number): boolean {
  let seen = 0;
  for (let i = from; i < s.length; i++) {
    if (!RULE_CHARS.includes(s[i]!)) return false;
    if (!isBlank(s[i])) seen++;
  }
  return seen >= 3;
}

/** `[text](url)` starting at `open` (the `[`): where its `]` is and where the whole link ends. Bounded windows only. */
function findLink(s: string, open: number): { close: number; end: number } | undefined {
  const textEnd = Math.min(s.length, open + 1 + LINK_TEXT_MAX + 1);
  let k = open + 1;
  while (k < textEnd && s[k] !== ']' && s[k] !== '[' && s[k] !== '`') k++;
  if (s[k] !== ']' || s[k + 1] !== '(') return undefined;
  const urlEnd = Math.min(s.length, k + 2 + LINK_URL_MAX + 1);
  let m = k + 2;
  while (m < urlEnd && s[m] !== ')' && s[m] !== '(' && !isBlank(s[m])) m++;
  if (s[m] !== ')') return undefined;
  return { close: k, end: m + 1 };
}

/** The spoken form of an http(s) URL: its host, without credentials, port or "www.". */
function urlHost(url: string, schemeLength: number): string {
  let end = schemeLength;
  while (end < url.length && url[end] !== '/' && url[end] !== '?' && url[end] !== '#' && url[end] !== '\\') end++;
  let host = url.slice(schemeLength, end);
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);
  const colon = host.indexOf(':');
  if (colon >= 0) host = host.slice(0, colon);
  host = host.toLowerCase();
  if (host.startsWith('www.')) host = host.slice(4);
  if (host.length === 0 || host.length > HOST_MAX) return URL_FALLBACK;
  for (const ch of host) if (ch !== '.' && ch !== '-' && !isWordChar(ch)) return URL_FALLBACK;
  return host;
}

function schemeAt(s: string, i: number): number {
  const head = s.slice(i, i + 8).toLowerCase();
  if (head.startsWith('https://')) return 8;
  if (head.startsWith('http://')) return 7;
  return 0;
}

/**
 * The inline text of one line as plain words. `fence: true` when a ``` opened in the middle of the line and never
 * closed on it (the rest of the answer is code until a closing fence).
 */
function speakInline(s: string, from: number): { text: string; fence: boolean } {
  const out: string[] = []; // pieces, joined once (popping trailing spaces stays O(1))
  const done = (fence: boolean) => ({ text: out.join(''), fence });
  let i = from;
  let linkClose = -1;
  let linkResume = -1;
  if (s[i] === '|') i++; // a table row's leading pipe
  while (i < s.length) {
    if (i === linkClose) {
      i = linkResume;
      linkClose = -1;
      continue;
    }
    const c = s[i]!;
    if (c === '`') {
      let j = i;
      while (s[j] === '`') j++;
      const close = s.indexOf('`', j);
      if (close < 0) {
        if (j - i >= 3) return done(true);
        i = j; // a stray backtick is not spoken
        continue;
      }
      let k = close;
      while (s[k] === '`') k++;
      const code = s.slice(j, close).trim();
      out.push(code.length <= INLINE_CODE_MAX ? code : INLINE_OMITTED);
      i = k;
      continue;
    }
    if (c === '[' || (c === '!' && s[i + 1] === '[')) {
      const open = c === '[' ? i : i + 1;
      const link = linkClose < 0 ? findLink(s, open) : undefined;
      if (link) {
        linkClose = link.close;
        linkResume = link.end;
        i = open + 1;
        continue;
      }
      out.push(c);
      i++;
      continue;
    }
    if ((c === 'h' || c === 'H') && !isWordChar(s[i - 1])) {
      const scheme = schemeAt(s, i);
      if (scheme > 0) {
        const limit = linkClose >= 0 ? linkClose : s.length;
        let j = i;
        while (j < limit && !isBlank(s[j]) && !URL_STOP.includes(s[j]!)) j++;
        let core = j;
        while (core > i + scheme && URL_TRAIL.includes(s[core - 1]!)) core--;
        out.push(urlHost(s.slice(i, core), scheme));
        i = core; // the trailing punctuation is prose
        continue;
      }
    }
    if (c === '*') {
      i++;
      continue;
    }
    if (c === '~' && s[i + 1] === '~') {
      i += 2;
      continue;
    }
    if (c === '_') {
      let j = i;
      while (s[j] === '_') j++;
      if (j - i === 1 && isWordChar(s[i - 1]) && isWordChar(s[j])) out.push('_'); // snake_case
      i = j;
      continue;
    }
    if (c === '#' && isDigit(s[i + 1]) && !isWordChar(s[i - 1])) {
      let j = i + 1;
      while (isDigit(s[j]) && j - i <= 6) j++;
      if (!isWordChar(s[j])) {
        // "número", never "pedido": the brain's own text cannot read like a request phrase (Task 14 R1)
        out.push(`número ${s.slice(i + 1, j)}`);
        i = j;
        continue;
      }
    }
    if (c === '|') {
      let j = i + 1;
      while (isBlank(s[j])) j++;
      if (j < s.length) {
        while (out.at(-1) === ' ' || out.at(-1) === '\t') out.pop();
        out.push(', ');
      }
      i = j;
      continue;
    }
    out.push(c);
    i++;
  }
  return done(false);
}

/** A path token with more than 3 segments is spoken as "arquivo <name>". */
function speakToken(token: string): string {
  if (!token.includes('/') && !token.includes('\\')) return token;
  let a = 0;
  while (a < token.length && TOKEN_LEAD.includes(token[a]!)) a++;
  let b = token.length;
  while (b > a && TOKEN_TRAIL.includes(token[b - 1]!)) b--;
  const segments: string[] = [];
  let seg = '';
  for (let i = a; i < b; i++) {
    const ch = token[i]!;
    if (ch === '/' || ch === '\\') {
      if (seg.length > 0) segments.push(seg);
      seg = '';
    } else seg += ch;
  }
  if (seg.length > 0) segments.push(seg);
  if (segments.length < PATH_MIN_SEGMENTS) return token;
  return `${token.slice(0, a)}arquivo ${segments.at(-1)}${token.slice(b)}`;
}

function finishLine(text: string): string {
  const line = text
    .split(' ')
    .map((t) => speakToken(t))
    .join(' ')
    .trim();
  if (line.length === 0) return '';
  return ENDS_LINE.includes(line.at(-1)!) ? line : `${line}.`;
}

/** Markdown out, one pass over the lines; a fence (closed or not) becomes one "trecho de código omitido". */
function speakMarkdown(text: string): string {
  const parts: string[] = [];
  let fence: '`' | '~' | undefined;
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (i < text.length && c !== '\n' && c !== '\r') continue;
    const line = text.slice(start, i);
    start = i + 1;
    const f = fenceOf(line);
    if (fence !== undefined) {
      if (f?.marker === fence) fence = undefined;
      continue;
    }
    if (f && !(f.marker === '`' && line.indexOf('```', f.at + 3) >= 0)) {
      fence = f.marker;
      parts.push(CODE_OMITTED);
      continue;
    }
    const from = contentStart(line);
    if (isRuleLine(line, from)) continue;
    const r = speakInline(line, from);
    const spoken = finishLine(r.text);
    if (spoken.length > 0) parts.push(spoken);
    if (r.fence) {
      fence = '`';
      parts.push(CODE_OMITTED);
    }
  }
  return parts.join(' ');
}

/** At most SPEAK_MAX: at a sentence end in the last 120 characters if there is one, else at a word boundary. */
function cut(text: string): { speak: string; truncated: boolean } {
  if (text.length <= SPEAK_MAX) return { speak: text, truncated: false };
  const head = safeCut(text, SPEAK_MAX);
  const floor = Math.max(1, head.length - SENTENCE_LOOKBACK);
  for (let i = head.length - 1; i >= floor; i--) {
    // "main.ts" or "github.com" is not a sentence end: the mark must be followed by a space
    if (isSentenceEnd(head[i]) && text[i + 1] === ' ') return { speak: head.slice(0, i + 1), truncated: true };
  }
  const space = head.lastIndexOf(' ');
  return { speak: (space > 0 ? head.slice(0, space) : head).trimEnd(), truncated: true };
}

/**
 * An answer as Piper should read it (spec §4): markdown out, code fences → "trecho de código omitido", inline code
 * ≤ 30 kept else "trecho omitido", URLs → host, paths with > 3 segments → "arquivo <nome>", `#N` → "número N",
 * sanitized, cut at 600. Linear, never throws; untrusted input past 20 000 characters is ignored.
 */
export function normalizeForSpeech(text: string): { speak: string; truncated: boolean } {
  try {
    if (typeof text !== 'string') return { speak: '', truncated: false };
    // NFKC first, so fullwidth `ｈｔｔｐｓ：／／`, `＃５` or `Ｃ：＼…` meet the URL/#N/path rules like their ASCII forms.
    const head = safeCut(text, SPEECH_INPUT_MAX);
    const folded = head.normalize('NFKC');
    const pre = safeCut(folded, SPEECH_INPUT_MAX);
    const capped = head.length < text.length || pre.length < folded.length;
    const r = cut(sanitizeSpoken(speakMarkdown(pre)));
    return { speak: wellFormed(r.speak), truncated: r.truncated || capped };
  } catch {
    return { speak: '', truncated: false };
  }
}

/** One line per sentence for Piper (it speaks a whole stdin line at a time): never a line break or a control. */
export function splitSentences(text: string): string[] {
  if (typeof text !== 'string') return [];
  const s = sanitizeSpoken(safeCut(text, SPEECH_INPUT_MAX));
  const out: string[] = [];
  let start = 0;
  const push = (piece: string): void => {
    const t = piece.trim();
    if (t.length > 0) out.push(t);
  };
  for (let i = 0; i < s.length; i++) {
    if (isSentenceEnd(s[i]) && s[i + 1] === ' ') {
      push(s.slice(start, i + 1));
      start = i + 2;
    }
  }
  push(s.slice(start));
  return out.map(wellFormed);
}

export type RequestAction = 'send_to_session' | 'stop_session' | 'spawn_session' | 'resume_session' | 'hermes_ask' | 'grok_send' | 'muse_ask' | 'run_command' | 'open_link' | 'mcp_tool' | 'run_skill' | 'connect_mcp';

/** Fixed PT-BR labels per tool: the command text a request carries is never spoken. */
const ACTION_TEXT: ReadonlyMap<string, (title?: string) => string> = new Map([
  // "sessão chamada …": a fixed lead-in, so a title made of plain words still reads as a name, not as part of the phrase
  ['send_to_session', (title?: string) => (title ? `enviar texto à sessão chamada ${title}` : 'enviar texto a uma sessão')],
  ['stop_session', (title?: string) => (title ? `parar a sessão chamada ${title}` : 'parar uma sessão')],
  ['spawn_session', () => 'abrir uma sessão nova'],
  ['resume_session', () => 'retomar uma sessão que já existe'],
  ['hermes_ask', () => 'mandar uma mensagem ao Hermes'],
  ['grok_send', () => 'mandar uma mensagem ao Grok Bot'],
  ['muse_ask', () => 'mandar uma mensagem ao Muse'],
  ['run_command', () => 'executar um comando no computador'],
  ['open_link', () => 'abrir um link'],
  ['mcp_tool', () => 'usar uma ferramenta de um serviço conectado'],
  ['run_skill', () => 'rodar uma skill'],
  ['connect_mcp', () => 'conectar um serviço novo'],
]);

/** Punctuation that could make a title read like a phrase of its own ("…; confirmo ou recuso? pedido 9: …"). */
const TITLE_SPOOF = ';:?!#`*[]()';

/** A title word with an http(s) URL in it: the URL is reduced to its domain (the normalizer's URL rule). */
function titleWord(word: string): string {
  for (let i = 0; i < word.length; i++) {
    if ((word[i] !== 'h' && word[i] !== 'H') || isWordChar(word[i - 1])) continue;
    const scheme = schemeAt(word, i);
    if (scheme === 0) continue;
    let end = word.length;
    while (end > i + scheme && URL_TRAIL.includes(word[end - 1]!)) end--;
    return `${word.slice(0, i)}${urlHost(word.slice(i, end), scheme)}${word.slice(end)}`;
  }
  return word;
}

/**
 * A session title as plain words: sanitized (NFKC), URLs → their domain, spoofing punctuation → spaces, collapsed,
 * at most `max` (60; a headline read by a routine is longer).
 */
export function speakTitle(raw: string, max = TITLE_MAX): string | undefined {
  let t = '';
  const plain = sanitizeSpoken(safeCut(raw, 4 * max)).split(' ').map(titleWord).join(' ');
  for (const ch of plain) t += TITLE_SPOOF.includes(ch) ? ' ' : ch;
  // a title is someone else's text too: it cannot carry the reserved lead-in
  const words = unreserveLead(t).split(' ').filter((w) => w.length > 0);
  return safeCut(words.join(' '), max).trimEnd() || undefined;
}

const requestLabel = (number: unknown): string =>
  typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? `pedido ${number}` : 'um pedido';

/**
 * Every real request phrase starts with this fixed lead-in, and the brain's `#N` is spoken as "número N" (never
 * "pedido N"), so an answer such as "#9: … confirmo ou recuso?" does not sound like one (Task 14 R1).
 */
export const REQUEST_LEAD = 'Jarbas pede:';

/**
 * The short spoken form of a brain request (spec §4). A request with any `risk` is never phrased as confirmable: it
 * needs the click on the card (spec §5; no typed text either since 2026-11-02).
 */
export function requestPhrase(r: { number?: number; action: RequestAction; risk?: unknown; reviewOnly?: boolean }, sessionTitle?: string): string {
  const label = requestLabel(r.number);
  if (r.risk !== undefined) {
    const kind = typeof r.risk === 'object' && r.risk !== null ? (r.risk as { kind?: unknown }).kind : undefined;
    return `${REQUEST_LEAD} ${label} é ${kind === 'unparseable' ? 'ilegível' : kind === 'conexao' ? 'uma conexão nova' : 'destrutivo'}: precisa do clique no botão do cartão`;
  }
  if (r.reviewOnly === true) return `${REQUEST_LEAD} ${label} é uma mensagem longa: precisa do clique no botão do cartão`;
  const title = typeof sessionTitle === 'string' ? speakTitle(sessionTitle) : undefined;
  const action = ACTION_TEXT.get(r.action);
  return `${REQUEST_LEAD} ${label}: ${action ? action(title) : 'uma ação'}; confirmo ou recuso?`;
}

/** A session's permission card as the voice needs it. `asks` and `agent` are the daemon's own words, never the session's. */
export interface VoiceCard {
  id: string;
  number: number;
  /** The session's title (untrusted): spoken only through speakTitle. */
  title?: string;
  spoken: { agent: 'claude' | 'codex' | 'antigravity' | 'opencode'; asks: string; voice: 'yes' | 'phrase' | 'click'; unknown?: true };
}

const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Gemini (Antigravity)', opencode: 'OpenCode' } as const;

/**
 * The one line of a permission card. The words that release a destructive card are never at its end, so a microphone that
 * caught the tail of the line could not take them for an answer.
 */
export function cardPhrase(c: VoiceCard): string {
  // a title that looks like a path is left out: no path is ever read
  const title = typeof c.title === 'string' && !c.title.includes('/') && !c.title.includes('\\') ? speakTitle(c.title) : undefined;
  const who = `${AGENT_NAME[c.spoken.agent]}${title ? `, na sessão ${title},` : ''}`;
  const head = `${REQUEST_LEAD} ${requestLabel(c.number)}: ${who} quer ${c.spoken.asks}`;
  if (c.spoken.voice === 'yes') return `${head}; autoriza ou não?`;
  if (c.spoken.voice === 'phrase') return `${head}. ${c.spoken.unknown ? 'Não sei o que essa ferramenta faz' : 'É destrutivo'}: para autorizar diga autorizo o pedido ${c.number}, com o número. Autoriza ou não?`;
  return `${head}. Para autorizar, só com o clique no cartão; para recusar, diga não.`;
}

/** The expiry notice has its own lead-in: only a real, confirmable request is "Jarbas pede". */
export const EXPIRED_LEAD = 'Jarbas avisa:';

export function expiredPhrase(number?: number): string {
  const label = requestLabel(number);
  return `${EXPIRED_LEAD} ${label === 'um pedido' ? 'o pedido expirou' : `${label} expirou`}`;
}

/** The letters of the reserved lead-in, folded; and what brain text says instead. */
const LEAD_LETTERS = 'jarbaspede';
const LEAD_NEUTRAL = 'Jarbas diz';
const isMark = (c: string): boolean => /^\p{M}$/u.test(c);

/**
 * The lead-in of real request phrases is reserved (final fix wave I2): in text the brain authored, every "Jarbas pede"
 * becomes "Jarbas diz". Recognized on the letters alone — case, accents and look-alike letters of other scripts folded
 * (foldText + foldLookalike), anything that is not a letter or digit between them ignored ("JARBAS, pede",
 * "Jar​bas pede", "J.a.r.b.a.s p-e-d-e") — starting at the beginning of a word and ending at the end of one. One
 * forward pass plus a bounded comparison per letter: linear; the result is never longer than the input.
 */
export function unreserveLead(spoken: string): string {
  if (typeof spoken !== 'string') return '';
  const letters: string[] = [];
  const from: number[] = [];
  const to: number[] = [];
  const starts: boolean[] = [];
  const ends: boolean[] = [];
  let inWord = false;
  let at = 0;
  for (const ch of spoken) {
    const here = at;
    at += ch.length;
    // a combining mark belongs to the letter before it (never a word boundary)
    if (isMark(ch)) {
      if (inWord) to[to.length - 1] = at;
      continue;
    }
    if (!isWordChar(ch)) {
      if (inWord) ends[ends.length - 1] = true;
      inWord = false;
      continue;
    }
    const f = foldText(ch.normalize('NFKC'));
    letters.push(f.length === 1 ? foldLookalike(f) : f);
    from.push(here);
    to.push(at);
    starts.push(!inWord);
    ends.push(false);
    inWord = true;
  }
  if (inWord) ends[ends.length - 1] = true;
  const n = LEAD_LETTERS.length;
  let out = '';
  let copied = 0;
  for (let k = 0; k + n <= letters.length; ) {
    let match = starts[k]! && ends[k + n - 1]!;
    for (let j = 0; match && j < n; j++) match = letters[k + j] === LEAD_LETTERS[j];
    if (!match) {
      k++;
      continue;
    }
    out += spoken.slice(copied, from[k]) + LEAD_NEUTRAL;
    copied = to[k + n - 1]!;
    k += n;
  }
  return copied === 0 ? spoken : out + spoken.slice(copied);
}
