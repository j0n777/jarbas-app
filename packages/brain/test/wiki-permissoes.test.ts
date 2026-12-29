import { describe, expect, it } from 'vitest';
import { loadWiki, searchWiki } from '../src/index';

describe('wiki: permissões que o Jarbas aprende', () => {
  const wiki = loadWiki();
  const text = (id: string) => wiki.pages.find((p) => p.id === id)!.secoes.map((s) => s.text).join('\n');

  it('has the page, no problems, and says what is never learned and that only the click teaches', () => {
    expect(wiki.problems).toEqual([]);
    const p = wiki.pages.find((x) => x.id === 'permissoes')!;
    expect(p.cobre).toContain('tela:Cartão de permissão');
    const t = text('permissoes');
    for (const phrase of ['Permitir uma vez', 'Sempre neste projeto', '90 segundos', 'nunca é por voz nem por texto digitado', 'Regras aprendidas', 'Remover', 'só o clique do mouse libera', 'nunca o comando']) {
      expect(t, phrase).toContain(phrase);
    }
    for (const never of ['destrutivo', 'rede que escreve', 'node x.js', 'pastas de segredo']) expect(t, never).toContain(never);
  });

  it('keeps the other pages in line: the tutorial step, the style is not autonomy, the card replaces "responda na janela"', () => {
    expect(text('primeiros-passos')).toContain('Estilo de uso');
    expect(text('primeiros-passos')).toContain('Quanto posso fazer sozinho nos seus projetos?');
    expect(text('primeiros-passos')).toContain('nunca vira "Autônomo total"');
    expect(text('autonomia')).toContain('O "Estilo de uso" muda a autonomia?');
    expect(text('projetos')).toContain('Regras aprendidas');
    expect(text('confirmacoes')).not.toContain('você responde na janela da sessão, não neste cartão');
  });

  it('is found by the questions people ask', () => {
    for (const q of ['como aprendo uma regra com sempre neste projeto', 'claude pede permissão cartão', 'o que é o estilo de uso equilibrado']) {
      expect(searchWiki(q, 3).map((h) => h.id), q).toContain('permissoes');
    }
  });
});
