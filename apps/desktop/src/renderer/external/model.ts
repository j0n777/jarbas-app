/** Pure helpers of the "Sessões externas" dialog (Plan 3S-2): fixed PT-BR labels, filtering, the prompt/notes shaping. */
import { sanitize } from '@jarbas/client';
import { EXTERNAL_PROVIDER_LABEL, EXTERNAL_TITLE_MAX, type ExternalCode, ExternalCode as ExternalCodeSchema, type ExternalIndexStatus, type ExternalProvider, type ExternalSession, HANDOFF_NOTES_MAX, TASK_NOTE_MAX } from '@jarbas/protocol';
import { CLAUDE_PROMPT_MAX, PROMPT_MAX } from '../dialogs/validate';
import { errMsg } from '../rpc';
import type { ProjectView } from '../state/types';

export const EXTERNAL_CODE_LABEL: Record<ExternalCode, string> = {
  not_found: 'essa sessão não está mais na lista (o arquivo mudou ou sumiu); atualize a lista',
  cwd_missing: 'a pasta da sessão não existe mais (ou é uma pasta que o Jarbas não usa): só dá para transferir',
  provider_unavailable: 'esta origem não permite continuar nativamente aqui: só transferir (resumo)',
  summary_failed: 'não foi possível gerar o resumo (o Claude está instalado e logado?)',
  too_large: 'arquivo grande demais para ler',
  invalid_export: 'o arquivo não é uma exportação válida do claude.ai (conversations.json)',
  busy: 'já há um resumo em andamento, ou esta sessão já está aberta no Jarbas',
  daemon_unavailable: 'o Jarbas não está conectado',
};
/** The honest reach of each origin (spec §0), shown under the tabs ('': nothing to add). */
export const PROVIDER_REACH: Record<ExternalProvider, string> = {
  claude: '',
  codex: 'Se não der para continuar, leve um resumo.',
  opencode: 'Aqui só dá para levar um resumo.',
  'claude-chat': 'Importe o arquivo conversations.json exportado do claude.ai.',
};
export const NO_SESSIONS = 'Nenhuma sessão encontrada.';
export const NO_MATCH = 'Nada com essa busca.';
export const NO_CHAT_IMPORT = 'Importe seu arquivo para ver as conversas.';
/** Main refused "Abrir no navegador" (the conversation is not in the export it holds). */
export const LINK_REFUSED = 'não foi possível abrir o link — atualize a lista';
export const LOADING = 'Carregando…';
export type OpenPreset = 'claude' | 'codex' | 'hermes';
export const OPEN_PRESETS: readonly OpenPreset[] = ['claude', 'codex', 'hermes'];
export const OPEN_PRESET_LABEL: Record<OpenPreset, string> = { claude: 'Claude Code', codex: 'Codex', hermes: 'Hermes' };

/** Item 0 — the persistent index (consent): what the first run and the "Sessões externas" banner say. */
export const INDEX_INTRO =
  'Quer que eu passe a conhecer todas as suas sessões? Eu guardo só o título, a pasta e as datas (nunca o conteúdo das conversas) e tudo fica nesta máquina.';
export const INDEX_KNOWN = 'O Jarbas já conhece suas sessões; ele confere de novo a cada 5 minutos.';
export const INDEX_DECLINED = 'Tudo bem. Você pode ligar isso depois, em Menu → Trabalho → Sessões externas.';
export const INDEX_TURNED_OFF = 'Índice desligado: apaguei o que o Jarbas tinha guardado. As sessões continuam aparecendo no diálogo Sessões externas quando você abre.';
export const INDEX_ERROR_LABEL = 'não consegui falar com o Jarbas';
export const INDEX_BANNER = 'O Jarbas ainda não conhece todas as suas sessões.';
/** The scanned folders listed at most this many at a time in the picker. */
export const INDEX_FOLDERS_SHOWN = 50;
const INDEX_PROVIDER_NAME: Readonly<Record<'claude' | 'codex' | 'opencode', string>> = { claude: 'Claude Code', codex: 'Codex', opencode: 'opencode' };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "Encontrei 37 sessões do Claude Code, 5 do Codex em 9 pastas." (a provider with none is left out). */
export function indexSummary(s: ExternalIndexStatus): string {
  if (s.total === 0) return 'Não encontrei sessões ainda.';
  const parts: string[] = [];
  for (const p of ['claude', 'codex', 'opencode'] as const) {
    const n = s.byProvider[p];
    if (n > 0) parts.push(parts.length === 0 ? `${plural(n, 'sessão', 'sessões')} do ${INDEX_PROVIDER_NAME[p]}` : `${n} do ${INDEX_PROVIDER_NAME[p]}`);
  }
  const base = `Encontrei ${parts.join(', ')} em ${plural(s.folders.length, 'pasta', 'pastas')}.`;
  return s.persisted ? base : `${base} (pelo menos; conto as mais recentes de cada ferramenta)`;
}

/** "Pronto: conheço 42 sessões em 2 pastas." */
export const indexReady = (s: ExternalIndexStatus): string => `Pronto: conheço ${plural(s.total, 'sessão', 'sessões')} em ${plural(s.folders.length, 'pasta', 'pastas')}.`;

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Item 0: the badges of a row, and the name the user sees (the alias he gave, else the tool's own title), always sanitized. */
export const ALIAS_BADGE = 'apelido';
export const ACTIVE_BADGE = 'ativa agora';
export const RENAME_FAILED = 'não consegui renomear';
export const displayName = (s: Pick<ExternalSession, 'alias' | 'title'>): string => sanitize(s.alias ?? s.title, 120);

/** Alias, title or folder containing every word of the query (case- and accent-insensitive). */
export function filterSessions(list: readonly ExternalSession[], query: string): ExternalSession[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...list];
  return list.filter((s) => {
    const hay = fold(`${s.alias ?? ''} ${s.title} ${s.cwd ?? ''}`);
    return words.every((w) => hay.includes(w));
  });
}

/** adapter-pty CMD_UNSAFE plus NUL: the claude prompt is a command-line argument (validate.ts has the same rule). */
const CLAUDE_UNSAFE = /["%!\r\n\0]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * The summary as a session's initial prompt. Claude: one line (" · " between lines), without the characters its
 * command line refuses, never starting with - ! / # @, ≤ 8000. Other presets: the text as typed, ≤ PROMPT_MAX.
 */
export function flattenForPrompt(summary: string, preset: OpenPreset): string {
  if (preset !== 'claude') return summary.replace(CONTROL, '').trim().slice(0, PROMPT_MAX);
  const one = summary
    .split(/\r?\n/)
    .map((l) => l.replace(CLAUDE_UNSAFE, '').replace(CONTROL, '').trim())
    .filter((l) => l.length > 0)
    .join(' · ')
    .replace(/^[-!/#@\s]+/, '');
  return one.slice(0, CLAUDE_PROMPT_MAX).trimEnd();
}

/** Whole lines packed into notes of at most `max` characters (a longer line is hard-cut), at most `count` notes. */
export function splitNotes(text: string, max = TASK_NOTE_MAX, count = HANDOFF_NOTES_MAX): string[] {
  const notes: string[] = [];
  let current = '';
  const add = (note: string) => {
    if (note.trim().length > 0) notes.push(note);
  };
  const push = () => {
    add(current);
    current = '';
  };
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    let line = raw.trimEnd();
    while (line.length > max) {
      push();
      add(line.slice(0, max));
      line = line.slice(max);
    }
    if (line.trim().length === 0 && current.length === 0) continue;
    if (current.length === 0) current = line;
    else if (current.length + 1 + line.length <= max) current = `${current}\n${line}`;
    else {
      push();
      current = line;
    }
  }
  push();
  return notes.slice(0, count);
}

export function taskTitleFrom(entry: ExternalSession): string {
  const t = entry.title.trim();
  return (t.length > 0 ? t : `Sessão ${EXTERNAL_PROVIDER_LABEL[entry.provider]}`).slice(0, EXTERNAL_TITLE_MAX);
}

/** The last two segments of a folder (the row), or "sem pasta". */
export function cwdLabel(cwd: string | undefined): string {
  if (cwd === undefined) return 'sem pasta';
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts.slice(-2).join(cwd.includes('\\') ? '\\' : '/') || cwd;
}
export const whenLabel = (ts: number): string => (ts > 0 ? new Date(ts).toLocaleString('pt-BR') : '—');

/** A file size in PT-BR ("850 KB", "12,3 MB"). */
export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toLocaleString('pt-BR', { maximumFractionDigits: mb < 10 ? 1 : 0 })} MB`;
}

/**
 * How big a session is, honestly: a scanned file shows its size (the listing reads only the head and tail, so it never
 * knows the message count); a claude.ai conversation its exact message count (from the export); opencode nothing.
 */
export function sizeOrCount(s: ExternalSession): string | undefined {
  if (s.bytes !== undefined) return sizeLabel(s.bytes);
  if (s.provider === 'claude-chat') return `${s.messages} ${s.messages === 1 ? 'mensagem' : 'mensagens'}`;
  return undefined;
}

/** The row's second line: folder · last activity · size (or count) · flags. */
export function rowMeta(s: ExternalSession, openInJarbasLabel: string): string {
  const parts = [s.alias !== undefined ? `título na ferramenta: ${s.title}` : undefined, s.provider === 'claude-chat' ? undefined : cwdLabel(s.cwd), `última atividade ${whenLabel(s.updatedAt)}`, sizeOrCount(s), s.resumable ? undefined : 'só transferir', s.openInJarbas === true ? openInJarbasLabel : undefined];
  return parts.filter((p): p is string => p !== undefined).join(' · ');
}

/** The registered project whose root (canonical or real) is the session's cwd; Windows compares case-insensitively. */
export function matchProject(projects: readonly ProjectView[], cwd: string | undefined, windows = false): ProjectView | undefined {
  if (cwd === undefined) return undefined;
  const norm = (p: string) => (windows ? p.toLowerCase() : p);
  return projects.find((p) => norm(p.root) === norm(cwd) || norm(p.realRoot) === norm(cwd));
}

/** The refusal code of a rejected request (the daemon answers the code itself), else undefined. */
export function externalCode(e: unknown): ExternalCode | undefined {
  const m = errMsg(e, 64);
  const r = ExternalCodeSchema.safeParse(m);
  return r.success ? r.data : undefined;
}

export const reasonLabel = (entry: ExternalSession): string | undefined => (entry.reason !== undefined ? EXTERNAL_CODE_LABEL[entry.reason] : undefined);
