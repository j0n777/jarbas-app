import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeCut } from '@jarbas/core';
import { z } from 'zod';

/*
 * The Jarbas manual (docs/wiki/*.md): one page per feature, in PT-BR, versioned with the app. It serves the user (a Help
 * entry later) and the brain (the index in the prompt and the `jarbas_wiki` tool). Pure and local: files from the
 * repository, no network, no writes. A page is trusted app content, but it grants no permission.
 */

/** The sections every page has, in this order (the `## ` headings of the body). */
export const WIKI_SECTIONS = ['O que é', 'Como usar por voz', 'Como usar pela interface', 'Limites e segurança', 'Perguntas frequentes'] as const;

/** The pages of the manual, in the order of the index (an extra page is appended after them, alphabetically). */
export const WIKI_PAGE_ORDER: readonly string[] = [
  'comecar', 'primeiros-passos', 'conversa', 'voz', 'visao', 'ativacao', 'sessoes', 'confirmacoes', 'permissoes', 'projetos', 'sessoes-externas', 'hermes', 'grok-bot', 'muse', 'midia', 'mapa', 'pc', 'conexoes', 'tarefas', 'autonomia', 'cerebro',
  'memorias', 'vault', 'reflexoes', 'skills', 'alma', 'rotinas', 'backup', 'modos', 'atalhos', 'celular', 'privacidade', 'pareamento', 'problemas', 'limites',
];

export const WIKI_RESUMO_MAX = 200;
/** `readWiki` never returns more than this many characters (a page is cut with a pointer to its sections). */
export const WIKI_READ_MAX = 4000;
export const WIKI_SEARCH_DEFAULT_K = 3;
export const WIKI_SEARCH_MAX_K = 5;
const WIKI_FILE_MAX_BYTES = 200 * 1024;

const WikiMeta = z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(40),
  titulo: z.string().min(1).max(80),
  resumo: z.string().min(1).max(WIKI_RESUMO_MAX),
  apelidos: z.array(z.string().min(1).max(100)).min(1).max(40),
  onde: z.string().min(1).max(400),
  quem: z.array(z.enum(['interface', 'voz', 'cérebro'])).min(1).max(3),
  cobre: z.array(z.string().min(1).max(120)).min(1).max(40),
});
export type WikiMeta = z.infer<typeof WikiMeta>;

export interface WikiSection {
  heading: string;
  text: string;
}

export interface WikiPage extends WikiMeta {
  secoes: readonly WikiSection[];
}

export class WikiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WikiError';
  }
}

/** Lowercase, accents and marks removed (NFD): "Sessões" and "sessoes" are the same word. */
export const foldWiki = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function unquote(v: string): string {
  const t = v.trim();
  return t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) ? t.slice(1, -1) : t;
}

/** The tiny front matter: `key: value`, `key: [a, b]` or `key:` followed by `  - item` lines. Anything else is an error. */
function parseFrontMatter(block: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  let listKey: string | undefined;
  for (const raw of block.split('\n')) {
    if (raw.trim() === '') continue;
    const item = /^\s+-\s+(.*)$/.exec(raw);
    if (item) {
      if (listKey === undefined) throw new WikiError(`item de lista sem chave: "${raw.trim()}"`);
      (out[listKey] as string[]).push(unquote(item[1]!));
      continue;
    }
    const kv = /^([a-z]+):\s*(.*)$/.exec(raw);
    if (!kv) throw new WikiError(`linha inválida no cabeçalho: "${raw.trim()}"`);
    const key = kv[1]!;
    if (Object.hasOwn(out, key)) throw new WikiError(`chave repetida no cabeçalho: ${key}`);
    const value = kv[2]!.trim();
    listKey = undefined;
    if (value === '') {
      out[key] = [];
      listKey = key;
    } else if (value.startsWith('[') && value.endsWith(']')) {
      out[key] = value
        .slice(1, -1)
        .split(',')
        .map((x) => unquote(x))
        .filter((x) => x !== '');
    } else {
      out[key] = unquote(value);
    }
  }
  return out;
}

/**
 * Parses one page. `fileName` is the file's name without the extension: the page's `id` must be the same (a copied
 * file with a stale id would answer for another page). Throws `WikiError` with a PT-BR reason.
 */
export function parseWikiPage(source: string, fileName: string): WikiPage {
  const text = source.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (!text.startsWith('---\n')) throw new WikiError('a página precisa começar com o cabeçalho "---"');
  const end = text.indexOf('\n---\n', 3);
  if (end < 0) throw new WikiError('o cabeçalho não termina com "---"');
  const parsed = WikiMeta.safeParse(parseFrontMatter(text.slice(4, end)));
  if (!parsed.success) {
    throw new WikiError(`cabeçalho inválido: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'cabeçalho'}: ${i.message}`).join('; ')}`);
  }
  const meta = parsed.data;
  if (meta.id !== fileName) throw new WikiError(`o id "${meta.id}" não é o nome do arquivo "${fileName}"`);
  const body = text.slice(end + 5);
  const parts = body.split(/^## (.*)$/m);
  // parts: [preamble, heading1, text1, heading2, text2, ...]
  if (parts[0]!.trim() !== '') throw new WikiError('há texto antes da primeira seção "## "');
  const secoes: WikiSection[] = [];
  for (let i = 1; i < parts.length; i += 2) secoes.push({ heading: parts[i]!.trim(), text: (parts[i + 1] ?? '').trim() });
  const headings = secoes.map((s) => s.heading);
  if (headings.length !== WIKI_SECTIONS.length || headings.some((h, i) => h !== WIKI_SECTIONS[i])) {
    throw new WikiError(`as seções devem ser exatamente, em ordem: ${WIKI_SECTIONS.join(' · ')} (achei: ${headings.join(' · ') || 'nenhuma'})`);
  }
  if (secoes.some((s) => s.text === '')) throw new WikiError('há uma seção vazia');
  return { ...meta, secoes };
}

export interface WikiLoad {
  dir: string;
  pages: readonly WikiPage[];
  /** Files that were skipped, with the reason (an invalid page never breaks the others). */
  problems: readonly { file: string; reason: string }[];
}

/** Reads every `*.md` of `dir`; invalid pages are reported in `problems` and left out. Sorted by the index order. */
export function loadWikiDir(dir: string): WikiLoad {
  const pages: WikiPage[] = [];
  const problems: { file: string; reason: string }[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.md')).sort()) {
    try {
      const full = path.join(dir, file);
      if (statSync(full).size > WIKI_FILE_MAX_BYTES) throw new WikiError('arquivo grande demais');
      pages.push(parseWikiPage(readFileSync(full, 'utf8'), file.slice(0, -3)));
    } catch (err) {
      problems.push({ file, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  const rank = (id: string) => {
    const i = WIKI_PAGE_ORDER.indexOf(id);
    return i < 0 ? WIKI_PAGE_ORDER.length : i;
  };
  pages.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
  return { dir, pages, problems };
}

/**
 * Where the manual lives at runtime. The daemon runs from the repository (like the hook script, resolved from
 * `import.meta.url`), so `docs/wiki` is found walking up from this file; `JARBAS_WIKI_DIR` (an explicit override, e.g.
 * for a packaged build) comes first. The current directory is never searched (whatever folder the daemon was started
 * from must not be able to supply the manual that is injected into the brain's prompt): undefined when not found.
 * `from` is where the walk starts (tests; default: this file).
 */
export function findWikiDir(from: string = path.dirname(fileURLToPath(import.meta.url))): string | undefined {
  const candidates: string[] = [];
  const override = process.env.JARBAS_WIKI_DIR;
  if (override) candidates.push(override);
  const walk = (start: string) => {
    let dir = start;
    for (let i = 0; i < 8; i++) {
      candidates.push(path.join(dir, 'docs', 'wiki'));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  };
  walk(from);
  return candidates.find((d) => existsSync(path.join(d, 'comecar.md')));
}

let cache: WikiLoad | undefined;

/** The manual of this installation, loaded once (an empty manual when the folder is not found). */
export function loadWiki(): WikiLoad {
  if (cache) return cache;
  const dir = findWikiDir();
  cache = dir ? loadWikiDir(dir) : { dir: '', pages: [], problems: [{ file: 'docs/wiki', reason: 'pasta da wiki não encontrada' }] };
  return cache;
}

/** Forgets the cached manual (tests, or a page edited while the daemon runs). */
export function resetWikiCache(): void {
  cache = undefined;
}

/** The index for the system prompt: one line per page, `id — resumo — onde`. */
export function buildWikiIndex(pages: readonly WikiPage[] = loadWiki().pages): string {
  return pages.map((p) => `${p.id} — ${p.resumo} — ${p.onde}`).join('\n');
}

const STOPWORDS: ReadonlySet<string> = new Set(
  ('a o as os um uma uns umas de do da dos das no na nos nas em e ou para pra pro por com sem que como qual quais onde quando ' +
    'eu me meu minha meus minhas se ao aos la ca isso esse essa este esta ele ela voce vc faco fazer fazem posso pode podem quero ' +
    'queria preciso tem ter ha ja vai ser sao jarbas pelo pela tudo mais muito so').split(' '),
);

/** One lowercase accent-free word, with the plural and "-ões/-ães" folded away ("sessões" → "sessao", "palmas" → "palma"). */
function stem(w: string): string {
  let s = w;
  if (s.length > 4 && (s.endsWith('oes') || s.endsWith('aes'))) s = `${s.slice(0, -3)}ao`;
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  return s;
}

/** Words of a text for matching: folded, split, without stop words, stemmed. */
export function wikiTokens(text: string): string[] {
  return foldWiki(text)
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '' && !STOPWORDS.has(w))
    .map(stem);
}

const FIELD_WEIGHT = { apelido: 6, titulo: 5, id: 4, resumo: 3, onde: 2, cobre: 1.5, corpo: 0.5 } as const;
const PREFIX_FACTOR = 0.6;
const PREFIX_MIN = 5;

const matchWeight = (token: string, field: ReadonlySet<string>): number => {
  if (field.has(token)) return 1;
  if (token.length >= PREFIX_MIN) {
    for (const f of field) if (f.length >= PREFIX_MIN && f.slice(0, PREFIX_MIN) === token.slice(0, PREFIX_MIN)) return PREFIX_FACTOR;
  }
  return 0;
};

function containsRun(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i + needle.length <= haystack.length; i++) if (needle.every((w, k) => haystack[i + k] === w)) return true;
  return false;
}

interface Prepared {
  page: WikiPage;
  titulo: Set<string>;
  id: Set<string>;
  resumo: Set<string>;
  onde: Set<string>;
  cobre: Set<string>;
  corpo: Set<string>;
  apelidos: string[][];
}

const prepCache = new WeakMap<WikiPage, Prepared>();
function prepare(page: WikiPage): Prepared {
  let p = prepCache.get(page);
  if (!p) {
    p = {
      page,
      titulo: new Set(wikiTokens(page.titulo)),
      id: new Set(wikiTokens(page.id.replace(/-/g, ' '))),
      resumo: new Set(wikiTokens(page.resumo)),
      onde: new Set(wikiTokens(page.onde)),
      cobre: new Set(wikiTokens(page.cobre.join(' '))),
      corpo: new Set(wikiTokens(page.secoes.map((s) => s.text).join(' '))),
      apelidos: page.apelidos.map(wikiTokens).filter((a) => a.length > 0),
    };
    prepCache.set(page, p);
  }
  return p;
}

function score(p: Prepared, query: readonly string[]): number {
  const unique = [...new Set(query)];
  let total = 0;
  for (const t of unique) {
    let best = 0;
    for (const apelido of p.apelidos) best = Math.max(best, matchWeight(t, new Set(apelido)) * FIELD_WEIGHT.apelido);
    total += best;
    total += matchWeight(t, p.titulo) * FIELD_WEIGHT.titulo;
    total += matchWeight(t, p.id) * FIELD_WEIGHT.id;
    total += matchWeight(t, p.resumo) * FIELD_WEIGHT.resumo;
    total += matchWeight(t, p.onde) * FIELD_WEIGHT.onde;
    total += matchWeight(t, p.cobre) * FIELD_WEIGHT.cobre;
    total += matchWeight(t, p.corpo) * FIELD_WEIGHT.corpo;
  }
  // a nickname said (almost) as it is: "importar as sessões do claude code", "três palmas"
  for (const apelido of p.apelidos) {
    if (apelido.length >= 2 && containsRun(query, apelido)) total += 10 + apelido.length;
    else if (query.length >= 2 && containsRun(apelido, query)) total += 8 + query.length;
    else if (apelido.length === 1 && query.length === 1 && apelido[0] === query[0]) total += 8;
  }
  return total;
}

function bestSection(page: WikiPage, query: readonly string[]): string {
  const q = new Set(query);
  let best = page.secoes[0]!.heading;
  let bestScore = 0;
  for (const s of page.secoes) {
    const head = new Set(wikiTokens(s.heading));
    const body = new Set(wikiTokens(s.text));
    let sc = 0;
    for (const t of q) sc += (head.has(t) ? 3 : 0) + (body.has(t) ? 1 : 0);
    if (sc > bestScore) {
      best = s.heading;
      bestScore = sc;
    }
  }
  return best;
}

export interface WikiHit {
  id: string;
  titulo: string;
  onde: string;
  /** The section whose words match the query best. */
  secao: string;
}

/** The pages that best answer `query` (accent- and case-insensitive word overlap, nicknames first), best first. */
export function searchWiki(query: string, k: number = WIKI_SEARCH_DEFAULT_K, pages: readonly WikiPage[] = loadWiki().pages): WikiHit[] {
  const tokens = wikiTokens(query);
  if (tokens.length === 0) return [];
  const limit = Number.isInteger(k) ? Math.min(WIKI_SEARCH_MAX_K, Math.max(1, k)) : WIKI_SEARCH_DEFAULT_K;
  return pages
    .map((page) => ({ page, score: score(prepare(page), tokens) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.page.id.localeCompare(b.page.id))
    .slice(0, limit)
    .map(({ page }) => ({ id: page.id, titulo: page.titulo, onde: page.onde, secao: bestSection(page, tokens) }));
}

export type WikiRead =
  | { ok: true; id: string; secao?: string; texto: string; cortado: boolean }
  | { ok: false; motivo: string };

function findSection(page: WikiPage, wanted: string): WikiSection | undefined {
  const w = foldWiki(wanted).trim();
  if (w === '') return undefined;
  const alias = w === 'faq' ? 'perguntas' : w;
  return page.secoes.find((s) => foldWiki(s.heading) === alias) ?? page.secoes.find((s) => foldWiki(s.heading).includes(alias));
}

/**
 * A page, or one of its sections (matched by name, accents ignored; "voz", "interface", "limites", "faq" are enough),
 * at most WIKI_READ_MAX characters. A longer page is cut with a pointer to the section names.
 */
export function readWiki(id: string, section?: string, pages: readonly WikiPage[] = loadWiki().pages): WikiRead {
  const page = pages.find((p) => p.id === id);
  if (!page) return { ok: false, motivo: `página desconhecida: ${safeCut(id, 40)}. Páginas: ${pages.map((p) => p.id).join(', ')}` };
  const head = `# ${page.titulo}\nOnde: ${page.onde}\n`;
  let body: string;
  let secao: string | undefined;
  if (section !== undefined) {
    const s = findSection(page, section);
    if (!s) return { ok: false, motivo: `seção desconhecida: ${safeCut(section, 40)}. Seções: ${page.secoes.map((x) => x.heading).join(' · ')}` };
    secao = s.heading;
    body = `\n## ${s.heading}\n${s.text}`;
  } else {
    body = page.secoes.map((s) => `\n## ${s.heading}\n${s.text}`).join('\n');
  }
  const full = `${head}${body}`;
  if (full.length <= WIKI_READ_MAX) return { ok: true, id: page.id, ...(secao !== undefined ? { secao } : {}), texto: full, cortado: false };
  const note = `\n[…cortado; peça uma seção: ${page.secoes.map((x) => x.heading).join(' · ')}]`;
  const texto = `${safeCut(full, WIKI_READ_MAX - note.length)}${note}`;
  return { ok: true, id: page.id, ...(secao !== undefined ? { secao } : {}), texto, cortado: true };
}
