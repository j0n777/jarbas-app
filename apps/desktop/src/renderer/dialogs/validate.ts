/** Pure validation and wording for the dialogs (PT-BR). */
import type { ProjectView } from '../state/types';

/** Fixed warning of the project rules dialog (shown verbatim). */
export const RULES_WARNING =
  'Liberar testes ou build, junto com a edição no projeto, é o mesmo que deixar rodar código sem perguntar.';

export const PRESETS = [
  { id: 'claude', label: 'Claude Code', hint: 'agente de código (permissões passam pelo Jarbas)' },
  { id: 'shell', label: 'Shell', hint: 'terminal do sistema' },
  { id: 'codex', label: 'Codex', hint: 'CLI do Codex' },
  { id: 'hermes', label: 'Hermes', hint: 'CLI do Hermes' },
  { id: 'gemini', label: 'Gemini CLI (antigo)', hint: 'CLI antiga do Gemini (o texto inicial é digitado no terminal)' },
  { id: 'antigravity', label: 'Gemini (Antigravity)', hint: 'Gemini pela CLI do Antigravity (comando agy)' },
  { id: 'opencode', label: 'OpenCode', hint: 'OpenCode 2 (sem a aprovação por missão, ele segue as próprias permissões, que por padrão não perguntam)' },
] as const;
export type PresetId = (typeof PRESETS)[number]['id'];

export const TITLE_MAX = 200;
export const NAME_MAX = 200;
export const COMMAND_MAX = 200;
export const COMMANDS_MAX = 100;
/** Mirrors the claude preset (adapter-pty MAX_PROMPT_ARG / brain policy CLAUDE_PROMPT_MAX). */
export const CLAUDE_PROMPT_MAX = 8000;
/** The protocol's SessionSpec.initialPrompt limit. */
export const PROMPT_MAX = 100_000;

/** adapter-pty CMD_UNSAFE: the claude prompt is a command-line argument that must survive cmd.exe quoting. */
const CLAUDE_UNSAFE = /["%!\r\n\0]/;
/** Claude Code reads these as bash mode, commands, memory or file inclusion when leading. */
const CLAUDE_SPECIAL_LEAD = /^\s*[!/#@]/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** Controls, soft hyphen, ALM, zero-width, line/paragraph separators, bidi embeddings/overrides/isolates, BOM. */
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x61c, 0x61c], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff],
];
const isInvisible = (cp: number) => INVISIBLE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
const CLAUDE_HINT = ' Crie a sessão sem texto e envie depois, na janela da sessão.';

/**
 * Claude initial prompt check, run before spawning. It covers what the claude preset refuses at spawn (adapter-pty
 * `promptArg`: cmd-unsafe characters, leading "-", > 8000) and, deliberately stricter than the daemon for a human
 * spawn, also refuses a leading ! / # @ (the rule the daemon applies only to the brain's text): Claude Code would read
 * such a positional prompt as bash mode, a slash command, a memory note or a file inclusion instead of a request, which
 * is never what someone typing a first prompt here means. Other presets only get the protocol's length limit.
 */
export function validateInitialPrompt(preset: string, prompt: string): string | undefined {
  if (prompt.length === 0) return undefined;
  // the antigravity preset (agy) passes it as a command-line argument: the same length bound, and no NUL
  // OpenCode takes it the same way
  if (preset === 'opencode') {
    if (prompt.length > CLAUDE_PROMPT_MAX) return `O texto inicial do OpenCode pode ter no máximo ${CLAUDE_PROMPT_MAX} caracteres.`;
    if (prompt.includes('\0')) return 'O texto inicial do OpenCode não pode ter o caractere NUL.';
    return undefined;
  }
  if (preset === 'antigravity') {
    if (prompt.length > CLAUDE_PROMPT_MAX) return `O texto inicial do Antigravity pode ter no máximo ${CLAUDE_PROMPT_MAX} caracteres.`;
    if (prompt.includes('\0')) return 'O texto inicial do Antigravity não pode ter o caractere NUL.';
    return undefined;
  }
  if (preset !== 'claude') return prompt.length > PROMPT_MAX ? `O texto inicial pode ter no máximo ${PROMPT_MAX} caracteres.` : undefined;
  if (prompt.length > CLAUDE_PROMPT_MAX) return `O texto para o Claude Code pode ter no máximo ${CLAUDE_PROMPT_MAX} caracteres.${CLAUDE_HINT}`;
  if (/[\r\n]/.test(prompt)) return `O texto para o Claude Code não pode ter quebra de linha.${CLAUDE_HINT}`;
  if (prompt.includes('\0')) return `O texto para o Claude Code não pode ter o caractere NUL.${CLAUDE_HINT}`;
  if (prompt.startsWith('-')) return `O texto para o Claude Code não pode começar com "-".${CLAUDE_HINT}`;
  if (CLAUDE_SPECIAL_LEAD.test(prompt)) return 'Não comece com !, /, # ou @. Comandos como /init: digite depois, na janela da sessão.';
  if (CLAUDE_UNSAFE.test(prompt)) return 'Tire aspas, % e !.';
  return undefined;
}

export function validateTitle(title: string): string | undefined {
  const t = title.trim();
  if (t.length === 0) return 'Dê um título à sessão.';
  if (t.length > TITLE_MAX) return `Título com no máximo ${TITLE_MAX} caracteres.`;
  return undefined;
}

export function validateProjectName(name: string): string | undefined {
  const t = name.trim();
  if (t.length === 0) return 'Dê um nome ao projeto.';
  if (t.length > NAME_MAX) return `Nome com no máximo ${NAME_MAX} caracteres.`;
  if (CONTROL.test(t)) return 'O nome não pode ter caracteres de controle.';
  return undefined;
}

/** A command for the allow list (already trimmed by the caller or not: judged trimmed). */
export function validateCommand(command: string, current: readonly string[]): string | undefined {
  const c = command.trim();
  if (c.length === 0) return 'Digite um comando.';
  if (c.length > COMMAND_MAX) return `Comando com no máximo ${COMMAND_MAX} caracteres.`;
  if (CONTROL.test(c)) return 'O comando não pode ter quebra de linha ou caracteres de controle.';
  if (current.includes(c)) return 'Esse comando já está na lista.';
  if (current.length >= COMMANDS_MAX) return `Limite de ${COMMANDS_MAX} comandos liberados.`;
  return undefined;
}

/** Last path segment of a picked folder (the proposed project name). */
export function defaultProjectName(folder: string): string {
  const parts = folder.split(/[\\/]+/).filter((p) => p.length > 0);
  return (parts[parts.length - 1] ?? '').slice(0, NAME_MAX);
}

/** Whether the renderer runs on Windows (where the daemon's canonical roots are lowercased). */
export function isWindows(): boolean {
  return typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
}

/**
 * The cwd of a new session, from the project as list_projects returned it (never a typed path). Same rule as the
 * brain: the real root the user registered (case preserved) when it normalizes to the canonical `root` (Windows:
 * case-insensitive), else the canonical `root` itself.
 */
export function spawnRoot(project: ProjectView, windows = isWindows()): string {
  const real = project.realRoot;
  if (!real) return project.root;
  const same = windows ? real.toLowerCase() === project.root.toLowerCase() : real === project.root;
  return same ? real : project.root;
}

/**
 * Interpreters, shells, package/task runners, build tools, wrappers that run another program (env, sudo, xargs, wsl,
 * start…) and Windows script hosts/loaders: allowing them (or anything starting with them) runs arbitrary code.
 */
const RUNNERS = new Set([
  'pnpm', 'npm', 'npx', 'yarn', 'bunx', 'bun', 'node', 'deno', 'tsx', 'ts-node', 'python', 'py', 'pip', 'pipx', 'uv', 'uvx',
  'poetry', 'perl', 'ruby', 'php', 'java', 'bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd', 'git', 'make', 'cargo', 'go',
  'dotnet', 'msbuild', 'gradle', 'mvn', 'docker', 'podman', 'env', 'wsl', 'sudo', 'xargs', 'nohup', 'start', 'cscript',
  'wscript', 'mshta', 'rundll32', 'regsvr32',
]);

/** Program name of a command's first token (path and .exe/.cmd/.bat/.ps1 removed, lowercased). */
const programOf = (token: string) =>
  (token.split(/[\\/]/).pop() ?? token).replace(/\.(exe|cmd|bat|ps1|com)$/i, '').toLowerCase();

/**
 * Soft warning for an allow-list entry that is a single token (it allows every subcommand) or starts with a known
 * interpreter / package runner (scripts and arguments are code). Undefined for a specific command of another program.
 */
export function commandRisk(command: string): string | undefined {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return undefined;
  const first = tokens[0]!;
  const program = programOf(first);
  if (tokens.length === 1) return `isto libera qualquer subcomando de ${first} — equivale a execução de código`;
  if (RUNNERS.has(program)) return `${program} roda scripts e código do projeto: liberar este comando equivale a execução de código`;
  return undefined;
}

/** Learned rules (plan permissoes): the labels the Regras dialog shows for their kind and origin. */
export const LEARNED_KIND_LABEL: Record<string, string> = {
  command_exact: 'comando exato',
  command_prefix: 'comando com argumentos simples',
  tool_domain: 'site',
  mcp_tool: 'ferramenta MCP',
};
export const LEARNED_ORIGIN_LABEL: Record<string, string> = { card: 'pelo cartão', suggestion: 'pela sugestão' };

/** dd/mm/aaaa hh:mm in local time. */
export function formatRuleDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The command text exactly, with invisible characters (controls, bidi, zero-width) shown as ⟨U+XXXX⟩. */
export function visibleCommand(command: string): string {
  return Array.from(command, (ch) => {
    const cp = ch.codePointAt(0)!;
    return isInvisible(cp) ? `⟨U+${cp.toString(16).toUpperCase().padStart(4, '0')}⟩` : ch;
  }).join('');
}

/** Known daemon errors (some are English) in PT-BR; anything else is shown as it came. */
export function daemonErrorPt(message: string): string {
  if (/must not be a filesystem root/.test(message)) return 'A raiz do disco não pode ser um projeto: escolha uma pasta dentro dele.';
  if (/inside the Jarbas data directory/.test(message)) return 'Essa pasta contém ou fica dentro da pasta de dados do Jarbas: escolha outra.';
  if (/must be an existing directory/.test(message)) return 'A pasta não existe (ou não é uma pasta).';
  if (/must be an absolute path/.test(message)) return 'O caminho precisa ser absoluto.';
  if (/^preset desconhecido/.test(message)) return 'Esse tipo de sessão não está disponível neste Jarbas.';
  if (/claude indisponível na inicialização/.test(message)) {
    const why = message.split(':').slice(1).join(':').trim();
    return `O Claude Code não estava disponível quando o Jarbas iniciou${why ? ` (${why})` : ''}. Instale ou atualize o \`claude\` e reinicie o Jarbas.`;
  }
  if (/^no adapter available/.test(message)) return 'Esse tipo de sessão não está disponível neste Jarbas.';
  return message;
}
