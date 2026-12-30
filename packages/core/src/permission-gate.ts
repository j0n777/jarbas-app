import fs from 'node:fs';
import path from 'node:path';
import { type AutonomyLevel, autonomyRule } from '@jarbas/protocol';
import { type Inspection, inspectCommand, isNullDevice, type SimpleCommand, type Word } from './destructive';
import { classifyLearnable, classifyTool, prefixTailOk, SAFE_PREFIXES } from './learnable';
import { containsAny, isInside, isUnderAny, realResolve, realResolveStrict } from './paths';

/** A rule the Jarbas learned from a click on a permission card. The gate re-classifies it on every use. */
export interface LearnedRule {
  id: string;
  kind: 'command_exact' | 'command_prefix' | 'tool_domain' | 'mcp_tool';
  value: string;
  createdAt: number;
  origin: 'card' | 'suggestion';
}

export interface ProjectRules {
  /** Exact commands (or command prefixes followed by a space) the gate may auto-approve. */
  allowCommands: string[];
  /** Rules learned from permission cards; kept apart from the manual list. Absent means none (the repo always fills it). */
  learned?: LearnedRule[];
}

/** What RulesRepo reads back: `learned` is always there. */
export type StoredRules = ProjectRules & { learned: LearnedRule[] };

export const DEFAULT_RULES: StoredRules = { allowCommands: [], learned: [] };

export type GateResult =
  | { decision: 'allow'; rule: string; classifier?: 'safe' }
  | { decision: 'ask'; reason: string; classifier?: 'destructive' | 'unparseable' };

const IS_WIN = process.platform === 'win32';
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const PATH_KEYS = ['file_path', 'path', 'notebook_path'] as const;
export const SHELL_META = /[;&|`$<>(){}\r\n*?~!%'"]/;
const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker']);
const SECRET_FILES = [
  /^\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i,
  /\.tfstate(\.backup)?$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)/i,
  /^(credentials|\.envrc|\.npmrc|\.netrc|\.git-credentials|\.pgpass|\.htpasswd)$/i,
  /^secrets\./i,
];
/** Substrings in a Grep `glob` that suggest it targets secret files. */
const SECRET_GLOB_HINTS = ['.env', '.pem', '.key', 'id_rsa', 'id_ed25519', '.ssh', 'credentials', '.p12', '.pfx'];
/** Positive allowlist for Grep content/count output over a directory. */
const CODE_TYPES = new Set(['ts', 'js', 'py', 'go', 'rust', 'java', 'kotlin', 'swift', 'c', 'cpp', 'cs', 'ruby', 'php', 'md', 'css', 'html', 'sql']);
const CODE_EXTS = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'md', 'css', 'scss', 'html', 'vue', 'svelte', 'sql', 'sh', 'ps1']);
const CODE_GLOB = /^(\*\*\/)?\*\.(\{[a-z0-9]+(,[a-z0-9]+)*\}|[a-z0-9]+)$/;
/** Writing these lets later "harmless" commands (git, pnpm, yarn) run arbitrary code. */
const EXEC_CONTROL_DIRS = new Set(['.git', '.husky']);
const EXEC_CONTROL_FILES = new Set(['.envrc', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnpmfile.cjs', '.gitattributes', '.gitmodules']);
/** Agent/editor configuration: hooks, MCP servers, tasks and instructions can run code or switch gating off. */
const AGENT_CONFIG_DIRS = new Set(['.agents', '.claude', '.claude-plugin', '.codex', '.hermes', '.gemini', '.windsurf', '.continue', '.vscode', '.cursor', '.opencode']);
const AGENT_CONFIG_FILES = new Set(['.mcp.json', 'claude.md', 'claude.local.md', 'agents.md', 'gemini.md', 'opencode.json', 'opencode.jsonc']);
/** Arguments that redirect an allowlisted command to another directory or to global scope. */
const DIR_FLAGS = new Set(['-C', '--dir', '--prefix', '--cwd', '-g', '--global', '--global-dir', '-w', '--workspace-root']);
const DIR_FLAG_PREFIXES = ['--dir=', '--prefix=', '--cwd=', '--global-dir=', '-C'];

const ask = (reason: string): GateResult => ({ decision: 'ask', reason });

/**
 * A short fixed code for the audit log in place of the reason text: the reason names the path or the command, which the
 * audit never holds. `allow` has no ask code.
 */
export function askCode(result: GateResult): string {
  if (result.decision === 'allow') return 'allow';
  if (result.classifier === 'destructive') return 'ask_destructive';
  if (result.classifier === 'unparseable') return 'ask_unparseable';
  const r = result.reason;
  if (r.startsWith('tool requires user approval') || r.startsWith('URL que não')) return 'ask_tool';
  if (r.startsWith('command contains shell metacharacters')) return 'ask_meta';
  if (r === 'empty command' || r === 'command not in project allowlist') return 'ask_not_in_rules';
  if (r.startsWith('a pasta atual do shell') || r.startsWith('o shell pode ter mudado de pasta')) return 'ask_cwd';
  // every other reason is about where a path or a pattern points
  return 'ask_path';
}

/** Path segments after the drive/root prefix. */
function segments(p: string): string[] {
  const abs = path.resolve(p);
  return abs.slice(path.parse(abs).root.length).split(path.sep).filter(Boolean);
}

/** Windows aliases a file via `name::$DATA` / `name:stream` and strips trailing dots/spaces. */
function hasWindowsAlias(p: string): boolean {
  if (!IS_WIN) return false;
  return segments(p).some((s) => s.includes(':') || s.endsWith('.') || s.endsWith(' '));
}

function isSecretPath(p: string): boolean {
  if (segments(p).some((s) => SECRET_DIRS.has(s.toLowerCase()))) return true;
  const base = path.basename(p);
  return SECRET_FILES.some((re) => re.test(base));
}

function isAgentConfigPath(p: string): boolean {
  const segs = segments(p).map((s) => s.toLowerCase());
  if (segs.some((s) => AGENT_CONFIG_DIRS.has(s))) return true;
  if (segs.length >= 2 && segs.at(-2) === '.github' && segs.at(-1) === 'copilot-instructions.md') return true;
  return AGENT_CONFIG_FILES.has(path.basename(p).toLowerCase());
}

function isExecControlPath(p: string): boolean {
  if (segments(p).some((s) => EXEC_CONTROL_DIRS.has(s.toLowerCase()))) return true;
  return EXEC_CONTROL_FILES.has(path.basename(p).toLowerCase());
}

/**
 * Agent or automation configuration, or a secret: a file whose change can widen what an agent may do. Judged by the
 * text of the path alone (either slash, any case, Windows trailing dots and streams ignored).
 */
export function isGuardedPath(p: string): boolean {
  const segs = p
    .split(/[\\/]+/)
    .map((s) => s.replace(/^[A-Za-z]:$/, '').split(':')[0]!.replace(/[. ]+$/, '').toLowerCase())
    .filter((s) => s !== '');
  const base = segs.at(-1);
  if (base === undefined) return false;
  if (segs.some((s) => AGENT_CONFIG_DIRS.has(s) || EXEC_CONTROL_DIRS.has(s) || SECRET_DIRS.has(s) || s === '.github')) return true;
  return AGENT_CONFIG_FILES.has(base) || EXEC_CONTROL_FILES.has(base) || SECRET_FILES.some((re) => re.test(base));
}

/** True for absolute, drive-relative (`C:x`) or home-relative paths and anything with a `..` segment. */
function escapesProject(p: string): boolean {
  if (path.isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.startsWith('~')) return true;
  return p.split(/[\\/]/).includes('..');
}

type PathLock = 'alias' | 'protected' | 'outside' | 'secret' | 'agent_config' | 'exec_control';
interface PathFailure {
  readonly lock: PathLock;
  readonly path: string;
}

/** The 3A tool reasons (English, matched by existing tests and audits). */
const PATH_LOCK_EN: Readonly<Record<PathLock, string>> = {
  alias: 'ambiguous Windows path (stream or trailing dot/space)',
  protected: 'protected Jarbas path',
  outside: 'path outside project',
  secret: 'secret-like path',
  agent_config: 'write to agent configuration (can run code or change permission gating)',
  exec_control: 'write to file that controls command execution (git/package-manager hooks or config)',
};
/** The same locks in PT-BR, for the command-line inspection (spec 3M: reasons for people in PT-BR). */
const PATH_LOCK_PT: Readonly<Record<PathLock, string>> = {
  alias: 'caminho ambíguo no Windows (stream ou ponto/espaço no fim)',
  protected: 'caminho protegido do Jarbas',
  outside: 'caminho fora do projeto',
  secret: 'caminho com cara de segredo',
  agent_config: 'configuração de agente (pode rodar código ou mudar as permissões)',
  exec_control: 'arquivo que controla execução (hooks ou configuração de git/gerenciador de pacotes)',
};

/** Which fixed lock `raw` (resolved against the project) hits, or undefined. */
function checkPath(kind: 'read' | 'edit', raw: string, ctx: PathScope): PathFailure | undefined {
  const { projectRoot } = ctx;
  const abs = path.resolve(projectRoot, raw);
  if (hasWindowsAlias(abs)) return { lock: 'alias', path: abs };
  if (isUnderAny(abs, ctx.protectedPaths)) return { lock: 'protected', path: abs };
  // a dangling link it cannot follow may point anywhere: outside (Task 17 round 7)
  const real = realResolveStrict(abs);
  if (real === undefined || !isInside(realResolve(projectRoot), real)) return { lock: 'outside', path: abs };
  if (hasWindowsAlias(real)) return { lock: 'alias', path: real };
  if (isSecretPath(abs) || isSecretPath(real)) return { lock: 'secret', path: abs };
  if (kind === 'edit' && (isAgentConfigPath(abs) || isAgentConfigPath(real))) return { lock: 'agent_config', path: abs };
  if (kind === 'edit' && (isExecControlPath(abs) || isExecControlPath(real))) return { lock: 'exec_control', path: abs };
  return undefined;
}

/**
 * The fixed locks for a path the PowerShell classifier found in a command (PT-BR reason). `edit` is `checkPath`: it
 * must stay inside `scope.projectRoot`. `read` skips the "outside" lock (reading a listing elsewhere is fine) and keeps
 * the protected, alias and secret ones, links resolved.
 */
export function pathLockFor(kind: 'read' | 'edit', abs: string, scope: PathScope): string | undefined {
  if (kind === 'edit') {
    const f = checkPath('edit', abs, scope);
    return f ? PATH_LOCK_PT[f.lock] : undefined;
  }
  if (hasWindowsAlias(abs)) return PATH_LOCK_PT.alias;
  if (isUnderAny(abs, scope.protectedPaths)) return PATH_LOCK_PT.protected;
  const real = realResolve(abs);
  if (hasWindowsAlias(real)) return PATH_LOCK_PT.alias;
  if (isSecretPath(abs) || isSecretPath(real)) return PATH_LOCK_PT.secret;
  return undefined;
}

/** Every present path key must independently pass. */
function checkPaths(kind: 'read' | 'edit', input: Record<string, unknown>, ctx: GateContext): GateResult {
  const raws = PATH_KEYS.map((k) => input[k]).filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (raws.length === 0 && kind === 'edit') return ask('no target path');
  for (const raw of raws) {
    const failure = checkPath(kind, raw, ctx);
    if (failure) return ask(`${PATH_LOCK_EN[failure.lock]}: ${failure.path}`);
  }
  return { decision: 'allow', rule: `${kind}-inside-project` };
}

/**
 * Replaces each safe brace group (every alternative a plain word: no dots, separators, nesting or
 * empty alternatives) with a word placeholder. Unsafe groups are left as-is so the char whitelist rejects them.
 */
function stripSafeBraces(p: string): string {
  return p.replace(/\{([^{}]*)\}/g, (group, inner: string) =>
    inner.split(',').every((alt) => /^[A-Za-z0-9_-]+$/.test(alt)) ? 'x' : group,
  );
}

/** Characters allowed in a glob after safe brace groups are removed (`/` and `\` only as separators). */
const SAFE_GLOB_CHARS = /^[A-Za-z0-9_.*?/\\-]*$/;

/** A segment that is, or could match, `.` or `..` (e.g. `.?`, `?.`, `??`). */
function isDotLikeSegment(seg: string): boolean {
  if (seg === '.' || seg === '..') return true;
  return seg.length === 2 && [...seg].every((c) => c === '.' || c === '?');
}

/**
 * Glob patterns use a whitelist: character classes, extglobs and complex braces can synthesize
 * `..`, so anything beyond words, `.`, `*`, `?`, separators and simple brace groups asks.
 */
function patternEscapes(p: string): boolean {
  if (escapesProject(p) || p.includes('..')) return true;
  const stripped = stripSafeBraces(p);
  if (!SAFE_GLOB_CHARS.test(stripped)) return true;
  return stripped.split(/[\\/]/).some(isDotLikeSegment);
}

/** `*.ext`, `**\/*.ext` or `*.{a,b}` where every extension is a code extension. */
function isCodeGlob(glob: string): boolean {
  const exts = CODE_GLOB.exec(glob)?.[2];
  if (!exts) return false;
  return exts.replace(/^\{|\}$/g, '').split(',').every((ext) => CODE_EXTS.has(ext));
}

/** Grep target is a directory unless `path` names an existing file. */
function grepsDirectory(input: Record<string, unknown>, projectRoot: string): boolean {
  if (typeof input.path !== 'string' || input.path.length === 0) return true;
  try {
    return !fs.statSync(path.resolve(projectRoot, input.path)).isFile();
  } catch {
    return true;
  }
}

/**
 * Glob/Grep take patterns in addition to a base path. Grep over a directory:
 * - names-only output (default / files_with_matches) is allowed; it leaks at most a match oracle,
 *   and exfiltration needs network access, which always asks. It also relies on ripgrep's default
 *   exclusion of hidden and gitignored files.
 * - content/count output is allowed only for a positive allowlist of code types/extensions.
 */
function checkPattern(tool: string, input: Record<string, unknown>, ctx: GateContext): GateResult | undefined {
  const { projectRoot } = ctx;
  if (tool === 'Glob' || tool === 'Grep') {
    // Recursive searches must not descend into a protected directory (e.g. the Jarbas data dir).
    const base = typeof input.path === 'string' && input.path.length > 0 ? path.resolve(projectRoot, input.path) : projectRoot;
    if (containsAny(base, ctx.protectedPaths)) return ask(`search base contains a protected Jarbas path: ${base}`);
  }
  if (tool === 'Glob' && typeof input.pattern === 'string' && patternEscapes(input.pattern)) {
    return ask(`glob pattern reaches outside project: ${input.pattern}`);
  }
  if (tool !== 'Grep') return undefined;
  const glob = typeof input.glob === 'string' ? input.glob : undefined;
  const codeGlob = glob !== undefined && isCodeGlob(glob);
  if (glob !== undefined && !codeGlob) {
    if (patternEscapes(glob)) return ask(`grep glob reaches outside project: ${glob}`);
    const lower = glob.toLowerCase();
    if (SECRET_GLOB_HINTS.some((h) => lower.includes(h))) return ask(`grep glob targets secret-like files: ${glob}`);
  }
  const mode = input.output_mode;
  const showsContent = mode !== undefined && mode !== 'files_with_matches';
  if (showsContent && grepsDirectory(input, projectRoot)) {
    // rg -g overrides -t and hidden-file exclusion, so any glob must itself be a code glob.
    if (glob !== undefined && !codeGlob) return ask(`grep content over a directory with non-code glob: ${glob}`);
    const codeType = typeof input.type === 'string' && CODE_TYPES.has(input.type);
    if (!codeType && !codeGlob) return ask('grep content over a directory requires a code file type or glob');
  }
  return undefined;
}

function isRiskyArg(token: string): boolean {
  if (DIR_FLAGS.has(token) || DIR_FLAG_PREFIXES.some((p) => token.startsWith(p))) return true;
  if (token.includes('..')) return true;
  const value = token.includes('=') ? token.slice(token.indexOf('=') + 1) : token;
  return escapesProject(token) || escapesProject(value);
}

/**
 * A learned rule that covers `command`, as the audit code, or undefined. A rule is never trusted as stored: the command
 * is classified again on every use, so a hand-edited row (`git push`, `node x.js`) matches nothing. Needs the scope.
 */
function learnedRuleFor(command: string, rules: ProjectRules, scope: PathScope): string | undefined {
  const learned = rules.learned ?? [];
  if (learned.length === 0 || classifyLearnable(command, scope).kind !== 'exact') return undefined;
  for (const r of learned) {
    if (r.kind === 'command_exact' && r.value === command) return 'learned:exact';
    if (
      r.kind === 'command_prefix' &&
      SAFE_PREFIXES.includes(r.value) &&
      (command === r.value || command.startsWith(`${r.value} `)) &&
      prefixTailOk(r.value, command === r.value ? [] : command.slice(r.value.length + 1).split(' '))
    ) {
      return 'learned:prefix';
    }
  }
  return undefined;
}

/** A learned `tool_domain` / `mcp_tool` rule that covers this call, re-classified on every use; undefined when none. */
function learnedToolRule(tool: string, input: Record<string, unknown>, rules: ProjectRules): string | undefined {
  const learned = rules.learned ?? [];
  if (tool === 'WebFetch') {
    const host = classifyTool(tool, input);
    if (host.kind !== 'exact') return undefined;
    // the stored value must itself be a plain host (a hand-written IP, wildcard or path never matches)
    const same = learned.some((r) => r.kind === 'tool_domain' && r.value === host.value && classifyTool(tool, { url: `https://${r.value}/` }).kind === 'exact');
    return same ? 'learned:tool' : undefined;
  }
  if (tool.startsWith('mcp__') && classifyTool(tool, input).kind === 'exact') {
    return learned.some((r) => r.kind === 'mcp_tool' && r.value === tool) ? 'learned:tool' : undefined;
  }
  return undefined;
}

/**
 * The project allowlist (any level): the manual list, then the rules learned from cards (only with `scope`).
 * Exported for the BrainPolicy's "automático" (spec 3M §5.1). The audit code never carries the command.
 */
export function checkCommand(command: string, rules: ProjectRules, scope?: PathScope): GateResult {
  if (command === '') return ask('empty command');
  if (SHELL_META.test(command)) return ask('command contains shell metacharacters');
  const entry = rules.allowCommands.find((c) => command === c || command.startsWith(`${c} `));
  if (entry) {
    const args = command.slice(entry.length).split(/\s+/).filter(Boolean);
    const risky = args.find(isRiskyArg);
    if (risky) return ask(`allowlisted command has an argument outside the project or changing scope: ${risky}`);
    return { decision: 'allow', rule: 'allowlisted-command' };
  }
  const learned = scope ? learnedRuleFor(command, rules, scope) : undefined;
  if (learned) return { decision: 'allow', rule: learned };
  return ask('command not in project allowlist');
}

/** What a path check needs: the project and the Jarbas paths that always ask. */
export interface PathScope {
  projectRoot: string;
  protectedPaths: readonly string[];
  /** Mission review only: whether the disk shows the project holds no secret, so a text search may read its folders. */
  holdsNoSecrets?: () => boolean;
}

interface GateContext extends PathScope {
  rules: ProjectRules;
  autonomy: AutonomyLevel;
  cwd: string | undefined;
  cwdChanged: boolean;
}

const AUTONOMY_TOTAL = autonomyRule('autonomo_total');
/** Characters a shell may expand into other paths (variables, globs, history): the Jarbas cannot follow them. */
const EXPANSION_CHARS: ReadonlySet<string> = new Set(['$', '*', '?', '[', '!', '`']);
/** Programs that change the working directory (zoxide/autojump jumpers included): later relative words lose their base, `cd` alone goes home. */
const CD_PROGRAMS: ReadonlySet<string> = new Set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'sl', 'push-location', 'pop-location', 'z', 'zi', 'j', 'prevd', 'nextd', 'cdh']);
/** A single-dash word whose leading letter run is longer than MAX_CLUSTER: a glued value cannot be told apart (asks). */
function longCluster(reading: string): boolean {
  if (!reading.startsWith('-') || reading.startsWith('--')) return false;
  let end = 1;
  while (end < reading.length && isLetter(reading.charAt(end))) end++;
  return end - 1 > MAX_CLUSTER;
}
/** Leading letters of a short-option cluster whose glued value is split out one by one (`pieces`). */
const MAX_CLUSTER = 16;
/** Where a program may take a path out of a larger word: `--out=x`, `a,b`, `curl -d @x`. */
const VALUE_SEPARATORS: ReadonlySet<string> = new Set(['=', ',', '@']);
const SAFE_URL_SCHEMES: ReadonlySet<string> = new Set(['http', 'https']);
/** Programs that fetch an http(s) URL argument over the network instead of opening it as a path. */
const NETWORK_PROGRAMS: ReadonlySet<string> = new Set([
  'curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'aria2c', 'http', 'https', 'xh', 'gh', 'lynx', 'w3m',
]);
/** Programs that fetch a URL argument only under these subcommands. */
const NETWORK_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['git', new Set(['clone', 'fetch', 'pull', 'push', 'ls-remote', 'remote', 'submodule'])],
  ...['npm', 'pnpm', 'yarn', 'bun'].map((p) => [p, new Set(['install', 'i', 'add'])] as const),
  ...['pip', 'pip3', 'pipx', 'uv'].map((p) => [p, new Set(['install', 'add'])] as const),
]);
/** A `..` cap per path: deeper climbs are not resolved, they ask. */
const MAX_PARENT_SEGMENTS = 64;
const ANY_SEPARATOR = /[\\/]/;
/** Programs that run other programs on names they select themselves. */
const INDIRECT_RUNNERS: ReadonlySet<string> = new Set(['xargs', 'parallel']);
const FINDERS: ReadonlySet<string> = new Set(['find', 'gfind', 'bfs', 'fd', 'fdfind']);
const FINDER_EXEC: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir', '-x', '-X', '--exec', '--exec-batch']);
/** Recursive only when told (`-r`, `-R`, `--recursive`, `-d recurse`). */
const GREPS: ReadonlySet<string> = new Set(['grep', 'egrep', 'fgrep', 'zgrep']);
/** Recursive by default (over the project when no path is given); `-u`/`--hidden`… also read hidden entries. */
const TREE_SEARCHERS: ReadonlySet<string> = new Set(['rg', 'ag', 'pt', 'ack', 'ugrep', 'ug', 'ug+', 'ugrep+', 'sift']);
/** The whole grep family: their long options are judged against an explicit list (unknown or abbreviated asks). */
const GREP_FAMILY: ReadonlySet<string> = new Set([...GREPS, ...TREE_SEARCHERS, 'rgrep', 'findstr']);
/** Full spellings of long options known not to widen what a grep-family program reads. */
const GREP_SAFE_LONG: ReadonlySet<string> = new Set([
  '--color', '--colour', '--line-number', '--count', '--ignore-case', '--smart-case', '--fixed-strings', '--extended-regexp',
  '--basic-regexp', '--perl-regexp', '--word-regexp', '--line-regexp', '--invert-match', '--max-count', '--only-matching',
  '--with-filename', '--no-filename', '--no-heading', '--heading', '--context', '--after-context', '--before-context',
  '--files-with-matches', '--files-without-match', '--quiet', '--silent', '--no-messages', '--regexp',
]);
/** Also accepted from a search the mission may judge: they only leave files out. */
const SEARCH_SAFE_LONG: ReadonlySet<string> = new Set([...GREP_SAFE_LONG, '--recursive', '--include', '--exclude', '--exclude-dir']);
/** git read/stage subcommands: full spellings of long options known not to widen what they read or stage. */
const GIT_SAFE_LONG: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['grep', new Set<string>()],
  ['add', new Set(['--verbose', '--dry-run'])],
  ['diff', new Set(['--stat', '--name-only', '--name-status', '--cached', '--staged', '--shortstat', '--numstat', '--color', '--no-color', '--no-index'])],
  ['stash', new Set(['--stat', '--keep-index', '--message', '--quiet'])],
  ['show', new Set(['--stat', '--name-only', '--name-status', '--oneline', '--format', '--pretty', '--no-patch'])],
  [
    'log',
    new Set(['--oneline', '--graph', '--decorate', '--stat', '--name-only', '--name-status', '--max-count', '--author', '--committer', '--grep', '--since', '--until', '--format', '--pretty', '--reverse', '--no-merges', '--follow']),
  ],
  ['ls-files', new Set(['--cached', '--modified', '--deleted', '--others', '--exclude-standard', '--stage'])],
  ['cat-file', new Set<string>()],
  ['archive', new Set<string>()],
]);
const UNRESTRICTED_FLAGS: ReadonlySet<string> = new Set(['--hidden', '--no-ignore', '--no-ignore-vcs', '--unrestricted', '--all-types', '--skip-vcs-ignores']);
/** diff/git diff compare whole directories (`-N` prints files missing on one side in full). */
const DIFFS: ReadonlySet<string> = new Set(['diff', 'colordiff']);
/** git global options that take the next word as their value (`git -C dir grep`). */
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--exec-path', '--config-env', '--list-cmds']);
/** `git add` options that stage more than the named files (ignored or every changed file). */
const GIT_ADD_WIDE: ReadonlySet<string> = new Set(['.', '-A', '--all', '-f', '--force', '-u', '--update', '--no-ignore-removal']);
/** `git stash` options that bring untracked (possibly ignored) files into the stash and its diff. */
const GIT_STASH_UNTRACKED: ReadonlySet<string> = new Set(['-u', '--include-untracked', '--only-untracked', '-a', '--all']);
/** Listers whose output another command may open as files (PowerShell passes items down a pipe). */
const LISTERS: ReadonlySet<string> = new Set(['ls', 'dir', 'gci', 'get-childitem', 'gi', 'get-item', 'find', 'gfind', 'fd', 'fdfind']);
/** Pipe stages that only filter or format the text/objects they get (never open them as files). */
const TEXT_FILTERS: ReadonlySet<string> = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'less', 'more', 'column', 'nl', 'findstr',
  'select-object', 'select', 'sort-object', 'measure-object', 'measure', 'format-table', 'ft', 'format-list', 'fl', 'format-wide', 'fw',
  'out-string', 'out-host', 'oh', 'where-object', 'where',
]);
/** Always dump variables (environment or PowerShell variables), which may hold tokens. */
const VARIABLE_DUMPERS: ReadonlySet<string> = new Set(['printenv', 'get-variable', 'gv']);
/** Bash builtins that print every (exported) variable unless each argument is an assignment. */
const DECLARERS: ReadonlySet<string> = new Set(['export', 'declare', 'typeset', 'readonly', 'local']);
/** PowerShell drives holding variables or certificates (`gci env:`, `Get-Content env:PATH`). */
const SECRET_DRIVES = ['env:', 'variable:', 'cert:'];
const isLetter = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
const isWordChar = (c: string) => isLetter(c) || (c >= '0' && c <= '9') || c === '_';

/** A program word as a lookup key: lower case, no directory, no `.exe`. */
function programName(w: Word | undefined): string {
  if (w === undefined) return '';
  const lower = w.bare.toLowerCase();
  const base = lower.slice(Math.max(lower.lastIndexOf('/'), lower.lastIndexOf('\\')) + 1);
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

/**
 * The subcommand (`git clone`, `npm install`): the first word after the program that is not an option, skipping the
 * values of git's global options (`git -C dir grep`, `git -c k=v grep`), and the words after it.
 */
function subcommand(cmd: SimpleCommand): { name: string; rest: readonly Word[] } {
  const ws = cmd.words;
  for (let i = 1; i < ws.length; i++) {
    const t = (ws[i] as Word).bare;
    if (GIT_VALUE_OPTIONS.has(t)) i++;
    else if (!t.startsWith('-')) return { name: t.toLowerCase(), rest: ws.slice(i + 1) };
  }
  return { name: '', rest: [] };
}

function fetchesUrls(name: string, cmd: SimpleCommand): boolean {
  return NETWORK_PROGRAMS.has(name) || (NETWORK_SUBCOMMANDS.get(name)?.has(subcommand(cmd).name) ?? false);
}

/** Whether any command of the line is a network program (or a network subcommand such as `git push`, `npm install`). */
export function usesNetwork(inspection: Inspection): boolean {
  return inspection.commands.some((cmd) => fetchesUrls(programName(cmd.words[0]), cmd));
}

/**
 * How the shells may read one word: as written (cmd/PowerShell), backslashes dropped (bash), carets dropped (cmd),
 * backslashes as separators (PowerShell off Windows).
 */
function readings(text: string, bare: string): string[] {
  return [...new Set([text, bare, text.split('^').join(''), text.split('\\').join('/')])];
}

/** The reading itself plus every part a program may open as a path: after `=` `,` `@`, and a glued short-option value (`-o/x`, `-aF/x`). */
function pieces(reading: string): string[] {
  const out = [reading];
  let start = 0;
  for (let i = 0; i < reading.length; i++) {
    if (!VALUE_SEPARATORS.has(reading.charAt(i))) continue;
    out.push(reading.slice(start, i));
    start = i + 1;
  }
  if (start > 0) out.push(reading.slice(start));
  // a glued short-option value, also after a cluster (`-aF../x`, `-aFcredentials`): the suffixes after each of the first
  // MAX_CLUSTER letters, plus whatever follows the whole leading letter run (rounds 5–6: bounded, never one per character)
  if (reading.length > 2 && reading.startsWith('-') && !reading.startsWith('--')) {
    let k = 2;
    for (; k < reading.length && k <= 1 + MAX_CLUSTER && isLetter(reading.charAt(k - 1)); k++) out.push(reading.slice(k));
    let end = 1;
    while (end < reading.length && isLetter(reading.charAt(end))) end++;
    if (end > 1 && end < reading.length) out.push(reading.slice(end));
  }
  return out.filter((p) => p !== '');
}

/**
 * A piece holding `://`: `web` when it starts with an http(s) scheme; `composite` when it also holds a value separator
 * (its own pieces, one of which holds the `://`, are checked); otherwise `other` (`file://`, `x/https://y`…).
 */
function urlKind(piece: string): 'web' | 'composite' | 'other' | undefined {
  const at = piece.indexOf('://');
  if (at < 0) return undefined;
  if (SAFE_URL_SCHEMES.has(piece.slice(0, at).toLowerCase())) return 'web';
  return [...piece].some((c) => VALUE_SEPARATORS.has(c)) ? 'composite' : 'other';
}

/** Splits at `:` (a stream `x:s`, a value `k:v`), except a drive colon (`C:`). */
function colonParts(piece: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < piece.length; i++) {
    if (piece.charAt(i) !== ':' || (i === start + 1 && isLetter(piece.charAt(start)))) continue;
    parts.push(piece.slice(start, i));
    start = i + 1;
  }
  parts.push(piece.slice(start));
  return parts.filter((p) => p !== '');
}

/** Windows drops trailing dots and spaces (`credentials.` opens `credentials`); a `.`/`..` segment is kept as is. */
function windowsName(part: string): string {
  const last = part.slice(Math.max(part.lastIndexOf('/'), part.lastIndexOf('\\')) + 1);
  if (last !== '' && [...last].every((c) => c === '.')) return part;
  let end = part.length;
  while (end > 0 && (part.charAt(end - 1) === '.' || part.charAt(end - 1) === ' ')) end--;
  return end > 0 ? part.slice(0, end) : part;
}

const SEPARATOR = IS_WIN ? ANY_SEPARATOR : /\//;

/**
 * Where `part` lands when every `..` climbs from the real (link-resolved) directory, as POSIX shells do: `escape/..`
 * is the parent of the link's target, not the project. Undefined when `part` has no `..` segment.
 */
function physicalResolve(projectRoot: string, part: string): string | undefined {
  const segs = part.split(SEPARATOR);
  if (!segs.includes('..')) return undefined;
  let cur = projectRoot;
  for (const [i, seg] of segs.entries()) {
    if (i === 0 && (seg === '' || /^[A-Za-z]:$/.test(seg))) {
      cur = path.resolve(projectRoot, `${seg}${path.sep}`);
      continue;
    }
    if (seg === '' || seg === '.') continue;
    cur = seg === '..' ? path.dirname(realResolve(cur)) : path.join(cur, seg);
  }
  return cur;
}

/** Why one path-like part must ask: the fixed locks, lexically and physically, and protected data below it. */
function partRisk(part: string, text: string, scope: PathScope, checked: Set<string>): string | undefined {
  const target = windowsName(part);
  if (checked.has(target)) return undefined;
  checked.add(target);
  if (target.split(ANY_SEPARATOR).filter((s) => s === '..').length > MAX_PARENT_SEGMENTS) return `caminho com subidas (..) demais: ${text}`;
  const physical = physicalResolve(scope.projectRoot, target);
  const failure = checkPath('edit', target, scope) ?? (physical === undefined ? undefined : checkPath('edit', physical, scope));
  if (failure) return `argumento com ${PATH_LOCK_PT[failure.lock]}: ${failure.path}`;
  if (containsAny(path.resolve(scope.projectRoot, target), scope.protectedPaths)) {
    return `argumento com pasta que contém dados protegidos do Jarbas: ${text}`;
  }
  return undefined;
}

/** `--include=*.js` and the like, by file name only: they leave files out of a search. */
const SEARCH_FILTER = /^--(include|exclude|exclude-dir)=[\w.*-]+$/;

/**
 * Why one word (or redirection target) must ask: every piece of every reading goes through the path locks. An http(s)
 * URL is skipped only as an argument of a program that fetches it (`network`); elsewhere a program may open it as a
 * path (`https:/x`), so what follows `://` is checked too.
 */
function wordRisk(text: string, bare: string, scope: PathScope, checked: Set<string>, network: boolean): string | undefined {
  if (scope.holdsNoSecrets && SEARCH_FILTER.test(text) && SEARCH_FILTER.test(bare)) return undefined;
  for (const reading of readings(text, bare)) {
    if (longCluster(reading)) return `agrupamento de opções longo demais: ${text}`;
    if ([...reading].some((c) => EXPANSION_CHARS.has(c))) return `argumento com expansão que o Jarbas não verifica: ${text}`;
    const pct = reading.indexOf('%');
    if (pct >= 0 && reading.indexOf('%', pct + 1) > pct) return `argumento com variável do cmd: ${text}`;
    for (const piece of pieces(reading)) {
      const url = urlKind(piece);
      if (url === 'composite') continue;
      if (url === 'other') return `URL que não é http(s) (pode ler arquivos locais): ${text}`;
      if (url === 'web') {
        const rest = piece.slice(piece.indexOf('://') + 3);
        if (rest.startsWith('.') || rest.startsWith('/') || rest.startsWith('\\') || rest.split(ANY_SEPARATOR).includes('..')) {
          return `URL com caminho relativo ou que sobe pastas (pode ser lida como arquivo): ${text}`;
        }
        if (network) continue; // network risk documented, as for WebFetch
        const risk = partRisk(rest, text, scope, checked);
        if (risk) return risk;
        continue;
      }
      if (piece.startsWith('~')) return `argumento com ~ (pasta pessoal): ${text}`;
      if (piece.endsWith(':')) return `argumento terminado em ":" (drive do PowerShell ou stream do Windows): ${text}`;
      for (const part of colonParts(piece)) {
        const risk = partRisk(part, text, scope, checked);
        if (risk) return risk;
      }
    }
  }
  return undefined;
}

/** A short-option cluster (`-rn`, `-Rin`) holding one of `letters`. */
const clusterHas = (w: string, letters: string) => w.length > 1 && w.startsWith('-') && !w.startsWith('--') && [...w.slice(1)].some((c) => letters.includes(c));

type OperandKind = 'file' | 'dir' | 'missing' | 'error';

/** What `abs` is on disk. Anything but a plain file, a directory or a clean "does not exist" is `error` (asks). */
function operandKind(abs: string): OperandKind {
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) return 'dir';
    return st.isFile() ? 'file' : 'error';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error';
  }
}

/**
 * Fail closed for a reader's operands (every word not starting with `-`, under every shell reading): true when one may
 * name a directory or cannot be judged, or (`needFile`) when none names an existing file. Option values count as
 * operands too, which only ever makes this stricter.
 */
function operandsRisky(args: readonly Word[], scope: PathScope, needFile: boolean): boolean {
  let file = false;
  for (const w of args) {
    if (w.bare.startsWith('-')) continue;
    for (const reading of readings(w.text, w.bare)) {
      const kind = operandKind(path.resolve(scope.projectRoot, reading));
      if (kind === 'dir' || kind === 'error') return true;
      if (kind === 'file') file = true;
    }
  }
  return needFile && !file;
}

/** A `--long` option (value after `=` ignored) that is not an exact member of `safe`; `--` alone ends options. */
function unlistedLong(t: string, safe: ReadonlySet<string>): boolean {
  if (!t.startsWith('--') || t === '--') return false;
  const eq = t.indexOf('=');
  return !safe.has(eq < 0 ? t : t.slice(0, eq));
}

const isRecursiveGrepFlag =(t: string, next: string | undefined) =>
  t === '--recursive' || t === '--dereference-recursive' || t.startsWith('--directories=recurse') || ((t === '--directories' || clusterHas(t, 'd')) && next === 'recurse') || clusterHas(t, 'rR');

/**
 * spec 3M §5.1 fixed locks, fail closed: a content reader that picks its own files (recursive search, directory diff,
 * wide `git add`, untracked stash) always asks, whatever its base; readers with explicit file operands are judged by
 * the path checks of their words. Long options of the grep family and of git's read/stage subcommands must be exact
 * members of an explicit list: an unknown or abbreviated one (`--recurs`, `git add --al`) asks.
 */
function recursiveReadRisk(name: string, cmd: SimpleCommand, scope: PathScope): string | undefined {
  const args = cmd.words.slice(1);
  const texts = args.map((w) => w.bare);
  const why = `lê o conteúdo de pastas inteiras, que podem ter segredos ou configuração de agente (${name})`;
  const unlisted = `opção longa desconhecida ou abreviada (${name})`;
  // -R / -L follow links out of the folders that were looked at
  const search = (GREPS.has(name) || name === 'rgrep' || TREE_SEARCHERS.has(name)) && !texts.some((t) => unlistedLong(t, SEARCH_SAFE_LONG) || clusterHas(t, 'RL'));
  if (search && scope.holdsNoSecrets?.()) return undefined;
  if (GREP_FAMILY.has(name) && texts.some((t) => unlistedLong(t, GREP_SAFE_LONG))) return unlisted;
  if (name === 'rgrep' || (GREPS.has(name) && texts.some((t, i) => isRecursiveGrepFlag(t, texts[i + 1])))) return why;
  if (GREPS.has(name) && operandsRisky(args, scope, false)) return why;
  if (name === 'findstr' && texts.some((t) => t.toLowerCase() === '/s')) return why;
  if (TREE_SEARCHERS.has(name)) {
    if (texts.some((t) => UNRESTRICTED_FLAGS.has(t) || clusterHas(t, 'u.'))) return why;
    if (operandsRisky(args, scope, true)) return why;
  }
  if (DIFFS.has(name) && (texts.some((t) => t === '--recursive' || clusterHas(t, 'r')) || operandsRisky(args, scope, false))) return why;
  if (name !== 'git') return undefined;
  const sub = subcommand(cmd);
  const rest = sub.rest.map((w) => w.bare);
  if (sub.rest.some((w) => w.text.startsWith(':') || w.bare.startsWith(':'))) return `pathspec mágico do git (:…) (${name})`;
  const safeLong = GIT_SAFE_LONG.get(sub.name);
  if (safeLong && rest.some((t) => unlistedLong(t, safeLong))) return `opção longa desconhecida ou abreviada (git ${sub.name})`;
  if (sub.name === 'grep') return why;
  const diffsPaths = rest.includes('--no-index') || rest.filter((t) => !t.startsWith('-')).length >= 2;
  if (sub.name === 'diff' && diffsPaths && operandsRisky(sub.rest, scope, false)) return why;
  if (sub.name === 'add') {
    if (rest.some((t) => GIT_ADD_WIDE.has(t) || t.startsWith('--pathspec-from-file') || clusterHas(t, 'Afu'))) return why;
    if (operandsRisky(sub.rest, scope, false)) return why;
  }
  if (sub.name === 'stash' && rest.some((t) => GIT_STASH_UNTRACKED.has(t) || clusterHas(t, 'ua'))) return why;
  return undefined;
}

/** A word naming a PowerShell variable/certificate drive (`env:`, `-Path:env:x`), not `myenv:`. */
function namesSecretDrive(text: string): boolean {
  const lower = text.toLowerCase();
  return SECRET_DRIVES.some((drive) => {
    for (let at = lower.indexOf(drive); at >= 0; at = lower.indexOf(drive, at + 1)) {
      if (at === 0 || !isWordChar(lower.charAt(at - 1))) return true;
    }
    return false;
  });
}

/** `env` with no program to run prints the environment (`env`, `env -u X`). */
function envDumps(args: readonly Word[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = (args[i] as Word).bare;
    if (t === '--unset' || t === '--chdir' || (clusterHas(t, 'uCS') && 'uCS'.includes(t.slice(-1)))) i++;
    else if (!t.startsWith('-') && !t.includes('=')) return false;
  }
  return true;
}

/**
 * Why one simple command must ask whatever its words: indirect runners, readers that pick their own files
 * (`recursiveReadRisk`), listings piped into a reader, and dumps of environment variables (which may hold tokens).
 */
function commandRisk(cmd: SimpleCommand, next: SimpleCommand | undefined, scope: PathScope): string | undefined {
  const name = programName(cmd.words[0]);
  const args = cmd.words.slice(1);
  const texts = args.map((w) => w.bare);
  const fdExec = (name === 'fd' || name === 'fdfind') && texts.some((t) => clusterHas(t, 'xX'));
  if (INDIRECT_RUNNERS.has(name) || fdExec || (FINDERS.has(name) && texts.some((t) => FINDER_EXEC.has(t)))) {
    return `executa outro programa sobre nomes que ele mesmo escolhe (${name})`;
  }
  const recursive = recursiveReadRisk(name, cmd, scope);
  if (recursive) return recursive;
  if (LISTERS.has(name) && next?.joinedBy === 'pipe' && !TEXT_FILTERS.has(programName(next.words[0]))) {
    return `listagem passada a outro comando que pode abrir os arquivos (${name})`;
  }
  const dumps =
    VARIABLE_DUMPERS.has(name) ||
    (name === 'env' && envDumps(args)) ||
    (name === 'set' && (texts.length === 0 || texts.some((t) => !t.startsWith('-') && !t.startsWith('+') && !t.includes('=')))) ||
    (DECLARERS.has(name) && (texts.length === 0 || !texts.every((t) => t.includes('=')))) ||
    (name === 'ps' && texts.some((t) => !t.startsWith('-') && t.includes('e'))) ||
    cmd.words.some((w) => namesSecretDrive(w.text) || namesSecretDrive(w.bare));
  if (dumps) return `mostra variáveis de ambiente (podem conter tokens) (${name})`;
  return undefined;
}

/** The command without its free-text words (`Inspection.textWords`). */
function textFree(cmd: SimpleCommand, text: ReadonlySet<Word>): SimpleCommand {
  return cmd.words.some((w) => text.has(w)) ? { ...cmd, words: cmd.words.filter((w) => !text.has(w)) } : cmd;
}

/**
 * spec 3M §5.1 fixed locks for a whole command line (Claude's Bash in "autônomo total", the brain's shell lines): why it
 * must ask, or undefined. Every word of every visited command (inner ones included) and every redirection target goes
 * through the path locks (outside the project, links leaving it, protected Jarbas paths, secrets, agent configuration,
 * execution control); `~`, `$`, globs, `!`, `%X%` and non-http(s) URLs ask, and an http(s) URL is skipped only for a
 * program that fetches it; any `cd`/`pushd`/`Set-Location` asks (the base of later relative words is lost; alone it
 * goes home). Programs that pick their own inputs always ask: `xargs`, `find -exec`, recursive searches, directory
 * diffs, wide `git add`, listings piped into a reader, and environment dumps. An unreadable line always asks.
 * Call it on the inspection of the exact line that will run; the destructive verdict stays the caller's.
 */
export function inspectCommandPaths(inspection: Inspection, scope: PathScope): string | undefined {
  const { verdict } = inspection;
  if (verdict.kind === 'unparseable') return `comando ilegível: ${verdict.reason}`;
  const checked = new Set<string>();
  for (const [i, full] of inspection.commands.entries()) {
    // free text in its program's own syntax (a git message, a grep pattern) is neither a path nor an operand (round 4)
    const cmd = textFree(full, inspection.textWords);
    const name = programName(cmd.words[0]);
    if (CD_PROGRAMS.has(name)) return 'mudança de pasta (cd, pushd, Set-Location): o Jarbas não sabe mais de onde partem os caminhos';
    const risk = commandRisk(cmd, inspection.commands[i + 1], scope);
    if (risk) return risk;
    const network = fetchesUrls(name, cmd);
    for (const w of cmd.words) {
      const wordReason = wordRisk(w.text, w.bare, scope, checked, network);
      if (wordReason) return wordReason;
    }
    for (const r of cmd.redirects) {
      if (r.op === 'dup' || isNullDevice(r.target)) continue;
      const targetReason = wordRisk(r.target, r.target.split('\\').join(''), scope, checked, false);
      if (targetReason) return targetReason;
    }
  }
  return undefined;
}

/**
 * Task 17 ruling F8: the line may leave the shell in another working directory — a `cd`-like program anywhere in it,
 * a bare drive (`D:` switches the current drive in cmd and PowerShell), or an unreadable line (it may hide one).
 */
export function changesDirectory(inspection: Inspection): boolean {
  if (inspection.verdict.kind === 'unparseable') return true;
  return inspection.commands.some((c) => CD_PROGRAMS.has(programName(c.words[0])) || isBareDrive(c.words[0]?.bare ?? ''));
}

const isBareDrive = (t: string): boolean => /^[A-Za-z]:$/.test(t);

/** `-x`, `--long-name`: an option word with no value glued to it (no `=`, no path characters). */
function isPureFlag(t: string): boolean {
  if (t.length < 2 || !t.startsWith('-')) return false;
  for (const c of t) {
    const ok = c === '-' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
    if (!ok) return false;
  }
  return true;
}

/** Absolute whatever the shell's current directory or drive: a drive-letter path on Windows, `/x` elsewhere. */
function isCwdFreeAbsolute(t: string, win: boolean): boolean {
  if (win) return t.length >= 3 && /^[A-Za-z]:[\\/]/.test(t);
  return t.startsWith('/');
}

/**
 * Task 17 ruling F8: whether the line depends on the shell's working directory — fail closed. It does unless every
 * command names a program without a relative path and at least one operand, every operand (and `--opt=value` value)
 * and every redirection target being an absolute path that does not depend on the current drive; pure flags are free.
 * A bare program (`ls`, `git status`, `npm test`) works on the current directory, so it depends on it. On Windows a
 * program named without an absolute path depends on it too (cmd and PowerShell look in the current folder first).
 */
export function dependsOnCwd(inspection: Inspection, platform: NodeJS.Platform = process.platform): boolean {
  const win = platform === 'win32';
  if (inspection.verdict.kind === 'unparseable') return true;
  for (const cmd of inspection.commands) {
    const [program, ...args] = cmd.words;
    if (program === undefined) return true;
    const p = program.bare;
    if ((win || p.includes('/') || p.includes('\\')) && !isCwdFreeAbsolute(p, win)) return true;
    let operands = 0;
    for (const w of args) {
      const t = w.bare;
      if (isPureFlag(t)) continue;
      const eq = t.startsWith('-') ? t.indexOf('=') : -1;
      if (!isCwdFreeAbsolute(eq >= 0 ? t.slice(eq + 1) : t, win)) return true;
      operands++;
    }
    if (operands === 0) return true;
    for (const r of cmd.redirects) {
      if (r.op === 'dup' || isNullDevice(r.target)) continue;
      if (!isCwdFreeAbsolute(r.target, win)) return true;
    }
  }
  return false;
}

/**
 * spec 3M §5.1 "Autônomo total" for Claude's Bash: destructive or unreadable asks (allowlisted or not); a path touching
 * a fixed lock (`inspectCommandPaths`) asks, allowlisted or not; otherwise the allowlist keeps its own rule, and the
 * rest is allowed by the level. Below "autônomo total" the 3A allowlist (`checkCommand`) is unchanged.
 */
function autonomyBash(command: string, ctx: GateContext): GateResult {
  if (command === '') return ask('empty command');
  const inspection = inspectCommand(command);
  const { verdict } = inspection;
  if (verdict.kind === 'destructive') {
    return { decision: 'ask', reason: `comando destrutivo (sempre pede confirmação): ${verdict.reasons.join('; ')}`, classifier: 'destructive' };
  }
  if (verdict.kind === 'unparseable') {
    return { decision: 'ask', reason: `comando ilegível (sempre pede confirmação): ${verdict.reason}`, classifier: 'unparseable' };
  }
  // Fixed locks before the allowlist here (controller ruling); below "autônomo total" the 3A allowlist is unchanged.
  // Claude's Bash is Git Bash on Windows: every `/` word is a path there.
  const risk = inspectCommandPaths(inspection, ctx);
  if (risk) return ask(risk);
  const allowlisted = checkCommand(command, ctx.rules, { projectRoot: ctx.projectRoot, protectedPaths: ctx.protectedPaths });
  if (allowlisted.decision === 'allow') return allowlisted;
  return { decision: 'allow', rule: AUTONOMY_TOTAL, classifier: 'safe' };
}

/** A root compared lexically: resolved, lowercased on Windows (the daemon's normalizeRoot, without importing the store). */
const sameRoot = (a: string, b: string): boolean => {
  const n = (p: string) => (IS_WIN ? path.resolve(p).toLowerCase() : path.resolve(p));
  return n(a) === n(b);
};

/**
 * Final review I2: Claude's shell keeps its folder across Bash calls, so an approved `cd` moves the base of every later
 * relative word. When the hook reports the shell's folder (`cwd`) and it is not the project root — or once the
 * session ran a line that may change folder, even if the reported folder is the root — a line that depends on the folder asks, at every level (absolute
 * paths still follow the level). Undefined: the folder does not matter for this line.
 */
function awayFromRoot(command: string, ctx: GateContext): GateResult | undefined {
  // both: a reported folder equal to the root never overrides a `cd` seen earlier in the session
  const elsewhere = ctx.cwd !== undefined && !sameRoot(ctx.cwd, ctx.projectRoot);
  if (!(elsewhere || ctx.cwdChanged) || command === '') return undefined;
  // Claude's Bash is Git Bash on Windows: programs are looked up on PATH only (POSIX rule); a drive-letter word is read
  // as relative there (fails closed: it asks)
  if (!dependsOnCwd(inspectCommand(command), 'linux')) return undefined;
  return ask(
    elsewhere
      ? 'a pasta atual do shell não é a raiz do projeto: caminhos relativos partem de outro lugar'
      : 'o shell pode ter mudado de pasta (cd anterior): caminhos relativos partem de outro lugar',
  );
}

function isWebUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * `protectedPaths` (e.g. the Jarbas data dir) always ask: any path that is under one of them,
 * lexically or after resolving links, and any recursive search whose base contains one.
 * `autonomy` (spec 3M §5.1): only "autonomo_total" changes the gate (Bash, WebFetch, WebSearch); default "perguntar".
 */
export function evaluatePermission(
  req: { tool: string; input: Record<string, unknown> },
  context: {
    projectRoot: string;
    rules: ProjectRules;
    protectedPaths?: readonly string[];
    autonomy?: AutonomyLevel;
    /** The shell's current folder as the Claude hook reported it (absent: unknown). */
    cwd?: string;
    /** The session already ran a Bash line that may have changed folder (or an unreadable one); applies even with `cwd`. */
    cwdChanged?: boolean;
    /**
     * A Codex command: it names its own folder (`cwd`), and one that is missing or not the project root always asks. On Windows it
     * runs in PowerShell, so a line with anything PowerShell reads differently from the shell this gate understands asks too.
     */
    codex?: boolean;
    /**
     * An agy (Antigravity) command, also run in PowerShell on Windows: read as a Codex one, and one holding `%` or `^` (which
     * cmd.exe reads differently) asks too.
     */
    agy?: boolean;
    holdsNoSecrets?: () => boolean;
  },
): GateResult {
  const ctx: GateContext = {
    projectRoot: context.projectRoot,
    rules: context.rules,
    protectedPaths: context.protectedPaths ?? [],
    autonomy: context.autonomy ?? 'perguntar',
    cwd: context.cwd,
    cwdChanged: context.cwdChanged === true,
    ...(context.holdsNoSecrets ? { holdsNoSecrets: context.holdsNoSecrets } : {}),
  };
  if (READ_TOOLS.has(req.tool)) return checkPattern(req.tool, req.input, ctx) ?? checkPaths('read', req.input, ctx);
  if (WRITE_TOOLS.has(req.tool)) return checkPaths('edit', req.input, ctx);
  if (req.tool === 'Bash') {
    const command = typeof req.input.command === 'string' ? req.input.command.trim() : '';
    if (context.codex === true || context.agy === true) {
      if (ctx.cwd === undefined || !sameRoot(ctx.cwd, ctx.projectRoot)) return ask('a pasta do comando não é a raiz do projeto');
      if (POWERSHELL_DIFFERS.test(command)) return ask('comando com sintaxe do PowerShell que o Jarbas não lê');
      if (context.agy === true && /[%^]/.test(command)) return ask('comando com % ou ^, que o shell pode ler de outro jeito');
    }
    const away = awayFromRoot(command, ctx);
    if (away) return away;
    return ctx.autonomy === 'autonomo_total' ? autonomyBash(command, ctx) : checkCommand(command, ctx.rules, { projectRoot: ctx.projectRoot, protectedPaths: ctx.protectedPaths });
  }
  // spec 3M §5.1: web tools in "autônomo total" (documented risk: network); MCP and unknown tools always ask
  if (ctx.autonomy === 'autonomo_total' && (req.tool === 'WebFetch' || req.tool === 'WebSearch')) {
    // Only an http(s) URL (localhost included: accepted network risk); file: and other schemes ask.
    if ((req.tool === 'WebFetch' || req.input.url !== undefined) && !isWebUrl(req.input.url)) return ask('URL que não é http(s)');
    return { decision: 'allow', rule: AUTONOMY_TOTAL };
  }
  const toolRule = learnedToolRule(req.tool, req.input, ctx.rules);
  if (toolRule) return { decision: 'allow', rule: toolRule };
  return ask(`tool requires user approval: ${req.tool}`);
}

/** What PowerShell reads differently: backtick, `$`, brackets, `&`/`@` forms, typographic quotes and dashes, `\"`, doubled quotes, newlines. */
const POWERSHELL_DIFFERS = /[`$(){}[\]@#\r\n\u2018-\u201e\u2013-\u2015]|\\["']|""|''|(^|[^&])&([^&]|$)/;

/** Words of a command that reaches people or production (a `deploy` script is only a name to the classifier): always a card. */
const OUTWARD = /deploy|publish|release|migrat|prod(uction)?\b|upload/i;

/** Programs whose inline-code options run whatever text follows: no reader of paths or commands can vouch for it. */
const INLINE_CODE = new Map<string, RegExp>([
  ['node', /^(-e|-p|-pe|--eval|--print)(=|$)/],
  ['bun', /^(-e|--eval)(=|$)/],
  ['deno', /^eval$/],
  ['python', /^-c/],
  ['python3', /^-c/],
  ['py', /^-c/],
  ['ruby', /^-e/],
  ['perl', /^-[a-zA-Z]*[eE]/],
  ['php', /^-r/],
]);

/** Entries looked at before a search is left to the user. */
const MAX_SEARCH_ENTRIES = 8_000;
/** Dependencies and git's own store: never the user's secrets, and too big to walk. */
const SEARCH_SKIP = new Set(['node_modules', '.git']);

/** Whether a folder certainly holds no secret-looking file. Links, unreadable folders and very big trees count as "maybe". */
function holdsNoSecrets(base: string): boolean {
  const pending = [base];
  let seen = 0;
  try {
    for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (++seen > MAX_SEARCH_ENTRIES || entry.isSymbolicLink()) return false;
        if (SECRET_DIRS.has(entry.name.toLowerCase()) || SECRET_FILES.some((re) => re.test(entry.name))) return false;
        if (entry.isDirectory() && !SEARCH_SKIP.has(entry.name)) pending.push(path.join(dir, entry.name));
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * "Aprovação por missão": a Grep that shows content over a folder of the project, which the gate leaves to the user only because
 * the folder might hold a secret. It passes when the disk shows it holds none; every other lock on the search still applies.
 */
export function missionSearch(req: Parameters<typeof evaluatePermission>[0], context: Parameters<typeof evaluatePermission>[1]): boolean {
  if (req.tool !== 'Grep') return false;
  const { glob, output_mode: _mode, ...input } = req.input;
  // a leading "!" only leaves files out
  const only = typeof glob === 'string' && !glob.startsWith('!') ? { glob } : {};
  if (evaluatePermission({ tool: 'Grep', input: { ...input, ...only } }, context).decision !== 'allow') return false;
  return holdsNoSecrets(typeof input.path === 'string' && input.path.length > 0 ? path.resolve(context.projectRoot, input.path) : context.projectRoot);
}

/**
 * "Aprovação por missão": whether a request the gate left open may be judged against the session's mission instead of going
 * straight to a card. Only a shell command that every fixed lock already lets through (what "autônomo total" would run: not
 * destructive, readable, inside the project, no secrets nor agent configuration), and, stricter than that level, with no
 * network program and no inline code. Everything else always waits for the user.
 */
export function missionEligible(req: Parameters<typeof evaluatePermission>[0], context: Parameters<typeof evaluatePermission>[1]): boolean {
  if (req.tool !== 'Bash' || typeof req.input.command !== 'string') return false;
  const inspection = inspectCommand(req.input.command.trim());
  if (usesNetwork(inspection) || OUTWARD.test(req.input.command)) return false;
  const inline = inspection.commands.some((cmd) => {
    const flag = INLINE_CODE.get(programName(cmd.words[0]));
    return flag !== undefined && cmd.words.slice(1).some((w) => flag.test(w.bare));
  });
  if (inline) return false;
  let clean: boolean | undefined;
  const noSecrets = () => (clean ??= !containsAny(context.projectRoot, context.protectedPaths ?? []) && holdsNoSecrets(context.projectRoot));
  return evaluatePermission(req, { ...context, autonomy: 'autonomo_total', holdsNoSecrets: noSecrets }).decision === 'allow';
}
