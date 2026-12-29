import { sanitize } from '@jarbas/client';

const JARBAS_MCP = 'mcp__jarbas__';
/** `mcp__<server>__<tool>` of any other MCP server (a connection of the user, or something pretending to be Jarbas). */
const OTHER_MCP = /^mcp__([^_](?:[^_]|_(?!_))*)__(.*)$/;

/** What the Jarbas is doing, in the words the user would use, for each tool of its own (the `mcp__jarbas__` ones). */
const FRIENDLY: Readonly<Record<string, string>> = {
  list_projects: 'olhando os projetos…',
  list_sessions: 'olhando as sessões…',
  read_session: 'lendo o que uma sessão escreveu…',
  spawn_session: 'abrindo uma sessão…',
  send_to_session: 'enviando um texto a uma sessão…',
  stop_session: 'parando uma sessão…',
  retomar_sessao: 'retomando uma sessão…',
  renomear_sessao: 'renomeando uma sessão…',
  notify_user: 'avisando você…',
  buscar_conversas: 'procurando nas conversas…',
  listar_memorias: 'olhando as memórias…',
  propor_memoria: 'guardando uma memória…',
  criar_tarefa: 'criando uma tarefa…',
  atualizar_tarefa: 'atualizando uma tarefa…',
  ligar_sessao: 'ligando uma sessão a uma tarefa…',
  listar_tarefas: 'olhando as tarefas…',
  ver_tarefa: 'abrindo uma tarefa…',
  focar_tarefa: 'focando numa tarefa…',
  listar_skills: 'olhando as skills…',
  ver_skill: 'lendo uma skill…',
  rodar_skill: 'rodando uma skill…',
  ver_mudancas: 'olhando as mudanças de uma sessão…',
  propor_commit: 'escrevendo a mensagem de um commit para você revisar…',
  jarbas_wiki: 'consultando a ajuda do Jarbas…',
  buscar_nota: 'procurando nas notas…',
  ler_nota: 'lendo uma nota…',
  salvar_nota: 'salvando uma nota…',
  hermes_perfis: 'olhando os perfis do Hermes…',
  hermes_sessoes: 'olhando as sessões do Hermes…',
  hermes_perguntar: 'perguntando ao Hermes…',
  grok_enviar: 'mandando ao Grok Bot…',
  grok_respostas: 'olhando as respostas do Grok Bot…',
  muse_perguntar: 'perguntando ao Muse…',
  abrir_programa: 'abrindo um programa…',
  abrir_link: 'abrindo um link…',
  executar_comando: 'rodando um comando…',
  midia: 'mexendo na música e no volume…',
  propor_conexao: 'conectando um serviço…',
  abrir_tela: 'abrindo uma tela do Jarbas…',
  navegador_abrir: 'abrindo uma página…',
  navegador_ver: 'olhando a página…',
  navegador_clicar: 'clicando na página…',
  navegador_digitar: 'digitando na página…',
  navegador_tecla: 'apertando uma tecla na página…',
  navegador_rolar: 'rolando a página…',
  navegador_voltar: 'voltando na página…',
  pc_ver: 'olhando a tela…',
  pc_tela: 'tirando um print da tela…',
  pc_clicar: 'clicando na tela…',
  pc_digitar: 'digitando…',
  pc_preencher: 'preenchendo um campo…',
  pc_ocioso: 'vendo se você está usando o PC…',
  pc_tecla: 'apertando uma tecla…',
  pc_rolar: 'rolando a tela…',
  pc_janelas: 'olhando as janelas abertas…',
  pc_focar: 'trazendo uma janela para a frente…',
  camera_olhar: 'olhando pela câmera…',
};

const serverName = (s: string) => sanitize(s, 64).replace(/[_-]+/g, ' ').trim();

/**
 * The chat's "↳ …" line for a tool the brain used: a friendly PT-BR phrase for the Jarbas' own tools; for anything else
 * "usando <servidor>…" (the other MCP server's name, sanitized) or a generic phrase. Only the exact `mcp__jarbas__` prefix
 * counts as the Jarbas' own: `mcp__evil__jarbas__x` is "usando evil…". The raw id is never shown.
 */
export function toolLabel(name: string): string {
  const clean = sanitize(name, 128);
  if (clean.startsWith(JARBAS_MCP)) return FRIENDLY[clean.slice(JARBAS_MCP.length)] ?? 'usando o Jarbas…';
  const other = OTHER_MCP.exec(clean);
  if (other) return `usando ${serverName(other[1]!) || 'uma conexão'}…`;
  return FRIENDLY[clean] ?? 'usando uma ferramenta…';
}
