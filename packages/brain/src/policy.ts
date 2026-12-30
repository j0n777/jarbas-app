import os from 'node:os';
import path from 'node:path';
import {
  changesDirectory,
  checkCommand,
  classifyPowerShell,
  DEFAULT_RULES,
  dependsOnCwd,
  describeRisk,
  inspectCommand,
  inspectCommandPaths,
  mostRestrictive,
  normalizeRoot,
  type ProjectRules,
  type ProposalInput,
  safeCut,
  sessionAutonomyLevel,
  stripControl,
  type Verdict,
} from '@jarbas/core';
import {
  type AutonomyLevel,
  autonomyRule,
  BRIDGE_TEXT_MAX,
  type ConfirmRisk,
  HERMES_SESSION_ID_RE,
  OBJECTIVE_MAX,
  type Project,
  type ScreenId,
  type SessionInfo,
  TERMINAL_STATUSES,
  type TaskCardField,
  type TaskStatus,
  type VaultArea,
  type VaultWriteFolder,
} from '@jarbas/protocol';
import { checkLink, ELEVATION, REFUSE_ELEVATION } from './pc';
import type { KnownProvider, RenameTarget } from './tools';

/**
 * What the policy may observe. Every method is read-only and never touches the filesystem; the policy itself only reads
 * it through the fixed path locks on shell lines (`inspectCommandPaths`: realpath of the words, never their contents).
 */
export interface BrainContext {
  sessions(): SessionInfo[];
  /** Registered projects (canonical `root` and the user's `displayRoot`). */
  projects(): Project[];
  /** An approval prompt may be on screen (tracked asks or status waiting_user). */
  hasOpenAsks(sessionId: string): boolean;
  /** Whether the brain spawned this session (deterministic, survives daemon restarts). */
  createdByBrain(sessionId: string): boolean;
  /**
   * Claude sessions: no turn in flight (a `Stop` hook was seen after the last input). False when no hook event
   * arrived since the session was spawned or resumed, or when it is not attached.
   */
  isIdle(sessionId: string): boolean;
  /** The task exists and is not archived (3M-2). Absent: not checked here (the daemon still refuses). */
  taskOpen?(id: number): boolean;
  /**
   * The autonomy level (spec 3M §5.1) of a registered project's canonical root, or the global default for null. Chosen
   * only by the user in the interface; absent: "perguntar". A throw makes the action fail (never a looser level).
   */
  autonomy?(projectRoot: string | null): AutonomyLevel;
  /**
   * The level for an existing session's root (core `sessionAutonomyLevel`, the rule the Claude gate uses): exact project
   * root → its level; inside a project → the more restrictive of the project's own level and the global default.
   * Absent: derived from `autonomy`, a root inside a project capped at "perguntar". A throw makes the action fail.
   */
  sessionAutonomy?(sessionRoot: string): AutonomyLevel;
  /** The project's command allowlist (canonical root), for "automático". Absent: none. */
  rules?(projectRoot: string): ProjectRules;
  /**
   * The Jarbas paths that always ask (the data dir…), for the fixed path locks on shell lines in "automático" and
   * "autônomo total" — the same `protectedPaths` the Claude gate gets. Absent: no shell line is freed by the level.
   */
  protectedPaths?(): readonly string[];
  /**
   * Item 0: what the daemon knows right now (a fresh look at the file) about an indexed session of another tool; absent
   * or undefined for an id the index does not hold. Read-only.
   */
  externalFacts?(provider: KnownProvider, externalId: string): ExternalFacts | undefined;
  now(): number;
}

/** An indexed session of another tool as the policy judges it (the daemon resolves every handle; no path comes from the model). */
export interface ExternalFacts {
  provider: KnownProvider;
  name: string;
  cwd?: string;
  /** Touched in the last two minutes: it may be open in another terminal. */
  recentlyActive: boolean;
  resumable: boolean;
  reason?: string;
  /** A non-terminal Jarbas session already holds it. */
  openSessionId?: string;
}

/** Stable refusal codes, so the host can audit refusals without parsing the PT-BR reason. */
export type RefuseCode =
  | 'invalid_path'
  | 'unregistered_project'
  | 'preset_not_allowed'
  | 'empty_title'
  | 'too_many_sessions'
  | 'unknown_session'
  | 'session_finished'
  | 'brain_session'
  | 'open_ask'
  | 'session_busy'
  | 'claude_special_input'
  | 'unsafe_initial_prompt'
  | 'empty_text'
  | 'multiline_text'
  | 'text_too_long'
  | 'rate_limit'
  | 'refusal_budget'
  | 'unknown_action'
  | 'unknown_task'
  | 'autonomy_plan'
  | 'already_open'
  | 'active_elsewhere'
  | 'resume_unavailable'
  | 'invalid_link'
  | 'elevation'
  | 'invalid_connection';

/** An action the autonomy level let run without the user's confirmation; the host audits it with `rule`. */
export interface AutonomyGrant {
  level: AutonomyLevel;
  /** `autonomy:<nivel>` */
  rule: string;
  /** The classifier's verdict on the typed text; 'n/a' when nothing is typed (stopping a session). */
  verdict: 'safe' | 'n/a';
}

export type PolicyDecision =
  | { kind: 'allow'; grant?: AutonomyGrant }
  | { kind: 'refuse'; code: RefuseCode; reason: string }
  /**
   * `risk`: the text is destructive or unreadable (shown as "⚠ destrutivo"; only a click on the card confirms it).
   * `body`: a text too long (or with line breaks) for the summary, shown whole on the card; it comes with `reviewOnly`
   * (only the click answers: never voice, never typed text).
   */
  | { kind: 'confirm'; summary: string; risk?: ConfirmRisk; body?: string; reviewOnly?: true };

/** What the brain's `midia` tool can do: the system's media keys (named here, coded in the daemon) and a Spotify search. */
export const MEDIA_KEY_ACTIONS = ['tocar_pausar', 'proxima', 'anterior', 'volume_mais', 'volume_menos', 'mudo'] as const;
export type MediaKeyAction = (typeof MEDIA_KEY_ACTIONS)[number];
export const MEDIA_ACTIONS = [...MEDIA_KEY_ACTIONS, 'spotify_buscar'] as const;
export type MediaAction = (typeof MEDIA_ACTIONS)[number];

export type BrainAction =
  | { type: 'list_projects' }
  | { type: 'list_sessions' }
  | { type: 'read_session'; sessionId: string; maxChars?: number }
  | { type: 'spawn_session'; projectRoot: string; preset: string; title: string; initialPrompt?: string; tarefa?: number; isolar?: boolean; objetivo?: string }
  | { type: 'send_to_session'; sessionId: string; text: string; objetivo?: string }
  | { type: 'stop_session'; sessionId: string }
  // Item 0: continues a session the user already has in another tool; provider and id come from the daemon's resolution
  | { type: 'retomar_sessao'; provider: KnownProvider; externalId: string; pedido?: string; objetivo?: string }
  // Item 0: a name is metadata (a Jarbas session's title, or the user's alias for another tool's session); nothing is typed or run
  | { type: 'renomear_sessao'; target: RenameTarget; novoNome: string }
  | { type: 'notify_user'; text: string }
  | { type: 'buscar_conversas'; consulta?: string; limite?: number; desde?: string; ate?: string; tarefa?: number }
  | { type: 'listar_memorias'; consulta?: string }
  // The manual (docs/wiki): read-only app content, local, allowed at every level.
  | { type: 'jarbas_wiki'; acao: 'buscar'; consulta: string }
  | { type: 'jarbas_wiki'; acao: 'ler'; id: string; secao?: string }
  // Hermes bridge: listing is read-only; asking sends text to an agent with its own tools, so it ALWAYS confirms (no level frees it).
  | { type: 'hermes_perfis' }
  | { type: 'hermes_sessoes'; perfil: string; limite?: number }
  // `sessaoAnterior` is the bridge's remembered session, filled in by the executor from the daemon, never by the model
  | { type: 'hermes_perguntar'; perfil: string; texto: string; sessao?: string; sessaoAnterior?: string; objetivo?: string }
  // Grok Bot and Muse: the text LEAVES this computer for a company's service, so sending ALWAYS shows the card (no level frees it).
  // `destino` (the webhook's host) and `threadAnterior` are filled in by the executor from the daemon, never by the model.
  | { type: 'grok_enviar'; texto: string; destino?: string; objetivo?: string }
  | { type: 'grok_respostas'; id?: string }
  | { type: 'muse_perguntar'; texto: string; conversa?: 'nova' | 'anterior'; threadAnterior?: string; objetivo?: string }
  // Media keys and a Spotify search: local, no account, reversible — no card, allowed at every level.
  | { type: 'midia'; acao: MediaAction; texto?: string; vezes?: number }
  // PC actions: a program from the Start Menu, a link of an allowed scheme, one PowerShell command (always judged by the classifier).
  | { type: 'abrir_programa'; nome: string }
  | { type: 'abrir_link'; url: string }
  | { type: 'executar_comando'; comando: string; pasta?: string; objetivo?: string }
  // A connection (MCP server) the brain proposes: the fields are what the DAEMON normalized (the program as a full path, the address as parsed),
  // never what the model typed; `tainted` is set by the executor (the turn or the conversation read untrusted content), never by the model.
  | { type: 'propor_conexao'; nome: string; transport: 'stdio' | 'http'; url?: string; comando?: string; args: string[]; tainted?: boolean }
  // One of Jarbas's own screens (a fixed list): it only shows UI, nothing is asked.
  | { type: 'abrir_tela'; tela: ScreenId; conexao?: string }
  // Memory proposals are validated by the daemon (MemoryRepo) and only ever applied by the user's approval.
  | { type: 'propor_memoria'; operacoes: ProposalInput[]; motivo: string }
  // Tasks (3M-2) are organization: metadata only, no confirmation. Archiving and deleting belong to the user.
  | { type: 'criar_tarefa'; titulo: string; projeto?: string; objetivo?: string }
  | {
      type: 'atualizar_tarefa';
      id: number;
      status?: TaskStatus;
      resumo?: string;
      cartao?: Partial<Record<TaskCardField, string>>;
      nota?: string;
    }
  | { type: 'ligar_sessao'; tarefa: number; sessao: string }
  | { type: 'listar_tarefas'; status?: TaskStatus; projeto?: string; consulta?: string }
  | { type: 'ver_tarefa'; id: number }
  | { type: 'focar_tarefa'; id: number | null }
  // The user's Obsidian vault: reads are confined and wrapped as untrusted by the tool; a save only ever CREATES a note under Jarbas/.
  | { type: 'buscar_nota'; consulta: string; area?: VaultArea; limite?: number }
  | { type: 'ler_nota'; caminho: string; secao?: string; max_chars?: number }
  | { type: 'salvar_nota'; pasta: VaultWriteFolder; titulo: string; conteudo: string; tags?: string[] }
  // Front 4 (skills): `versao` (the installed package's sha12) is filled in by the executor from the daemon, never by the model
  | { type: 'listar_skills'; consulta?: string }
  | { type: 'ver_skill'; nome: string }
  // Jarvis (Mudanças): reading a session's changes (hidden files never included) and PROPOSING a commit message; neither commits, pushes or opens a PR
  | { type: 'ver_mudancas'; sessao: string; arquivo?: string }
  | { type: 'propor_commit'; sessao: string; mensagem: string }
  | { type: 'rodar_skill'; nome: string; versao: string; projeto: string; pedido?: string; objetivo?: string; tarefa?: number };

export interface BrainLimits {
  maxBrainSessions?: number;
  maxActionsPerMinute?: number;
  /** Refusals tolerated per minute; past it every action is refused until a minute after the last one counted. */
  maxRefusalsPerMinute?: number;
}

/** Presets the brain may spawn. */
export const BRAIN_PRESETS: readonly string[] = Object.freeze(['claude', 'shell', 'codex', 'hermes', 'gemini', 'antigravity']);

/** The tools whose sessions Jarbas can continue, as the user knows them. */
export const PROVIDER_LABEL = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' } as const;

export const DEFAULT_MAX_BRAIN_SESSIONS = 5;
export const DEFAULT_MAX_ACTIONS_PER_MINUTE = 30;
export const DEFAULT_MAX_REFUSALS_PER_MINUTE = 60;
/** Text the user must confirm is single-line and at most this long, so it is always shown in full. */
export const CONFIRM_TEXT_MAX = 480;
/** A Hermes session id (never starts with "-": it becomes a CLI argument). */
export const HERMES_SESSION_ID = HERMES_SESSION_ID_RE;
const WINDOW_MS = 60_000;
const NAME_MAX = 80;
/**
 * Mirrors the claude preset (adapter-pty `CMD_UNSAFE` and `MAX_PROMPT_ARG`): its initial prompt becomes a
 * command-line argument that must survive cmd.exe quoting, so the preset would reject it at spawn anyway.
 */
const CLAUDE_PROMPT_UNSAFE = /["%!\r\n\0]/;
const CLAUDE_PROMPT_MAX = 8000;
/** Claude Code's TUI reads these as bash mode (!), commands (/), memory (#) or file inclusion (@) when leading. */
const CLAUDE_SPECIAL_LEAD = /^\s*[!/#@]/;
const PRESET_MAX = 64;
/**
 * Agents that take natural language and guard their own tools: in "autônomo total" their text is judged by the
 * classifier only (spec 3M §5.1). Every other non-Claude preset (shell, or any unknown one) is judged like a shell.
 */
const NL_AGENTS: ReadonlySet<string> = new Set(['codex', 'hermes', 'gemini', 'antigravity']);
/** TUIs that read a leading ! / # @ as bash mode, commands, memory or file inclusion: typed text starting so always gets a card. */
const SPECIAL_LEAD_AGENTS: ReadonlySet<string> = new Set(['gemini', 'antigravity', 'opencode']);

/** The longest address, or program with its arguments, a connection card shows: the card must show it to the end. */
export const CONNECT_TEXT_MAX = 500;
/** What the card says when the turn read untrusted content: written here, never by the brain. */
export const CONNECT_TAINTED_NOTE =
  '⚠ Nesta conversa o Jarbas leu conteúdo não confiável (sessão, histórico, tarefa, página ou resposta de um serviço): confirme só se foi você quem pediu esta conexão.';

/** One argument as the card shows it: whole, with quotes when it has spaces or quotes. */
const showArg = (a: string): string => (a === '' || /[\s"]/.test(a) ? JSON.stringify(a) : a);
/** The program and its arguments on one line, as they will run (no shell: each argument is its own). */
export function connectionCommandLine(comando: string, args: readonly string[]): string {
  return [showArg(comando), ...args.map(showArg)].join(' ');
}
/** The card text of a connection proposal: the name and the WHOLE address or command line. */
export function connectionSummary(a: Extract<BrainAction, { type: 'propor_conexao' }>): string {
  const lines =
    a.transport === 'http'
      ? [
          `Conectar o serviço "${a.nome}" (MCP por endereço)`,
          `Endereço completo: ${a.url ?? ''}`,
          'O Jarbas vai cadastrar, ativar e testar essa conexão (lista as ferramentas dela). Nenhuma ferramenta roda sem o seu OK.',
        ]
      : [
          `Conectar o serviço "${a.nome}" (MCP local)`,
          `Vai rodar este programa neste PC: ${connectionCommandLine(a.comando ?? '', a.args)}`,
          'O Jarbas vai cadastrar, ativar e testar essa conexão (o programa roda com as suas permissões). Nenhuma ferramenta roda sem o seu OK.',
        ];
  if (a.tainted === true) lines.push(CONNECT_TAINTED_NOTE);
  return lines.join('\n');
}

export const REFUSE = {
  invalidConnection: 'endereço ou programa da conexão vazio, em mais de uma linha ou com caracteres ocultos — o cartão precisa mostrar tudo',
  invalidPath: 'caminho inválido — use o caminho absoluto exato de um projeto registrado (sem UNC/dispositivo)',
  unregisteredProject: 'projeto não registrado — peça ao usuário para registrar o projeto no Jarbas',
  preset: (allowed: readonly string[]) => `preset não permitido para o Jarbas (permitidos: ${allowed.join(', ')})`,
  emptyTitle: 'título vazio após remover caracteres de controle',
  tooManySessions: (max: number) => `limite de ${max} sessões ativas criadas pelo Jarbas atingido — pare uma antes de criar outra`,
  unknownSession: 'sessão não encontrada',
  finished: 'a sessão já terminou',
  brainSession: 'o Jarbas não pode agir sobre a própria sessão',
  openAsk: 'pergunta de permissão aberta — o usuário precisa responder no attach',
  sessionBusy:
    'a sessão claude está ocupada (turno em andamento, ou nenhum turno concluído desde o início) — leia a sessão e tente quando ela terminar',
  claudeSpecial: 'texto para o claude não pode começar com !, /, # ou @ (modo bash, comandos internos, memória ou inclusão de arquivo)',
  unsafeInitialPrompt:
    `prompt inicial do claude recusado: sem aspas, %, ! ou quebra de linha, sem começar com "-" e até ${CLAUDE_PROMPT_MAX} caracteres` +
    ' — crie a sessão sem prompt e envie o texto depois',
  emptyText: 'texto vazio após remover caracteres de controle',
  multiline: 'texto com quebra de linha não é permitido aqui — envie uma linha por vez',
  noPreviousSession: 'não há sessão anterior lembrada para este perfil do Hermes — use sessao "nova" ou um id de hermes_sessoes',
  noPreviousMuse: 'não há conversa anterior lembrada com o Muse — use conversa "nova"',
  tooLong: (max: number) => `texto longo demais para confirmação (máx. ${max} caracteres)`,
  rateLimit: (max: number) => `limite de ações atingido (${max} por minuto) — aguarde antes de continuar`,
  refusalBudget: 'recusas demais em pouco tempo — todas as ações estão bloqueadas por um minuto',
  unknownTask: 'tarefa não encontrada ou arquivada — consulte listar_tarefas',
  alreadyOpen: (id: string) => `essa sessão já está aberta no Jarbas (id ${id}) — use send_to_session`,
  activeElsewhere: 'essa sessão parece estar aberta em outro terminal (mexida há menos de 2 minutos) — o usuário precisa fechá-la lá antes',
  resumeUnavailable: (reason: string | undefined) => `essa sessão não pode ser retomada${reason ? ` (${excerpt(reason, 40)})` : ''}`,
  planMode:
    'modo planejar: neste projeto o usuário escolheu só planejar — criar, enviar e parar sessões está desligado; descreva o plano ou peça para ele mudar o nível na interface',
} as const;

const isActive = (s: SessionInfo) => !TERMINAL_STATUSES.includes(s.status);
const allow = (): PolicyDecision => ({ kind: 'allow' });
const refuse = (code: RefuseCode, reason: string): PolicyDecision => ({ kind: 'refuse', code, reason });
const hasLineBreak = (text: string) => /[\r\n]/.test(text);
/** Judged on what the session manager will type (control/format characters removed). */
const isClaudeSpecial = (text: string) => CLAUDE_SPECIAL_LEAD.test(stripControl(text));
const grant = (level: AutonomyLevel, verdict: AutonomyGrant['verdict']): PolicyDecision => ({
  kind: 'allow',
  grant: { level, rule: autonomyRule(level), verdict },
});
/** Fixed codes/strings from the classifier's tables (never the typed text), at most 8 (ConfirmRisk). */
const toRisk = (v: Exclude<Verdict, { kind: 'safe' }>, line: string): ConfirmRisk => {
  // what the command does / what can happen: the classifier's own sentences (describeRisk), never the brain's words
  const text = describeRisk(line);
  const sentences = text ? { does: text.does, may: text.may } : {};
  return v.kind === 'destructive'
    ? { kind: 'destructive', reasons: v.reasons.slice(0, 8), ...sentences }
    : { kind: 'unparseable', reasons: [v.reason], ...sentences };
};

/** A bridge message: non-empty, at most BRIDGE_TEXT_MAX after stripControl (which normalises CRLF); line breaks allowed. */
function bridgeText(text: string): PolicyDecision | undefined {
  const clean = stripControl(text);
  if (clean.trim() === '') return refuse('empty_text', REFUSE.emptyText);
  if (clean.length > BRIDGE_TEXT_MAX) return refuse('text_too_long', REFUSE.tooLong(BRIDGE_TEXT_MAX));
  return undefined;
}

/** The text judged line by line: the first destructive line wins over an unreadable one; undefined when every line is safe. */
function worstRisk(clean: string): ConfirmRisk | undefined {
  let unreadable: ConfirmRisk | undefined;
  for (const raw of clean.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const { verdict } = inspectCommand(line);
    if (verdict.kind === 'safe') continue;
    if (verdict.kind === 'destructive') return toRisk(verdict, line);
    unreadable ??= toRisk(verdict, line);
  }
  return unreadable;
}

/**
 * The `objetivo` the brain declared for an action, as the card shows it ("Segundo o Jarbas: …"): control characters
 * removed, one line, at most OBJECTIVE_MAX characters (an ellipsis when cut); undefined when nothing is left. Untrusted
 * text: it is displayed as plain text and never touches the risk sentences.
 */
export function cleanObjective(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const flat = excerpt(text, OBJECTIVE_MAX);
  return flat === '' ? undefined : flat;
}
type Refusal = Extract<PolicyDecision, { kind: 'refuse' }>;

/** The root a brain-spawned session runs in: the real root the user registered, else the canonical key (tools.ts). */
export function spawnRoot(project: Project): string {
  return normalizeRoot(project.realRoot) === project.root ? project.realRoot : project.root;
}

/** One line, control/format characters removed, at most `max` characters (with an ellipsis when cut). */
export function excerpt(text: string, max: number): string {
  const flat = stripControl(text).replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${safeCut(flat, max - 1)}…`;
}

/** Exactly what the session manager will type (stripControl), with tabs made visible. Never truncated. */
export function visibleText(text: string): string {
  return stripControl(text).replace(/\t/g, '⇥');
}

/** Cleaned session title: control/format characters removed and trimmed. */
export function cleanTitle(title: string): string {
  return stripControl(title).replace(/\s+/g, ' ').trim();
}

/**
 * Accepts only plain absolute local paths, judged lexically: no NUL, no `\\`/`//` prefix (UNC, `\\?\`, `\\.\`),
 * and on Windows a drive letter. Strings from the model never reach the filesystem.
 */
export function isPlainAbsolutePath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  if (p.includes('\0') || /^[\\/]{2}/.test(p)) return false;
  return platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) : p.startsWith('/');
}

/**
 * Deterministic security boundary between the (untrusted) brain and the session manager. Pure apart from the
 * windows it keeps (actions for the rate limit, refusals for the refusal budget).
 */
export class BrainPolicy {
  private readonly maxBrainSessions: number;
  private readonly maxActionsPerMinute: number;
  private readonly maxRefusalsPerMinute: number;
  /** Times of allowed/confirmed actions, oldest first. */
  private readonly recent: number[] = [];
  /** Times of refusals, oldest first. */
  private readonly refusals: number[] = [];
  private lockedUntil = -Infinity;
  /**
   * Task 17 ruling F8: sessions the brain sent a line that may change the shell's directory (`cd`, `Set-Location`, `z`…,
   * or an unreadable line), confirmed or not: their working directory is unknown from then on, for the session's life.
   */
  private readonly cwdUnknown = new Set<string>();

  constructor(
    readonly ctx: BrainContext,
    limits: BrainLimits = {},
  ) {
    this.maxBrainSessions = limits.maxBrainSessions ?? DEFAULT_MAX_BRAIN_SESSIONS;
    this.maxActionsPerMinute = limits.maxActionsPerMinute ?? DEFAULT_MAX_ACTIONS_PER_MINUTE;
    this.maxRefusalsPerMinute = limits.maxRefusalsPerMinute ?? DEFAULT_MAX_REFUSALS_PER_MINUTE;
  }

  /** Decides `action`; allowed/confirmed actions count against the rate limit, refusals against the refusal budget. */
  check(action: BrainAction): PolicyDecision {
    const now = this.ctx.now();
    if (this.lockedOut()) return refuse('refusal_budget', REFUSE.refusalBudget);
    const decision = this.evaluate(action);
    if (decision.kind === 'refuse') {
      this.recordRefusal();
      return decision;
    }
    prune(this.recent, now);
    if (this.recent.length >= this.maxActionsPerMinute) {
      this.recordRefusal();
      return refuse('rate_limit', REFUSE.rateLimit(this.maxActionsPerMinute));
    }
    this.recent.push(Math.max(now, this.recent.at(-1) ?? now));
    return decision;
  }

  /** Counts a refusal made outside the policy (invalid arguments, unknown tool) toward the refusal budget. */
  recordRefusal(): void {
    const now = this.ctx.now();
    prune(this.refusals, now);
    this.refusals.push(Math.max(now, this.refusals.at(-1) ?? now));
    if (this.refusals.length >= this.maxRefusalsPerMinute) {
      this.lockedUntil = now + WINDOW_MS;
      this.refusals.length = 0;
    }
  }

  /** True while the refusal budget is exhausted: every action is refused. */
  lockedOut(): boolean {
    return this.ctx.now() < this.lockedUntil;
  }

  /**
   * The rules alone, without touching the windows (used to re-check an action after a confirmation). `at`: judge as if
   * the level were this one (the executor's fail-closed fallback to "perguntar" when a grant cannot be audited).
   */
  evaluate(action: BrainAction, at?: AutonomyLevel): PolicyDecision {
    switch (action.type) {
      case 'list_projects':
      case 'list_sessions':
      case 'buscar_conversas':
      case 'listar_memorias':
      case 'jarbas_wiki':
      case 'hermes_perfis':
      case 'grok_respostas':
      case 'hermes_sessoes':
      case 'midia':
      case 'abrir_programa':
      case 'abrir_tela':
      case 'propor_memoria':
      case 'buscar_nota':
      case 'ler_nota':
      case 'salvar_nota':
      // Front 4: reading the skill base is read-only; the tool wraps the text as untrusted data and marks the turn
      case 'listar_skills':
      case 'ver_skill':
        return allow();
      case 'abrir_link':
        return this.openLink(action, at);
      case 'executar_comando':
        return this.pcCommand(action, at);
      case 'propor_conexao':
        return this.connectCard(action);
      case 'hermes_perguntar':
        return this.hermesAsk(action);
      case 'grok_enviar':
        return this.remoteSend(action.texto, `Mandar para o Grok Bot${action.destino !== undefined ? ` (${excerpt(action.destino, NAME_MAX)})` : ''}, fora deste computador`);
      case 'muse_perguntar': {
        if (action.conversa === 'anterior' && action.threadAnterior === undefined) return refuse('unknown_session', REFUSE.noPreviousMuse);
        const where = action.conversa === 'anterior' ? `a conversa anterior (${excerpt(action.threadAnterior!, NAME_MAX)})` : action.conversa === 'nova' ? 'conversa nova' : 'a conversa atual de lá';
        return this.remoteSend(action.texto, `Mandar para o Muse (experimental, fora deste computador), ${where}`);
      }
      case 'atualizar_tarefa':
      case 'ver_tarefa':
      case 'focar_tarefa':
        // ids and texts are validated by the daemon (TaskRepo); its refusal reasons never quote task text
        return allow();
      case 'criar_tarefa':
        return this.taskProject(action.projeto) ?? (cleanTitle(action.titulo) === '' ? refuse('empty_title', REFUSE.emptyTitle) : allow());
      case 'listar_tarefas':
        return this.taskProject(action.projeto) ?? allow();
      case 'ligar_sessao': {
        const s = this.find(action.sessao);
        if (!s) return refuse('unknown_session', REFUSE.unknownSession);
        if (s.role === 'brain') return refuse('brain_session', REFUSE.brainSession);
        return this.taskOpen(action.tarefa) ? allow() : refuse('unknown_task', REFUSE.unknownTask);
      }
      case 'notify_user':
        return stripControl(action.text).trim() === '' ? refuse('empty_text', REFUSE.emptyText) : allow();
      case 'read_session': {
        const s = this.find(action.sessionId);
        if (!s) return refuse('unknown_session', REFUSE.unknownSession);
        return s.role === 'brain' ? refuse('brain_session', REFUSE.brainSession) : allow();
      }
      case 'ver_mudancas':
      case 'propor_commit': {
        // a read and a prefill the user reviews: no card, no level; the session must be a worker's
        const s = this.find(action.sessao);
        if (!s) return refuse('unknown_session', REFUSE.unknownSession);
        return s.role === 'brain' ? refuse('brain_session', REFUSE.brainSession) : allow();
      }
      case 'spawn_session':
        return this.spawn(action, at);
      case 'send_to_session':
        return this.send(action, at);
      case 'stop_session':
        return this.stop(action, at);
      case 'retomar_sessao':
        return this.resume(action, at);
      case 'rodar_skill':
        return this.runSkill(action, at);
      case 'renomear_sessao':
        return cleanTitle(action.novoNome) === '' ? refuse('empty_title', REFUSE.emptyTitle) : allow();
      default:
        return refuse('unknown_action', 'ação desconhecida');
    }
  }

  /**
   * The registered project `root` names, compared lexically (normalizeRoot) with each project's canonical root and
   * display root. Undefined for anything that is not a plain absolute local path. Never touches the filesystem.
   */
  matchProject(root: string): Project | undefined {
    if (!isPlainAbsolutePath(root)) return undefined;
    const key = normalizeRoot(root);
    return this.ctx.projects().find((p) => normalizeRoot(p.root) === key || normalizeRoot(p.displayRoot) === key);
  }

  private spawn(action: Extract<BrainAction, { type: 'spawn_session' }>, at?: AutonomyLevel): PolicyDecision {
    const project = this.registered(action.projectRoot);
    if ('kind' in project) return project;
    // the session will run at the project's real root: the same session-root rule (a stricter enclosing project caps it)
    const level = this.sessionLevelOrPlan(spawnRoot(project), at);
    if (typeof level !== 'string') return level;
    if (!BRAIN_PRESETS.includes(action.preset)) return refuse('preset_not_allowed', REFUSE.preset(BRAIN_PRESETS));
    if (cleanTitle(action.title) === '') return refuse('empty_title', REFUSE.emptyTitle);
    const active = this.ctx.sessions().filter((s) => s.role === 'worker' && isActive(s) && this.ctx.createdByBrain(s.id)).length;
    if (active >= this.maxBrainSessions) return refuse('too_many_sessions', REFUSE.tooManySessions(this.maxBrainSessions));
    if (action.tarefa !== undefined && !this.taskOpen(action.tarefa)) return refuse('unknown_task', REFUSE.unknownTask);
    if (action.initialPrompt === undefined) return allow();
    if (action.preset === 'claude') return this.claudeInitialPrompt(action.initialPrompt);
    // Typed into an agent whose own prompts Jarbas cannot see: the level decides, destructive always confirms.
    const bad = this.confirmableText(action.initialPrompt);
    if (bad) return bad;
    const summary =
      `Jarbas quer criar uma sessão ${excerpt(action.preset, PRESET_MAX)} no projeto "${excerpt(project.name, NAME_MAX)}" ` +
      `com o prompt inicial: ${visibleText(action.initialPrompt)}`;
    return this.typedText(level, action.preset, action.initialPrompt, { project, sessionRoot: spawnRoot(project) }, summary);
  }

  private send(action: Extract<BrainAction, { type: 'send_to_session' }>, at?: AutonomyLevel): PolicyDecision {
    const s = this.find(action.sessionId);
    if (!s) return refuse('unknown_session', REFUSE.unknownSession);
    if (s.role === 'brain') return refuse('brain_session', REFUSE.brainSession);
    if (!isActive(s)) return refuse('session_finished', REFUSE.finished);
    if (stripControl(action.text).trim() === '') return refuse('empty_text', REFUSE.emptyText);
    if (s.status === 'waiting_user' || this.ctx.hasOpenAsks(s.id)) return refuse('open_ask', REFUSE.openAsk);
    const project = this.matchProject(s.projectRoot);
    const level = this.sessionLevelOrPlan(s.projectRoot, at);
    if (typeof level !== 'string') return level;
    // Claude: Jarbas sees its approvals (hook path) and refuses input while one is open; it never types TUI special
    // input, and only types between turns (text typed mid-turn could answer whatever is on screen).
    if (s.preset === 'claude') {
      if (isClaudeSpecial(action.text)) return refuse('claude_special_input', REFUSE.claudeSpecial);
      return this.ctx.isIdle(s.id) ? allow() : refuse('session_busy', REFUSE.sessionBusy);
    }
    // Everything else, shells included whoever created them (invisible prompts: sudo, ssh, rm -i; shell commands
    // never pass the PermissionGate): one whole line the user can read; the level decides whether it confirms.
    const bad = this.confirmableText(action.text);
    if (bad) return bad;
    const summary = `Jarbas quer enviar à sessão "${excerpt(s.title, NAME_MAX)}" (${excerpt(s.preset, PRESET_MAX)}): ${visibleText(action.text)}`;
    this.forgetEnded();
    return this.typedText(level, s.preset, action.text, project && { project, sessionRoot: s.projectRoot }, summary, s.id);
  }

  private stop(action: Extract<BrainAction, { type: 'stop_session' }>, at?: AutonomyLevel): PolicyDecision {
    const s = this.find(action.sessionId);
    if (!s) return refuse('unknown_session', REFUSE.unknownSession);
    if (s.role === 'brain') return refuse('brain_session', REFUSE.brainSession);
    if (!isActive(s)) return refuse('session_finished', REFUSE.finished);
    const level = this.sessionLevelOrPlan(s.projectRoot, at);
    if (typeof level !== 'string') return level;
    if (this.ctx.createdByBrain(s.id)) return allow();
    if (level === 'autonomo_total') return grant(level, 'n/a');
    return { kind: 'confirm', summary: `Jarbas quer parar a sessão "${excerpt(s.title, NAME_MAX)}" (${excerpt(s.preset, PRESET_MAX)}), criada por você` };
  }

  /**
   * Item 0 §4: continues a session the user already has in another tool. Judged on the daemon's fresh facts, never on
   * anything the model wrote: not open in Jarbas, not touched in the last two minutes (another terminal may hold it),
   * resumable, a plain absolute folder; then the autonomy level of that folder. The request (`pedido`) only travels
   * with a Claude resume (as a launch argument, like a spawn's initial prompt): it follows the rules of a Claude prompt
   * and, if the classifier does not call it safe, the card carries the risk (only a click confirms it, whatever the level).
   */
  private resume(action: Extract<BrainAction, { type: 'retomar_sessao' }>, at?: AutonomyLevel): PolicyDecision {
    const f = this.ctx.externalFacts?.(action.provider, action.externalId);
    if (!f) return refuse('unknown_session', REFUSE.unknownSession);
    if (f.openSessionId !== undefined) return refuse('already_open', REFUSE.alreadyOpen(f.openSessionId));
    if (f.recentlyActive) return refuse('active_elsewhere', REFUSE.activeElsewhere);
    if (!f.resumable || f.cwd === undefined) return refuse('resume_unavailable', REFUSE.resumeUnavailable(f.reason));
    if (!isPlainAbsolutePath(f.cwd)) return refuse('invalid_path', REFUSE.invalidPath);
    const level = this.sessionLevelOrPlan(f.cwd, at);
    if (typeof level !== 'string') return level;
    const active = this.ctx.sessions().filter((s) => s.role === 'worker' && isActive(s) && this.ctx.createdByBrain(s.id)).length;
    if (active >= this.maxBrainSessions) return refuse('too_many_sessions', REFUSE.tooManySessions(this.maxBrainSessions));
    const sends = action.pedido !== undefined && action.provider === 'claude';
    let risk: ConfirmRisk | undefined;
    if (action.pedido !== undefined) {
      const bad = this.confirmableText(action.pedido);
      if (bad) return bad;
      if (sends) {
        const prompt = this.claudeInitialPrompt(action.pedido);
        if (prompt.kind === 'refuse') return prompt;
        const line = stripControl(action.pedido).trim();
        const verdict = inspectCommand(line).verdict;
        if (verdict.kind !== 'safe') risk = toRisk(verdict, line);
      }
    }
    const summary =
      `Jarbas quer retomar a sessão "${excerpt(f.name, NAME_MAX)}" (${PROVIDER_LABEL[action.provider]}) na pasta ${excerpt(f.cwd, 300)}` +
      (sends ? ` e enviar: ${visibleText(action.pedido!)}` : '');
    if (risk) return { kind: 'confirm', summary, risk };
    // 17/11 (owner): the brain judges the request first; a safe request at "automático" or above goes without a card,
    // inside a registered project or not (the resumed session's own tools still pass the PermissionGate at its folder's
    // level, which is "perguntar" outside every project). Destructive or unreadable text already carries the risk above.
    // outside every project the session's own tools are capped at "perguntar" (sessionLevelOrPlan); the act of resuming
    // follows the global level, so a safe resume at "automático" needs no card there either
    const act = this.insideProject(f.cwd) ? level : (at ?? this.ctx.autonomy?.(null) ?? 'perguntar');
    if (act === 'perguntar' || act === 'planejar') return { kind: 'confirm', summary };
    return grant(act, 'n/a');
  }

  /**
   * Running an installed skill = creating a Claude session in a registered project whose first prompt the DAEMON builds
   * (`/jarbas-skills:<name> <request>`): the model supplies only the skill name (checked against the base by the executor),
   * the project and an optional one-line request, which follows the rules of a Claude prompt and goes through the classifier
   * (destructive or unreadable: a card with the risk, a click only, at every level). Plan mode refuses; the level is the
   * project's, like a resume: "perguntar" asks, "automático" and above run a safe request with no card. A skill never
   * changes the level: the session it opens is gated like any other.
   */
  private runSkill(action: Extract<BrainAction, { type: 'rodar_skill' }>, at?: AutonomyLevel): PolicyDecision {
    const project = this.registered(action.projeto);
    if ('kind' in project) return project;
    const level = this.sessionLevelOrPlan(spawnRoot(project), at);
    if (typeof level !== 'string') return level;
    const active = this.ctx.sessions().filter((s) => s.role === 'worker' && isActive(s) && this.ctx.createdByBrain(s.id)).length;
    if (active >= this.maxBrainSessions) return refuse('too_many_sessions', REFUSE.tooManySessions(this.maxBrainSessions));
    if (action.tarefa !== undefined && !this.taskOpen(action.tarefa)) return refuse('unknown_task', REFUSE.unknownTask);
    let risk: ConfirmRisk | undefined;
    if (action.pedido !== undefined) {
      const bad = this.confirmableText(action.pedido);
      if (bad) return bad;
      const prompt = this.claudeInitialPrompt(action.pedido);
      if (prompt.kind === 'refuse') return prompt;
      const line = stripControl(action.pedido).trim();
      const verdict = inspectCommand(line).verdict;
      if (verdict.kind !== 'safe') risk = toRisk(verdict, line);
    }
    const summary =
      `Rodar a skill ${excerpt(action.nome, 40)} (v${excerpt(action.versao, 12)}) no projeto "${excerpt(project.name, NAME_MAX)}"` +
      (action.pedido !== undefined ? ` com o pedido: ${visibleText(action.pedido)}` : '');
    if (risk) return { kind: 'confirm', summary, risk };
    if (level === 'perguntar' || level === 'planejar') return { kind: 'confirm', summary };
    return grant(level, action.pedido === undefined ? 'n/a' : 'safe');
  }

  /**
   * A message for a service outside this computer (Grok Bot, Muse): a card at every level, always. Same caps, line-by-line
   * verdict and whole-text review as a Hermes message; plan mode refuses.
   */
  private remoteSend(text: string, header: string): PolicyDecision {
    const bad = bridgeText(text);
    if (bad) return bad;
    if (this.ctx.autonomy?.(null) === 'planejar') return refuse('autonomy_plan', REFUSE.planMode);
    const shown = visibleText(text);
    const long = hasLineBreak(shown) || shown.length > CONFIRM_TEXT_MAX;
    const risk = worstRisk(stripControl(text));
    return { kind: 'confirm', summary: long ? header : `${header}: ${shown}`, ...(risk ? { risk } : {}), ...(long ? { body: shown, reviewOnly: true as const } : {}) };
  }

  /**
   * A message for a Hermes profile. One line of at most CONFIRM_TEXT_MAX goes on the card's summary: a safe one goes
   * without a card at "automático" or above (decided 17/11: the brain judges first, Hermes guards its own tools);
   * "perguntar" shows the card. A text with line breaks or longer than that ALWAYS shows a card, at every level, with the
   * whole text in `body` and `reviewOnly` (only the click answers, because only the card shows it whole). Each line is
   * judged by the classifier and the worst verdict wins: destructive or unreadable carries the risk. Plan mode refuses.
   * The card names the profile and the session that receives the text.
   */
  private hermesAsk(action: Extract<BrainAction, { type: 'hermes_perguntar' }>): PolicyDecision {
    const bad = bridgeText(action.texto);
    if (bad) return bad;
    const global = this.ctx.autonomy?.(null);
    if (global === 'planejar') return refuse('autonomy_plan', REFUSE.planMode);
    let session = 'nova sessão';
    if (action.sessao === 'anterior') {
      if (action.sessaoAnterior === undefined) return refuse('unknown_session', REFUSE.noPreviousSession);
      session = `a sessão anterior (${excerpt(action.sessaoAnterior, NAME_MAX)})`;
    } else if (action.sessao !== undefined && action.sessao !== 'nova') {
      session = `sessão ${excerpt(action.sessao, NAME_MAX)}`;
    }
    const shown = visibleText(action.texto);
    const long = hasLineBreak(shown) || shown.length > CONFIRM_TEXT_MAX;
    const header = `Mandar para o Hermes, perfil ${excerpt(action.perfil, PRESET_MAX)}, ${session}`;
    const summary = long ? header : `${header}: ${shown}`;
    const review = long ? { body: shown, reviewOnly: true as const } : {};
    const risk = worstRisk(stripControl(action.texto));
    if (risk) return { kind: 'confirm', summary, risk, ...review };
    // 17/11 (owner): a safe short text goes without a card at "automático" or above (the brain judged it; Hermes guards its tools)
    if (!long && (global === 'automatico' || global === 'autonomo_total')) return grant(global, 'safe');
    return { kind: 'confirm', summary, ...review };
  }

  /**
   * A link: https and spotify: open with no card; http, mailto, tel and whatsapp ask (no risk text: it is a plain yes);
   * any other scheme is refused. `at === 'perguntar'` (a turn that read untrusted content) asks for every link.
   */
  private openLink(action: Extract<BrainAction, { type: 'abrir_link' }>, at: AutonomyLevel | undefined): PolicyDecision {
    const link = checkLink(action.url);
    if (!link.ok) return refuse('invalid_link', link.reason);
    if (!link.card && at !== 'perguntar') return allow();
    return { kind: 'confirm', summary: `Abrir o link: ${excerpt(link.href, 300)}` };
  }

  /**
   * One PowerShell command on the user's PC, judged by `classifyPowerShell` (a PowerShell-only allow-list parser):
   * - plan mode refuses; elevation is refused; a multi-line, empty or over-long line is refused (the card shows it whole);
   * - risky (deletes, changes the system, runs text as code, sends data out) or unreadable always confirms, with the risk
   *   (a click on the card: never voice, never typed);
   * - "perguntar" confirms every other line (a plain yes, "confirmo N", is enough);
   * - a read-only command (disk, processes, IP, listings…) runs with no card from "automático" up, after the path locks
   *   (secrets, Jarbas data, other users' folders); a normal change (opens a program or link, writes inside the user's folders) is a card at every level except
   *   "autônomo total" (closing a program, with its warning, is always a card); a command the classifier does not know
   *   keeps the old rule (allowlist, empty today, at "automático"; any safe line at "autônomo total");
   * - without `protectedPaths` in the context nothing is freed (fail closed).
   * The level is the global default (there is no project): `at` judges as if it were that level.
   */
  private pcCommand(action: Extract<BrainAction, { type: 'executar_comando' }>, at: AutonomyLevel | undefined): PolicyDecision {
    const level = at ?? this.ctx.autonomy?.(null) ?? 'perguntar';
    if (level === 'planejar') return refuse('autonomy_plan', REFUSE.planMode);
    const bad = this.confirmableText(action.comando);
    if (bad) return bad;
    if (action.pasta !== undefined && !isPlainAbsolutePath(action.pasta)) return refuse('invalid_path', REFUSE.invalidPath);
    const line = stripControl(action.comando).trim();
    if (ELEVATION.test(line)) return refuse('elevation', REFUSE_ELEVATION);
    const summary = `Executar no PC: ${visibleText(action.comando)}${action.pasta !== undefined ? ` (na pasta ${excerpt(action.pasta, 120)})` : ''}`;
    const home = os.homedir();
    const protectedPaths = this.ctx.protectedPaths?.();
    const ps = classifyPowerShell(line, { home, cwd: action.pasta ?? home, protectedPaths: protectedPaths ?? [] });
    // what the user must click (deletes, changes the system, runs text as code, or cannot be read to the end)
    if (ps.cls === 'risky' || ps.cls === 'unparseable') {
      const risk: ConfirmRisk = {
        kind: ps.cls === 'risky' ? 'destructive' : 'unparseable',
        reasons: ps.reasons.slice(0, 8),
        ...(ps.does !== undefined ? { does: ps.does } : {}),
        ...(ps.may !== undefined ? { may: ps.may } : {}),
      };
      return { kind: 'confirm', summary, risk };
    }
    const noted = ps.note !== undefined ? `${summary} — ${ps.note}` : summary;
    const confirm: PolicyDecision = { kind: 'confirm', summary: noted };
    // a command this classifier does not know: judged as before (the old classifier, its path locks, the allowlist)
    if (ps.cls === 'legacy') {
      const inspection = inspectCommand(line);
      if (inspection.verdict.kind !== 'safe') return { kind: 'confirm', summary, risk: toRisk(inspection.verdict, line) };
      if (level === 'perguntar' || protectedPaths === undefined) return confirm;
      if (inspectCommandPaths(inspection, { projectRoot: action.pasta ?? home, protectedPaths }) !== undefined) return confirm;
      if (level === 'autonomo_total') return grant(level, 'safe');
      return checkCommand(line, DEFAULT_RULES).decision === 'allow' ? grant(level, 'safe') : confirm;
    }
    if (level === 'perguntar' || protectedPaths === undefined) return confirm;
    // a normal change (opens something, writes in the user's folders): a card, freed only at "autônomo total"
    if (ps.cls === 'normal') return level === 'autonomo_total' && ps.cardAlways !== true ? grant(level, 'safe') : confirm;
    // a read-only command: "automático" and above run it with no card (the classifier already applied the path locks:
    // secrets, Jarbas data, other users' folders, Windows security files)
    return grant(level, 'safe');
  }

  /**
   * A connection (MCP server) the brain proposes: ALWAYS a card, at every autonomy level, and the card carries a risk so that only a click on
   * it confirms (never voice, never a typed "confirmo N"). Plan mode refuses. The card shows the name and the whole address or program line:
   * text with hidden characters or line breaks, or longer than CONNECT_TEXT_MAX, is refused (nothing may hide the end of what will run or be reached).
   * No level and no `at` frees it; the executor adds `tainted` when the turn read untrusted content (the card then says so).
   */
  private connectCard(action: Extract<BrainAction, { type: 'propor_conexao' }>): PolicyDecision {
    const level = this.ctx.autonomy?.(null) ?? 'perguntar';
    if (level === 'planejar') return refuse('autonomy_plan', REFUSE.planMode);
    const http = action.transport === 'http';
    const parts = http ? [action.url ?? ''] : [action.comando ?? '', ...action.args];
    if (parts[0] === '' || parts.some((p) => stripControl(p) !== p || /[\r\n]/.test(p))) return refuse('invalid_connection', REFUSE.invalidConnection);
    const shown = http ? parts[0]! : connectionCommandLine(parts[0]!, action.args);
    if (shown.length > CONNECT_TEXT_MAX) return refuse('text_too_long', REFUSE.tooLong(CONNECT_TEXT_MAX));
    const risk: ConfirmRisk = {
      kind: 'conexao',
      reasons: [http ? 'liga o Jarbas a um serviço externo' : 'roda um programa neste PC como servidor de ferramentas'],
      does: http ? 'Cadastra, ativa e testa uma conexão MCP com esse endereço' : 'Cadastra, ativa e roda esse programa para listar as ferramentas dele',
      may: http ? 'O serviço passa a oferecer ferramentas ao Jarbas (cada uma ainda pede o seu OK)' : 'O programa roda com as suas permissões, a cada início do cérebro',
    };
    return { kind: 'confirm', summary: connectionSummary(action), risk };
  }

  /** Whether `folder` is a registered project's root or lies inside one (judged lexically, like matchProject). */
  private insideProject(folder: string): boolean {
    const key = normalizeRoot(folder);
    const within = (root: string) => {
      const r = normalizeRoot(root);
      return key === r || key.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
    };
    return this.ctx.projects().some((p) => within(p.root) || within(p.displayRoot) || within(p.realRoot));
  }

  /**
   * Text typed into a shell or an agent whose prompts Jarbas cannot see (spec 3M §5.1, §5.3), judged on what the
   * session manager will type (stripControl):
   * - destructive or unreadable always confirms, with the risk, at any level;
   * - once the brain sent the session a line that may change its directory (Task 17 F8), a shell line that depends on
   *   the working directory (`dependsOnCwd`) confirms at every level;
   * - outside a registered project it confirms (no project to judge the fixed locks by);
   * - a shell line goes through the same fixed path locks as Claude's Bash (`inspectCommandPaths`, against the
   *   session's project root): any lock confirms, at any level. Every `/` word is a path: the
   *   Windows shell preset runs PowerShell, where `dir /s` lists `\s`, and no session exposes a cmd.exe program;
   * - "automático" frees a shell line the project's allowlist accepts; "autônomo total" frees the rest, natural
   *   language to codex/hermes included (classifier only: those agents guard their own tools — spec §5.1);
   * - any preset outside NL_AGENTS is a shell here, and without `protectedPaths` in the context no shell line is
   *   freed (fail closed: the locks could not be applied in full).
   */
  private typedText(
    level: AutonomyLevel,
    preset: string,
    text: string,
    where: { project: Project; sessionRoot: string } | undefined,
    summary: string,
    sessionId?: string,
  ): PolicyDecision {
    const line = stripControl(text).trim();
    const inspection = inspectCommand(line);
    if (sessionId !== undefined && changesDirectory(inspection)) this.cwdUnknown.add(sessionId);
    if (inspection.verdict.kind !== 'safe') return { kind: 'confirm', summary, risk: toRisk(inspection.verdict, line) };
    const confirm: PolicyDecision = { kind: 'confirm', summary };
    if (SPECIAL_LEAD_AGENTS.has(preset) && CLAUDE_SPECIAL_LEAD.test(line)) return confirm;
    const shell = !NL_AGENTS.has(preset);
    // F8: after a possible `cd`, a shell line that depends on the working directory confirms at every level
    if (shell && sessionId !== undefined && this.cwdUnknown.has(sessionId) && dependsOnCwd(inspection)) return confirm;
    if (level === 'perguntar' || level === 'planejar') return confirm;
    // 17/11 (owner): natural language to an agent that guards its own tools (codex, hermes) is judged by the brain;
    // the classifier above already sent destructive or unreadable text to a card
    if (!shell) return grant(level, 'safe');
    if (!where) return confirm;
    if (shell) {
      const protectedPaths = this.ctx.protectedPaths?.();
      if (protectedPaths === undefined) return confirm;
      if (inspectCommandPaths(inspection, { projectRoot: where.sessionRoot, protectedPaths }) !== undefined) return confirm;
    }
    if (level === 'autonomo_total') return grant(level, 'safe');
    const rules = this.ctx.rules?.(where.project.root) ?? DEFAULT_RULES;
    return shell && checkCommand(line, rules).decision === 'allow' ? grant(level, 'safe') : confirm;
  }

  /** Task 17 F8: the session's working directory is unknown from now on (for its lifetime). */
  markCwdUnknown(sessionId: string): void {
    this.cwdUnknown.add(sessionId);
  }

  /**
   * Task 17 F8 (review round 2, item 4): after a successful spawn, a shell whose initial prompt may change its
   * directory (a `cd`-like program, or an unreadable prompt) starts cwd-unknown.
   */
  afterSpawn(sessionId: string, preset: string, initialPrompt: string | undefined): void {
    if (initialPrompt === undefined || preset === 'claude' || NL_AGENTS.has(preset)) return;
    if (changesDirectory(inspectCommand(stripControl(initialPrompt).trim()))) this.markCwdUnknown(sessionId);
  }

  /** Drops the cwd-unknown mark of sessions that ended (or are gone): it lives for the session's lifetime. */
  private forgetEnded(): void {
    for (const id of this.cwdUnknown) {
      const s = this.find(id);
      if (!s || !isActive(s)) this.cwdUnknown.delete(id);
    }
  }

  /** The level for an existing session's root (`sessionLevel`), unless `at`; or the plan-mode refusal. */
  private sessionLevelOrPlan(sessionRoot: string, at: AutonomyLevel | undefined): AutonomyLevel | Refusal {
    const level = at ?? this.sessionLevel(sessionRoot);
    return level === 'planejar' ? { kind: 'refuse', code: 'autonomy_plan', reason: REFUSE.planMode } : level;
  }

  /**
   * spec 3M §5.1, Task 17 ruling F7 (sessionAutonomyLevel, shared with the Claude gate): a session at a project's root
   * gets the project's level; inside a project, the more restrictive of its own level and the global default. Without
   * the host's `sessionAutonomy` (no own-level lookup here), a root inside a project also gets at most "perguntar" (fail closed).
   */
  private sessionLevel(sessionRoot: string): AutonomyLevel {
    if (this.ctx.sessionAutonomy) return this.ctx.sessionAutonomy(sessionRoot);
    const autonomy = this.ctx.autonomy;
    if (!autonomy) return 'perguntar';
    const exact = this.matchProject(sessionRoot)?.root;
    const global = autonomy(null);
    // only the effective level is known here: an exact root at the global level is treated as following it (then
    // capped by enclosing projects); an ancestor's level is capped at "perguntar"
    const own = (root: string): AutonomyLevel | undefined => {
      const level = autonomy(root);
      if (root === exact) return level === global ? undefined : level;
      return mostRestrictive(level, 'perguntar');
    };
    return sessionAutonomyLevel(sessionRoot, this.ctx.projects(), own, global);
  }

  /** What the claude preset accepts as its command-line prompt, minus TUI special input (judged after stripControl). */
  private claudeInitialPrompt(prompt: string): PolicyDecision {
    const clean = stripControl(prompt);
    if (clean.trim() === '') return refuse('empty_text', REFUSE.emptyText);
    if (isClaudeSpecial(clean)) return refuse('claude_special_input', REFUSE.claudeSpecial);
    if (CLAUDE_PROMPT_UNSAFE.test(clean) || clean.trimStart().startsWith('-') || clean.length > CLAUDE_PROMPT_MAX) {
      return refuse('unsafe_initial_prompt', REFUSE.unsafeInitialPrompt);
    }
    return allow();
  }

  /** Text shown for confirmation must fit whole: non-empty, single-line, at most CONFIRM_TEXT_MAX characters. */
  private confirmableText(text: string): PolicyDecision | undefined {
    if (hasLineBreak(text)) return refuse('multiline_text', REFUSE.multiline);
    const shown = visibleText(text);
    if (shown.trim() === '') return refuse('empty_text', REFUSE.emptyText);
    if (shown.length > CONFIRM_TEXT_MAX) return refuse('text_too_long', REFUSE.tooLong(CONFIRM_TEXT_MAX));
    return undefined;
  }

  /** A plain absolute path naming a registered project (judged lexically), or the refusal. */
  private registered(root: string): Project | Refusal {
    if (!isPlainAbsolutePath(root)) return { kind: 'refuse', code: 'invalid_path', reason: REFUSE.invalidPath };
    return this.matchProject(root) ?? { kind: 'refuse', code: 'unregistered_project', reason: REFUSE.unregisteredProject };
  }

  /** A task's optional project must be a registered one (the same rule as spawn_session). */
  private taskProject(projeto: string | undefined): PolicyDecision | undefined {
    if (projeto === undefined) return undefined;
    const project = this.registered(projeto);
    return 'kind' in project ? project : undefined;
  }

  private taskOpen(id: number): boolean {
    return this.ctx.taskOpen?.(id) ?? true;
  }

  private find(sessionId: string): SessionInfo | undefined {
    return this.ctx.sessions().find((s) => s.id === sessionId);
  }
}

/** Drops entries older than the window; a clock going backwards never frees slots. */
function prune(times: number[], now: number): void {
  while (times.length > 0 && times[0]! <= now - WINDOW_MS) times.shift();
}
