import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMAND_EXAMPLES, COMMAND_GROUPS, TRY_NOW, TRY_NOW_IDS, filterCommands } from '../../src/renderer/commands/model';

const WIKI = path.resolve(__dirname, '../../../../docs/wiki');
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const page = (id: string) => norm(readFileSync(path.join(WIKI, `${id}.md`), 'utf8'));

describe('O que pedir: the examples are things the app really does', () => {
  it('every example names a wiki page and the proof is written in that page (the phrase itself, or the tool / sentence that documents it)', () => {
    expect(COMMAND_EXAMPLES.length).toBeGreaterThanOrEqual(15);
    for (const e of COMMAND_EXAMPLES) {
      expect(e.fonte, e.id).toMatch(/^[a-z-]+$/);
      expect(norm(e.prova).length, e.id).toBeGreaterThan(5);
      expect(page(e.fonte), `${e.id} → ${e.fonte}: "${e.prova}"`).toContain(norm(e.prova));
    }
  });

  it('a request typed into the box is never addressed to the wake word', () => {
    for (const e of COMMAND_EXAMPLES) expect(e.texto, e.id).not.toMatch(/^(ei )?jarbas\b/i);
  });

  it('ids are unique, texts fit the box and are not empty, groups are not empty', () => {
    expect(new Set(COMMAND_EXAMPLES.map((e) => e.id)).size).toBe(COMMAND_EXAMPLES.length);
    expect(new Set(COMMAND_EXAMPLES.map((e) => e.texto)).size).toBe(COMMAND_EXAMPLES.length);
    for (const e of COMMAND_EXAMPLES) expect(e.texto.length, e.id).toBeLessThanOrEqual(160);
    for (const g of COMMAND_GROUPS) expect(g.itens.length, g.id).toBeGreaterThan(0);
  });

  it('the tutorial offers four read-only examples from four different themes', () => {
    expect(TRY_NOW).toHaveLength(4);
    expect(TRY_NOW.map((e) => e.id)).toEqual([...TRY_NOW_IDS]);
    const theme = (id: string) => COMMAND_GROUPS.find((g) => g.itens.some((e) => e.id === id))!.id;
    expect(new Set(TRY_NOW_IDS.map(theme)).size).toBe(4);
  });
});

describe('filterCommands', () => {
  it('everything for an empty query; every word must match (text, theme, note), accents and case ignored', () => {
    expect(filterCommands('').flatMap((g) => g.itens)).toHaveLength(COMMAND_EXAMPLES.length);
    expect(filterCommands('DISCO').flatMap((g) => g.itens.map((e) => e.id))).toEqual(['pc-disco']);
    expect(filterCommands('musica pausa').flatMap((g) => g.itens.map((e) => e.id))).toEqual(['musica-pausa']);
    expect(filterCommands('computador').flatMap((g) => g.itens).length).toBeGreaterThanOrEqual(4);
    expect(filterCommands('xyzzy')).toEqual([]);
  });
});
