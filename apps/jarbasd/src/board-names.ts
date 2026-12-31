import { foldText, redact, safeCut, stripControl } from '@jarbas/core';
import { Emoji, ORGANIZED_NAME_MAX } from '@jarbas/protocol';

/* Session board: the pure text rules. Titles, folders and model answers are untrusted text. */

export const OTHERS_GROUP = { name: 'Outras', emoji: '📦' };
const TITLE_TO_MODEL_MAX = 120;

/** One line of plain text. */
export const plain = (s: string, max: number): string => safeCut(stripControl(s).replace(/\s+/g, ' ').trim(), max).trim();

const EMOJI_CHARS = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\ufe0f\u20e3\u{e0020}-\u{e007f}]/gu;
export const withoutEmoji = (s: string): string => s.replace(EMOJI_CHARS, '').replace(/\s+/g, ' ').trim();

const WIN_PATH = /(?:[A-Za-z]:|\\\\[^\\/\s"']+)(?:[\\/][^\\/\s"'<>|]*)+/g;
const POSIX_PATH = /(?<![\w.:/-])~?(?:\/[^/\s"'<>|]+){2,}\/?|(?<![\w.:/-])~\/[^\s"'<>|]*/g;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const lastSegment = (p: string): string => p.split(/[\\/]+/).filter((s) => s !== '' && s !== '~').pop() ?? '';

/** Secrets redacted, absolute paths reduced to their last part, ids dropped. */
export const scrub = (s: string): string =>
  redact(stripControl(s))
    .replace(WIN_PATH, (p) => lastSegment(p))
    .replace(POSIX_PATH, (p) => lastSegment(p))
    .replace(UUID, '');

export const titleForModel = (title: string): string => plain(scrub(title), TITLE_TO_MODEL_MAX);

/** The project folder's last name: an agent's worktree counts as its project; the home folder (the user's name) is no project. */
export function folderName(cwd: string | undefined, homeDir: string | undefined): string {
  if (cwd === undefined) return '';
  const norm = (p: string) => p.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  const root = cwd.replace(/[\\/]+\.claude[\\/]+worktrees[\\/].*$/i, '');
  if (homeDir !== undefined && norm(root) === norm(homeDir)) return '';
  const last = lastSegment(root);
  return /^[A-Za-z]:$/.test(last) ? '' : plain(scrub(last), 60);
}

const capitalized = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function friendlyFolder(folder: string, max: number): string {
  return capitalized(plain(withoutEmoji(folder.replace(/[-_.]+/g, ' ')), max));
}

/** A name the organizer may write: no emoji, quotes, final period or secret; at most ORGANIZED_NAME_MAX, cut between words. */
export function organizedName(raw: string): string | undefined {
  let s = withoutEmoji(plain(scrub(raw), 400)).replace(/\[REDACTED\]/g, '').replace(/https?:\/\/\S+/g, '').replace(/["“”«»`*#<>]/g, '').replace(/\s+/g, ' ').trim();
  if (s.length > ORGANIZED_NAME_MAX) {
    const cut = safeCut(s, ORGANIZED_NAME_MAX + 1);
    const space = cut.lastIndexOf(' ');
    s = safeCut(s, space > 8 ? space : ORGANIZED_NAME_MAX);
  }
  s = s.replace(/[\s.,;:!?\-–—]+$/, '').trim();
  return s === '' ? undefined : capitalized(s);
}

const FILLER = /^(?:(?:por favor|pfv|oi|olá|ola|pode|você pode|voce pode|consegue|preciso(?: que você)?|quero(?: que você)?|me ajud[ae] a|please|can you)[\s,:]+)+/i;
export const nameFromTitle = (title: string): string | undefined => organizedName(plain(scrub(title), 400).replace(FILLER, ''));

const GROUP_EMOJIS = ['📁', '🧩', '🚀', '🛠️', '🌐', '📱', '🎨', '🧪', '📚', '🤖', '🛍️', '🎬', '🎮', '🔒', '📊', '🌱'];
export function groupEmoji(name: string): string {
  let h = 0;
  for (const c of foldText(name)) h = (h * 31 + c.codePointAt(0)!) >>> 0;
  return GROUP_EMOJIS[h % GROUP_EMOJIS.length]!;
}

const ITEM_EMOJIS: readonly (readonly [RegExp, string])[] = [
  [/\b(?:bug|erro|fix|corrig|quebr|crash|falh)/, '🐛'],
  [/\b(?:test|qa\b)/, '🧪'],
  [/\b(?:doc|readme|wiki|texto|artigo)/, '📝'],
  [/\b(?:deploy|release|publica|build|ci\b)/, '🚀'],
  [/\b(?:design|layout|tela|css|visual|ui\b)/, '🎨'],
  [/\b(?:video|reel|trailer|edic)/, '🎬'],
  [/\b(?:seguranc|security|auth|login|senha)/, '🔒'],
  [/\b(?:pagamento|checkout|loja|venda|stripe)/, '🛒'],
  [/\b(?:banco|database|sql|migrac)/, '🗄️'],
];
/** What the title suggests, else the group's own emoji: a whole list with the same mark says nothing. */
export const itemEmoji = (title: string, group: string): string => ITEM_EMOJIS.find(([re]) => re.test(foldText(title)))?.[1] ?? group;

export const validEmoji = (s: string): string | undefined => (Emoji.safeParse(s).success ? s : undefined);
