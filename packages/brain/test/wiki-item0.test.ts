import { describe, expect, it } from 'vitest';
import { loadWiki, readWiki, searchWiki } from '../src/index';

describe('wiki — Item 0 (known sessions, names, first steps)', () => {
  const wiki = loadWiki();
  const text = (id: string) => wiki.pages.find((p) => p.id === id)!.secoes.map((s) => s.text).join('\n');

  it('has no problems and the new page exists with its dialog and Menu path', () => {
    expect(wiki.problems).toEqual([]);
    const p = wiki.pages.find((x) => x.id === 'primeiros-passos')!;
    expect(p.cobre).toContain('dialogo:first_run');
    expect(p.onde).toContain('Menu → Sistema → Ajuda e tutorial (Primeiros passos)');
  });

  it('says what is stored and what never is', () => {
    const t = `${text('primeiros-passos')}\n${text('privacidade')}\n${text('sessoes-externas')}`;
    for (const phrase of ['nunca o conteúdo', 'não guarda senha', 'a cada 5 minutos']) expect(t, phrase).toContain(phrase);
  });

  it('explains names, resuming by name, ambiguity and the refusals', () => {
    const t = `${text('sessoes')}\n${text('sessoes-externas')}`;
    for (const phrase of ['chama essa sessão de', 'mais de uma', 'outro terminal', 'já aberta no Jarbas', 'retomar_sessao', 'renomear_sessao']) expect(t, phrase).toContain(phrase);
    expect(text('confirmacoes')).toContain('Retomar uma sessão');
    expect(text('autonomia')).toContain('retomar');
  });

  it('is found by the questions people ask', () => {
    for (const [q, id] of [
      ['como retomo uma sessão do claude code pelo nome', 'sessoes-externas'],
      ['tutorial inicial primeira vez', 'primeiros-passos'],
      ['como renomear uma sessão', 'sessoes'],
    ] as const) {
      expect(searchWiki(q, 3).map((h) => h.id), q).toContain(id);
    }
    expect(readWiki('primeiros-passos').ok).toBe(true);
  });

  it('describes the tutorial honestly: accounts only read, the login in the Windows terminal, the index off switch', () => {
    const t = text('primeiros-passos');
    for (const phrase of ['claude auth login', 'codex login', 'opencode auth login', 'terminal do Windows', 'Desligar o índice', 'Melhorar o reconhecimento da minha voz', 'Estilo da voz']) expect(t, phrase).toContain(phrase);
    expect(text('limites')).toContain('só funciona no Windows');
  });

  it('no longer says external sessions are only for the screen (listing and resuming work by voice)', () => {
    expect(text('limites')).not.toContain('sessões externas (listar, continuar, transferir)');
    expect(text('sessoes-externas')).not.toContain('O Jarbas não opera esse diálogo');
  });
});
