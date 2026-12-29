import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRAIN_TOOLS,
  buildWikiIndex,
  findWikiDir,
  foldWiki,
  loadWiki,
  loadWikiDir,
  parseWikiPage,
  readWiki,
  searchWiki,
  WIKI_PAGE_ORDER,
  WIKI_READ_MAX,
  WIKI_RESUMO_MAX,
  WIKI_SECTIONS,
  type WikiPage,
} from '../src/index';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const WIKI_DIR = path.join(REPO, 'docs', 'wiki');
const { pages, problems } = loadWikiDir(WIKI_DIR);
const toolNames = new Set(BRAIN_TOOLS.map((t) => t.name as string));
const first = (q: string) => searchWiki(q)[0]?.id;

const VALID = `---
id: exemplo
titulo: Exemplo
resumo: Uma página de teste.
apelidos:
  - um exemplo
onde: Menu → Teste
quem: [interface, voz]
cobre:
  - tela:Teste
---

## O que é

Texto um.

## Como usar por voz

Texto dois.

## Como usar pela interface

Texto três.

## Limites e segurança

Texto quatro.

## Perguntas frequentes

Texto cinco.
`;

describe('the manual in docs/wiki', () => {
  it('has the twenty pages of the spec plus "primeiros-passos" (Item 0) and "permissoes", all valid (id = file name, fixed model, five sections)', () => {
    expect(problems).toEqual([]);
    expect(pages.map((p) => p.id).sort()).toEqual([...WIKI_PAGE_ORDER].sort());
    expect(pages).toHaveLength(34);
    for (const p of pages) {
      expect(p.secoes.map((s) => s.heading), p.id).toEqual([...WIKI_SECTIONS]);
      expect(p.resumo.length, p.id).toBeLessThanOrEqual(WIKI_RESUMO_MAX);
    }
  });

  it('is found at runtime from the repository, and cached', () => {
    expect(findWikiDir()).toBe(WIKI_DIR);
    expect(loadWiki().pages).toHaveLength(34);
    expect(loadWiki()).toBe(loadWiki());
  });

  it('fails closed: the current directory is never searched for the manual (only JARBAS_WIKI_DIR and the module walk)', () => {
    const lookalike = mkdtempSync(path.join(os.tmpdir(), 'jarbas-wiki-cwd-'));
    const isolated = mkdtempSync(path.join(os.tmpdir(), 'jarbas-wiki-from-'));
    const saved = process.env.JARBAS_WIKI_DIR;
    delete process.env.JARBAS_WIKI_DIR;
    try {
      mkdirSync(path.join(lookalike, 'docs', 'wiki'), { recursive: true });
      writeFileSync(path.join(lookalike, 'docs', 'wiki', 'comecar.md'), 'forjado');
      vi.spyOn(process, 'cwd').mockReturnValue(lookalike);
      expect(findWikiDir(isolated)).toBeUndefined();
      // the explicit override still works
      process.env.JARBAS_WIKI_DIR = path.join(lookalike, 'docs', 'wiki');
      expect(findWikiDir(isolated)).toBe(path.join(lookalike, 'docs', 'wiki'));
    } finally {
      vi.restoreAllMocks();
      if (saved === undefined) delete process.env.JARBAS_WIKI_DIR;
      else process.env.JARBAS_WIKI_DIR = saved;
      rmSync(lookalike, { recursive: true, force: true });
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  it('never names a brain tool that does not exist', () => {
    for (const p of pages) {
      const body = p.secoes.map((s) => s.text).join('\n');
      // anything shaped like a tool name (snake_case) in the text must be a real tool
      for (const word of body.match(/\b[a-z]{2,}(?:_[a-z]+)+\b/g) ?? []) expect(toolNames.has(word), `${p.id}: ${word}`).toBe(true);
      for (const c of p.cobre.filter((x) => x.startsWith('ferramenta:'))) expect(toolNames.has(c.slice('ferramenta:'.length)), `${p.id}: ${c}`).toBe(true);
    }
  });

  it('covers every brain tool and every dialog of the app', () => {
    const covered = new Set(pages.flatMap((p) => p.cobre));
    for (const t of toolNames) expect(covered.has(`ferramenta:${t}`), `ferramenta ${t} sem página`).toBe(true);
    const ipc = readFileSync(path.join(REPO, 'apps/desktop/src/shared/ipc.ts'), 'utf8');
    const kinds = /DialogKindSchema = z\.enum\(\[([^\]]+)\]\)/.exec(ipc)?.[1]?.match(/'([a-z_]+)'/g)?.map((s) => s.slice(1, -1)) ?? [];
    expect(kinds.length).toBeGreaterThanOrEqual(12);
    for (const k of kinds) expect(covered.has(`dialogo:${k}`), `diálogo ${k} sem página`).toBe(true);
  });

  it('lists every Menu item of the app in the "onde" of some page', () => {
    const src = readFileSync(path.join(REPO, 'apps/desktop/src/renderer/quick-menu/QuickMenu.tsx'), 'utf8');
    const block = /export const MENU_DIALOGS[\s\S]*?\n\];/.exec(src)?.[0] ?? '';
    const items: string[] = [];
    let group = '';
    for (const m of block.matchAll(/title:\s*'([^']+)'|label:\s*'([^']+)'/g)) {
      if (m[1]) group = m[1];
      else items.push(`Menu → ${group} → ${m[2]}`);
    }
    // the mode switch each host appends to "Sistema"
    const island = readFileSync(path.join(REPO, 'apps/desktop/src/renderer/island/Island.tsx'), 'utf8');
    const dock = readFileSync(path.join(REPO, 'apps/desktop/src/renderer/pages/dock/DockBar.tsx'), 'utf8');
    for (const [file, label] of [[island, /key: 'mode', icon: 'mode', label: '([^']+)'/], [dock, /key: 'mode', icon: 'mode', label: '([^']+)'/]] as const) {
      const m = label.exec(file);
      expect(m, 'mode label not found').not.toBeNull();
      items.push(`Menu → Sistema → ${m![1]}`);
    }
    expect(items.length).toBeGreaterThanOrEqual(12);
    const onde = pages.map((p) => p.onde).join('\n');
    for (const item of items) expect(onde, item).toContain(item);
  });

  it('builds the index: one line per page, "id — resumo — onde", in the spec order', () => {
    const lines = buildWikiIndex().split('\n');
    expect(lines).toHaveLength(34);
    expect(lines.map((l) => l.split(' — ')[0])).toEqual([...WIKI_PAGE_ORDER]);
    for (const l of lines) {
      const [id, resumo, onde] = l.split(' — ');
      const page = pages.find((p) => p.id === id)!;
      expect(l).toBe(`${page.id} — ${page.resumo} — ${page.onde}`);
      expect(resumo!.length).toBeGreaterThan(10);
      expect(onde!.length).toBeGreaterThan(3);
    }
  });
});

describe('parseWikiPage', () => {
  it('parses a valid page, with CRLF and a BOM', () => {
    const p = parseWikiPage(`﻿${VALID.replace(/\n/g, '\r\n')}`, 'exemplo');
    expect(p).toMatchObject({ id: 'exemplo', titulo: 'Exemplo', quem: ['interface', 'voz'], onde: 'Menu → Teste', apelidos: ['um exemplo'] });
    expect(p.secoes.map((s) => s.text)).toEqual(['Texto um.', 'Texto dois.', 'Texto três.', 'Texto quatro.', 'Texto cinco.']);
  });

  it('rejects a page whose id differs from the file name', () => {
    expect(() => parseWikiPage(VALID, 'outro')).toThrow(/não é o nome do arquivo/);
  });

  it('rejects a bad header, a long resumo, an unknown key, a missing or reordered section', () => {
    expect(() => parseWikiPage(VALID.replace('---\nid', 'id'), 'exemplo')).toThrow(/cabeçalho/);
    expect(() => parseWikiPage(VALID.replace('Uma página de teste.', 'x'.repeat(WIKI_RESUMO_MAX + 1)), 'exemplo')).toThrow(/resumo/);
    expect(() => parseWikiPage(VALID.replace('onde:', 'extra: 1\nonde:'), 'exemplo')).toThrow(/cabeçalho inválido/);
    expect(() => parseWikiPage(VALID.replace('quem: [interface, voz]', 'quem: [robô]'), 'exemplo')).toThrow(/quem/);
    expect(() => parseWikiPage(VALID.replace('## Limites e segurança\n\nTexto quatro.\n\n', ''), 'exemplo')).toThrow(/seções/);
    expect(() => parseWikiPage(VALID.replace('## O que é', '## Visão geral'), 'exemplo')).toThrow(/seções/);
    expect(() => parseWikiPage(VALID.replace('## O que é\n\nTexto um.', '## O que é\n\n'), 'exemplo')).toThrow(/vazia/);
    expect(() => parseWikiPage(VALID.replace('\n---\n\n## O que é', '\n---\n\nsolto\n\n## O que é'), 'exemplo')).toThrow(/antes da primeira seção/);
  });
});

describe('searchWiki', () => {
  it('finds the guaranteed cases first', () => {
    expect(first('importar as sessões do claude code')).toBe('sessoes-externas');
    expect(first('como faço backup')).toBe('backup');
    expect(first('três palmas')).toBe('rotinas');
    expect(first('mudar a autonomia')).toBe('autonomia');
  });

  it('answers other everyday questions with the right page', () => {
    expect(first('tem backup automático?')).toBe('backup');
    expect(first('como registro um projeto')).toBe('projetos');
    expect(first('quais são os atalhos do teclado')).toBe('atalhos');
    expect(first('o código de pareamento não aparece')).toBe('pareamento');
    expect(first('como baixo os motores de voz')).toBe('voz');
    expect(first('o que o jarbas não faz')).toBe('limites');
    expect(first('quero mudar o jeito que o jarbas fala comigo')).toBe('alma');
    expect(first('aprovar proposta de memória')).toBe('memorias');
    expect(first('duas palmas não acordam')).toBe('ativacao');
    expect(first('trocar para o modo sistema')).toBe('modos');
    expect(first('exportar as tarefas para o obsidian')).toBe('tarefas');
    expect(first('como confirmo um pedido')).toBe('confirmacoes');
    expect(first('dá pra usar no mac')).toBe('limites');
  });

  it('ignores accents and case', () => {
    expect(searchWiki('sessoes externas')).toEqual(searchWiki('sessões externas'));
    expect(searchWiki('SESSÕES EXTERNAS')).toEqual(searchWiki('sessoes externas'));
    expect(first('sessoes externas')).toBe('sessoes-externas');
    expect(foldWiki('Ação Única')).toBe('acao unica');
  });

  it('returns at most k hits (default 3, never more than 5), each with the menu path and the best section', () => {
    const hits = searchWiki('sessões');
    expect(hits.length).toBeLessThanOrEqual(3);
    expect(searchWiki('sessões', 1)).toHaveLength(1);
    expect(searchWiki('sessões', 99).length).toBeLessThanOrEqual(5);
    for (const h of hits) {
      const page = pages.find((p) => p.id === h.id)!;
      expect(h.titulo).toBe(page.titulo);
      expect(h.onde).toBe(page.onde);
      expect(WIKI_SECTIONS as readonly string[]).toContain(h.secao);
    }
    expect(searchWiki('backup')[0]!.secao).toBeTruthy();
  });

  it('finds nothing for empty, stop-word-only or unrelated queries', () => {
    expect(searchWiki('')).toEqual([]);
    expect(searchWiki('   ')).toEqual([]);
    expect(searchWiki('o a de que')).toEqual([]);
    expect(searchWiki('xyzzyplugh')).toEqual([]);
  });
});

describe('readWiki', () => {
  it('reads a page, with its title and menu path, and never more than the cap', () => {
    for (const p of pages) {
      const r = readWiki(p.id);
      expect(r.ok, p.id).toBe(true);
      if (!r.ok) continue;
      expect(r.texto.length, p.id).toBeLessThanOrEqual(WIKI_READ_MAX);
      expect(r.texto.startsWith(`# ${p.titulo}\nOnde: ${p.onde}`)).toBe(true);
    }
  });

  it('reads one section by name (accents and case ignored, short names enough)', () => {
    const page = pages.find((p) => p.id === 'backup')!;
    const lim = readWiki('backup', 'limites');
    expect(lim).toMatchObject({ ok: true, secao: 'Limites e segurança', cortado: false });
    if (lim.ok) {
      expect(lim.texto).toContain(page.secoes[3]!.text);
      expect(lim.texto).not.toContain(page.secoes[1]!.text);
    }
    for (const [asked, heading] of [['voz', 'Como usar por voz'], ['INTERFACE', 'Como usar pela interface'], ['seguranca', 'Limites e segurança'], ['faq', 'Perguntas frequentes'], ['o que é', 'O que é']] as const) {
      expect(readWiki('backup', asked), asked).toMatchObject({ ok: true, secao: heading });
    }
  });

  it('refuses an unknown page or section, listing the valid ones', () => {
    const noPage = readWiki('nao-existe');
    expect(noPage.ok).toBe(false);
    if (!noPage.ok) expect(noPage.motivo).toContain('backup');
    const noSection = readWiki('backup', 'xyz');
    expect(noSection.ok).toBe(false);
    if (!noSection.ok) expect(noSection.motivo).toContain('Limites e segurança');
    expect(readWiki('backup', '   ').ok).toBe(false);
  });

  it('cuts a long page at the cap, pointing to the sections', () => {
    const long: WikiPage = { ...parseWikiPage(VALID, 'exemplo') };
    const big = { ...long, secoes: long.secoes.map((s, i) => (i === 0 ? { ...s, text: 'palavra '.repeat(2000) } : s)) };
    const r = readWiki('exemplo', undefined, [big]);
    expect(r.ok && r.cortado).toBe(true);
    if (r.ok) {
      expect(r.texto.length).toBeLessThanOrEqual(WIKI_READ_MAX);
      expect(r.texto).toContain('peça uma seção');
      expect(r.texto).toContain('Limites e segurança');
    }
    const part = readWiki('exemplo', 'interface', [big]);
    expect(part.ok && part.cortado).toBe(false);
    const bigSection = readWiki('exemplo', 'o que é', [big]);
    expect(bigSection.ok && bigSection.texto.length).toBeLessThanOrEqual(WIKI_READ_MAX);
  });
});
