import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWiki, readWiki, searchWiki } from '../src/index';

describe('wiki: skills (Front 4)', () => {
  const wiki = loadWiki();
  const page = wiki.pages.find((p) => p.id === 'skills')!;
  const text = (id: string) => wiki.pages.find((p) => p.id === id)!.secoes.map((s) => s.text).join('\n');

  it('loads without problems and covers the real dialog and the three tools', () => {
    expect(wiki.problems).toEqual([]);
    expect(page.cobre).toEqual(expect.arrayContaining(['dialogo:skills', 'ferramenta:listar_skills', 'ferramenta:ver_skill', 'ferramenta:rodar_skill']));
    expect(page.onde).toContain('Menu → Capacidades → Skills');
    // the dialog kind it covers exists in the app's closed list
    const ipc = fs.readFileSync(path.resolve(__dirname, '../../../apps/desktop/src/shared/ipc.ts'), 'utf8');
    expect(/DialogKindSchema = z\.enum\(\[[^\]]*'skills'/.test(ipc)).toBe(true);
  });

  it('is found by the questions people ask', () => {
    for (const q of ['instalar skill', 'como rodar skill', 'skills do github', 'melhorar skill']) expect(searchWiki(q, 3).map((h) => h.id), q).toContain('skills');
    expect(readWiki('skills').ok).toBe(true);
  });

  it('does not promise what v1 does not do, and says what it does', () => {
    const t = text('skills');
    for (const phrase of ['Só Claude Code', 'Nunca scripts', 'Nada de fora se instala, atualiza ou baixa sozinho', 'só as skills que o próprio Jarbas escreve numa reflexão entram sozinhas', 'não existe comando de voz para instalar', 'nunca muda o nível de autonomia', 'sem token', 'Hermes', 'Aceitar esta', 'Verificar atualização']) {
      expect(t.toLowerCase(), phrase).toContain(phrase.toLowerCase());
    }
    expect(t).not.toMatch(/Codex (recebe|já recebe)/);
  });

  it('the neighbouring pages point to it', () => {
    expect(text('rotinas')).toContain('rodar skill');
    expect(text('sessoes')).toContain('/jarbas-skills:');
    expect(text('reflexoes')).toContain('Menu → Capacidades → Skills');
    expect(text('cerebro')).toContain('skills');
  });
});

describe('wiki: Lote G (pesquisa profunda, monitor, OpenClaw)', () => {
  const wiki = loadWiki();
  const text = (id: string) => wiki.pages.find((p) => p.id === id)!.secoes.map((s) => s.text).join('\n');

  it('are found by the questions people ask', () => {
    expect(searchWiki('pesquisa profunda', 3).map((h) => h.id)).toContain('skills');
    expect(searchWiki('openclaw', 3).map((h) => h.id)).toContain('skills');
    expect(searchWiki('monitor avisar quando mudar', 3).map((h) => h.id)).toContain('rotinas');
    expect(searchWiki('rotina a cada 30 minutos', 3).map((h) => h.id)).toContain('rotinas');
  });

  it('say what they do and the limits that matter', () => {
    const s = text('skills').toLowerCase();
    for (const piece of ['pesquisa-profunda', 'pesquisas', 'não confirmado', 'adicionar openclaw', 'contém instruções suspeitas', 'embutidas', 'não volta sozinha']) expect(s, piece).toContain(piece);
    const r = text('rotinas').toLowerCase();
    for (const piece of ['de 5 a 1440', 'novo monitor', '48 vezes por dia', 'sem juntar as rodadas perdidas', 'só um monitor roda de cada vez', 'dado, nunca ordem']) expect(r, piece).toContain(piece);
  });
});
