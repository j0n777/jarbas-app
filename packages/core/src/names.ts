import { SESSION_NAME_MAX } from '@jarbas/protocol';
import { safeCut, stripControl } from './text';

/*
 * Item 0 — session names: tolerant matching of what the user says against the names of known sessions, and the short,
 * stable name Jarbas gives a session it creates. Pure functions (no I/O, no clock).
 */

/** NFKD without marks, lowercase, only letters/digits separated by one space. */
export function foldName(s: string): string {
  return s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
export function nameTokens(s: string): string[] {
  const f = foldName(s);
  return f === '' ? [] : f.split(' ');
}

export interface NameCandidate<T> {
  name: string;
  item: T;
}
export type NameMatch<T> = { kind: 'one'; item: T } | { kind: 'many'; items: T[] } | { kind: 'similar'; items: T[] } | { kind: 'none' };

const SPEECH_NOISE = new Set(['sessao', 'sessoes', 'a', 'o', 'as', 'os', 'da', 'do', 'de', 'na', 'no', 'essa', 'esse', 'aquela', 'aquele', 'chamada', 'chamado']);
const SUGGEST_MAX = 5;

/** Edit distance, giving up (returning max + 1) as soon as it must exceed `max`. */
function levenshtein(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}
const allowed = (len: number): number => (len <= 3 ? 0 : len <= 7 ? 1 : 2);

/**
 * A strong match is every word of the query equal to a word of the name (or a prefix of one, from 4 letters), any order,
 * no accents, no case: one → resolves; several → ambiguity (the caller asks which). No strong match but every word within a
 * light edit distance (a transcription slip) → `similar`: only ever a suggestion.
 */
export function matchSessionName<T>(query: string, candidates: readonly NameCandidate<T>[]): NameMatch<T> {
  const all = nameTokens(query);
  const kept = all.filter((t) => !SPEECH_NOISE.has(t));
  const q = kept.length > 0 ? kept : all;
  if (q.length === 0) return { kind: 'none' };
  const strong: T[] = [];
  const similar: T[] = [];
  for (const cand of candidates) {
    const words = nameTokens(cand.name);
    if (words.length === 0) continue;
    if (q.every((t) => words.some((w) => w === t || (t.length >= 4 && w.startsWith(t))))) {
      strong.push(cand.item);
    } else if (q.every((t) => words.some((w) => levenshtein(t, w, allowed(t.length)) <= allowed(t.length)))) {
      similar.push(cand.item);
    }
  }
  if (strong.length === 1) return { kind: 'one', item: strong[0]! };
  if (strong.length > 1) return { kind: 'many', items: strong.slice(0, SUGGEST_MAX) };
  if (similar.length > 0) return { kind: 'similar', items: similar.slice(0, SUGGEST_MAX) };
  return { kind: 'none' };
}

const COMMAND_WORDS = new Set(
  'crie cria criar faca faz fazer abra abre abrir ajuste ajusta corrija corrige mude muda troque troca coloque coloca me minha meu um uma para pra que e em no na por com o a as os de do da das dos ao aos nos nas quero preciso favor'.split(' '),
);
const GENERIC_TITLES = new Set(['sessao', 'nova sessao', 'claude', 'codex', 'shell', 'hermes', 'gemini', 'antigravity', 'opencode', 'trabalho', 'tarefa', 'task', 'teste']);
const THEME_MAX = 28;
const THEME_WORDS = 4;

function cutAtWord(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = safeCut(s, max);
  if (s.charAt(head.length) === ' ') return head.trimEnd();
  const space = head.lastIndexOf(' ');
  return (space > 0 ? head.slice(0, space) : head).trimEnd();
}
const clean = (s: string): string => stripControl(s).replace(/\s+/g, ' ').trim();
const capitalize = (s: string): string => (s === '' ? s : s.charAt(0).toUpperCase() + s.slice(1));

/**
 * The short, stable name of a session Jarbas creates: the topic (the tool's title unless it is generic, else the first
 * significant words of the request, else "Sessão"), then " — <project>" unless the topic already says it; unique among
 * `taken` (folded; suffix " 2", " 3", …); at most SESSION_NAME_MAX; no control characters. Deterministic.
 */
export function deriveSessionName(input: { title?: string; request?: string; projectName?: string }, taken: Iterable<string>): string {
  const title = input.title !== undefined ? clean(input.title) : '';
  let theme = '';
  if (title !== '' && !GENERIC_TITLES.has(foldName(title))) theme = cutAtWord(title, THEME_MAX);
  if (theme === '' && input.request !== undefined) {
    const words = clean(input.request)
      .split(' ')
      .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
      .filter((w) => w !== '' && !COMMAND_WORDS.has(foldName(w)))
      .slice(0, THEME_WORDS);
    theme = cutAtWord(words.join(' '), THEME_MAX);
  }
  if (theme === '') theme = 'Sessão';
  theme = capitalize(theme);
  const project = input.projectName !== undefined ? clean(input.projectName) : '';
  const themeWords = new Set(nameTokens(theme));
  const projectInTheme = nameTokens(project).some((t) => t.length >= 3 && themeWords.has(t));
  const used = new Set<string>();
  for (const t of taken) used.add(foldName(t));
  const build = (n: number): string => {
    const tail = n === 1 ? '' : ` ${n}`;
    const proj = project !== '' && !projectInTheme ? ` — ${project}` : '';
    const room = SESSION_NAME_MAX - theme.length - tail.length;
    const shown = proj === '' ? '' : room > 3 ? safeCut(proj, room).trimEnd() : '';
    return `${theme}${shown}${tail}`;
  };
  for (let n = 1; ; n++) {
    const name = build(n);
    if (!used.has(foldName(name))) return name;
  }
}
