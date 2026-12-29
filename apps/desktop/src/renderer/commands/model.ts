/*
 * "O que pedir" (Menu → Sistema → O que pedir): example requests the Jarbas really answers, grouped by theme. Nothing here is
 * invented: every entry names the wiki page it comes from (`fonte`, a docs/wiki page id) and a `prova`, a text that must appear
 * in that page (the phrase itself when the page quotes it, otherwise the brain tool or the sentence that documents the
 * capability). A test (test/commands/model.test.ts) opens each page and checks the proof, so an entry cannot outlive its page.
 */

export interface CommandExample {
  /** Stable id (the tutorial's "Experimente agora" picks by it). */
  id: string;
  /** What goes into the message box (never sent by itself; no "Jarbas," in front: the box already talks to him). */
  texto: string;
  /** The wiki page (docs/wiki/<fonte>.md) that documents this request. */
  fonte: string;
  /** Text the source page must contain (compared without accents and case). */
  prova: string;
  /** A prerequisite or a limit worth saying before the user tries it. */
  nota?: string;
}

export interface CommandGroup {
  id: string;
  titulo: string;
  /** One short line: what this theme is for. */
  resumo: string;
  itens: readonly CommandExample[];
}

export const COMMAND_GROUPS: readonly CommandGroup[] = [
  {
    id: 'sessoes',
    titulo: 'Sessões',
    resumo: 'Olhar, abrir, retomar e acompanhar as suas sessões de agentes.',
    itens: [
      { id: 'sessoes-rodando', texto: 'O que tem rodando?', fonte: 'primeiros-passos', prova: 'o que tem rodando' },
      { id: 'sessoes-mudou', texto: 'O que mudou na sessão do site?', fonte: 'sessoes', prova: 'o que mudou na sessão do site' },
      { id: 'sessoes-commit', texto: 'Propõe uma mensagem de commit', fonte: 'sessoes', prova: 'propõe uma mensagem de commit', nota: 'Ele só deixa a proposta no painel Mudanças; o commit é um clique seu.' },
      { id: 'sessoes-retomar', texto: 'Continua a sessão Landing page', fonte: 'sessoes-externas', prova: 'continua a sessão Landing page', nota: 'Troque pelo nome de uma sessão que você já tem.' },
      { id: 'sessoes-nova', texto: 'Abre uma sessão do Gemini no projeto X', fonte: 'sessoes', prova: 'abre uma sessão do Gemini no projeto X', nota: 'Troque o X por um projeto registrado.' },
      { id: 'sessoes-renomear', texto: 'Chama essa sessão de E-book', fonte: 'sessoes', prova: 'chama essa sessão de E-book' },
    ],
  },
  {
    id: 'tarefas',
    titulo: 'Tarefas e memória',
    resumo: 'Organizar o que está em andamento e o que o Jarbas deve lembrar.',
    itens: [
      { id: 'tarefas-listar', texto: 'Lista as minhas tarefas', fonte: 'tarefas', prova: 'listar_tarefas' },
      { id: 'tarefas-criar', texto: 'Cria uma tarefa chamada Revisar o orçamento', fonte: 'tarefas', prova: 'criar_tarefa', nota: 'Troque o título pelo seu.' },
      { id: 'memoria-lembrar', texto: 'Lembra que eu prefiro respostas curtas', fonte: 'memorias', prova: 'pedir ao Jarbas para lembrar de algo', nota: 'Ele guarda e mostra “Guardei: …” com Desfazer.' },
    ],
  },
  {
    id: 'notas',
    titulo: 'Notas e skills',
    resumo: 'Buscar nas suas notas do Obsidian e usar as skills instaladas.',
    itens: [
      { id: 'skills-listar', texto: 'Quais skills eu tenho?', fonte: 'skills', prova: 'quais skills eu tenho' },
      { id: 'skills-pesquisa', texto: 'Pesquisa a fundo o preço do aço na China', fonte: 'skills', prova: 'pesquisa a fundo o preço do aço na China', nota: 'Roda uma sessão do Claude Code por alguns minutos.' },
      { id: 'notas-buscar', texto: 'Procure nas minhas notas o que eu escrevi sobre o orçamento', fonte: 'vault', prova: 'procure nas minhas notas o que eu escrevi sobre o orçamento', nota: 'Precisa da pasta do Obsidian ligada em Menu → Mente → Memória (aba Vault).' },
      { id: 'notas-salvar', texto: 'Salve isso como nota', fonte: 'vault', prova: 'salve isso como nota', nota: 'Precisa da pasta do Obsidian ligada em Menu → Mente → Memória (aba Vault).' },
    ],
  },
  {
    id: 'pc',
    titulo: 'Computador',
    resumo: 'Abrir programas e ler informações deste PC. Mudanças pedem cartão; apagar só vale pelo seu clique.',
    itens: [
      { id: 'pc-disco', texto: 'Qual é o espaço livre no disco C?', fonte: 'pc', prova: 'qual é o espaço livre no disco C' },
      { id: 'pc-ip', texto: 'Qual é o meu IP?', fonte: 'pc', prova: 'qual é o meu IP' },
      { id: 'pc-processos', texto: 'Que processos estão pesando?', fonte: 'pc', prova: 'que processos estão pesando' },
      { id: 'pc-chrome', texto: 'Abre o Chrome no YouTube', fonte: 'pc', prova: 'abre o Chrome no YouTube' },
    ],
  },
  {
    id: 'musica',
    titulo: 'Música e volume',
    resumo: 'Controlar a música e o som do Windows. Sem cartão de confirmação.',
    itens: [
      { id: 'musica-spotify', texto: 'Abre o Spotify e procura Legião Urbana', fonte: 'midia', prova: 'abre o Spotify e procura Legião Urbana', nota: 'Ele abre a busca; quem escolhe o resultado é você.' },
      { id: 'musica-pausa', texto: 'Pausa a música', fonte: 'midia', prova: 'pausa a música' },
      { id: 'musica-volume', texto: 'Aumenta o volume', fonte: 'midia', prova: 'aumenta o volume' },
    ],
  },
  {
    id: 'hermes',
    titulo: 'Hermes',
    resumo: 'Perguntar ao Hermes. Nada é enviado antes do seu OK no cartão.',
    itens: [{ id: 'hermes-perfis', texto: 'Quais são os meus perfis do Hermes?', fonte: 'hermes', prova: 'quais são os meus perfis do Hermes' }],
  },
];

/** Every example, in the order of the groups. */
export const COMMAND_EXAMPLES: readonly CommandExample[] = COMMAND_GROUPS.flatMap((g) => g.itens);

/** The four the tutorial's last step offers: read-only requests from four different themes. */
export const TRY_NOW_IDS: readonly string[] = ['sessoes-rodando', 'tarefas-listar', 'pc-disco', 'skills-listar'];

export const TRY_NOW: readonly CommandExample[] = TRY_NOW_IDS.flatMap((id) => COMMAND_EXAMPLES.find((e) => e.id === id) ?? []);

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** The groups with only the examples that match every word of `query` (theme title included); empty groups are dropped. All of them when the query is empty. */
export function filterCommands(query: string, groups: readonly CommandGroup[] = COMMAND_GROUPS): CommandGroup[] {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return groups.map((g) => ({ ...g }));
  return groups.flatMap((g) => {
    const itens = g.itens.filter((e) => {
      const hay = norm(`${g.titulo} ${e.texto} ${e.nota ?? ''}`);
      return words.every((w) => hay.includes(w));
    });
    return itens.length > 0 ? [{ ...g, itens }] : [];
  });
}
