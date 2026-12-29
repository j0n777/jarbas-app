/*
 * "Ajuda e tutorial": the wiki pages (docs/wiki/*.md) bundled into the page as raw text and shown read-only. The same
 * files the brain reads; nothing here is HTML or a link (help/markdown.tsx renders React elements and text only).
 */

export interface HelpPage {
  id: string;
  titulo: string;
  resumo: string;
  onde: string;
  apelidos: readonly string[];
  /** The page without its front matter. */
  body: string;
}

/** Parses one wiki file (front matter between the first two `---` lines, then the body). Undefined when it has no id/title. */
export function parseHelpPage(raw: string): HelpPage | undefined {
  const text = raw.replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return undefined;
  const front = m[1] ?? '';
  const scalar = (key: string): string => new RegExp(`^${key}:[ \t]*(.*)$`, 'm').exec(front)?.[1]?.trim() ?? '';
  const apelidos: string[] = [];
  const block = /^apelidos:[ \t]*\n((?:[ \t]+-[^\n]*\n?)*)/m.exec(front)?.[1] ?? '';
  for (const line of block.split('\n')) {
    const a = /^[ \t]+-[ \t]*(.+)$/.exec(line)?.[1]?.trim();
    if (a) apelidos.push(a);
  }
  const id = scalar('id');
  const titulo = scalar('titulo');
  if (!id || !titulo) return undefined;
  return { id, titulo, resumo: scalar('resumo'), onde: scalar('onde'), apelidos, body: (m[2] ?? '').trim() };
}

/** The pages of the raw files, by title. */
export function helpPages(files: Record<string, string>): HelpPage[] {
  return Object.entries(files)
    .filter(([name]) => !/README\.md$/i.test(name))
    .flatMap(([, raw]) => parseHelpPage(raw) ?? [])
    .sort((a, b) => a.titulo.localeCompare(b.titulo, 'pt-BR'));
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** The pages whose title, summary, nicknames or place match every word of `query` (all of them when empty). */
export function filterHelp(pages: readonly HelpPage[], query: string): HelpPage[] {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...pages];
  return pages.filter((p) => {
    const hay = norm([p.titulo, p.resumo, p.onde, ...p.apelidos].join(' '));
    return words.every((w) => hay.includes(w));
  });
}
