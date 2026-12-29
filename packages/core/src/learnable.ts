import { httpWriteMethod, inspectCommand } from './destructive';
import { changesDirectory, inspectCommandPaths, type PathScope, SHELL_META, usesNetwork } from './permission-gate';

/**
 * What the Jarbas may learn from a click on a permission card (plan "Decisões" D1). Exact command by default; a prefix
 * only from a closed list, and its tail is checked on every use (not only when the rule is saved). Anything that can run
 * code the session may rewrite after the click (interpreters, runners) is never learnable.
 */

export type NeverCode = 'meta' | 'chars' | 'too_long' | 'destructive' | 'network' | 'paths' | 'cwd' | 'tool' | 'interpreter' | 'multi';
export type Learnable =
  | { kind: 'never'; code: NeverCode }
  | { kind: 'exact'; value: string; prefix?: string };

const MAX_LENGTH = 200;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'yarn', 'bun']);
/** `pnpm <sub>`: subcommands that are plain project scripts. `run` needs a script name (checked apart). */
const PM_EXACT_SUBS: ReadonlySet<string> = new Set(['test', 'lint', 'typecheck', 'build']);
/** Fetch, install, publish or log in: network (also `i`/`add`, which the gate already treats as network). */
const PM_NETWORK_SUBS: ReadonlySet<string> = new Set([
  'install', 'i', 'add', 'publish', 'login', 'logout', 'adduser', 'update', 'upgrade', 'up', 'ci', 'fetch', 'pack', 'link', 'unlink', 'deploy',
]);
/** Run other programs by name: the file they run can be rewritten by the session after the click. */
const PM_RUNNER_SUBS: ReadonlySet<string> = new Set(['exec', 'dlx', 'x', 'create', 'init', 'start', 'node', 'env']);
const INTERPRETERS: ReadonlySet<string> = new Set([
  'node', 'nodejs', 'deno', 'python', 'python3', 'py', 'pip', 'pip3', 'ruby', 'perl', 'php', 'lua', 'sh', 'bash', 'zsh', 'fish', 'dash',
  'cmd', 'powershell', 'pwsh', 'npx', 'bunx', 'pnpx', 'tsx', 'ts-node', 'env', 'xargs', 'make', 'wsl', 'eval', 'exec', 'source',
]);
const SCRIPT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_:.-]*$/;

const GIT_SUBS: ReadonlySet<string> = new Set(['status', 'diff', 'log', 'show', 'add']);
/** Plain tools whose own arguments are the user's to approve (exact command only). */
const BARE_TOOLS: ReadonlySet<string> = new Set(['tsc', 'eslint', 'prettier', 'vitest', 'jest', 'pytest']);
const CARGO_SUBS: ReadonlySet<string> = new Set(['build', 'check', 'test', 'clippy', 'fmt']);
const GO_SUBS: ReadonlySet<string> = new Set(['build', 'test', 'vet']);

/** Closed list of headers that also get a "with simple arguments" rule (D1). */
export const SAFE_PREFIXES: ReadonlyArray<string> = [
  ...['pnpm', 'npm', 'yarn', 'bun'].flatMap((pm) => ['test', 'lint', 'typecheck', 'build'].map((s) => `${pm} ${s}`)),
  'pytest',
  'go test',
  'cargo test',
  'cargo check',
  'git status',
  'git diff',
  'git log',
  'git show',
];

const GIT_PREFIXES: ReadonlySet<string> = new Set(['git status', 'git diff', 'git log', 'git show']);
const GIT_FLAGS: ReadonlySet<string> = new Set(['--stat', '--name-only', '--cached', '--staged', '--oneline', '-s']);
const TOOL_FLAGS: ReadonlySet<string> = new Set(['--run', '--coverage', '--silent', '--watch=false', '--no-color', '-s']);
const SIMPLE_WORD = /^[A-Za-z0-9_@][A-Za-z0-9_.@:+=,/-]*$/;

function simpleWord(t: string): boolean {
  if (!SIMPLE_WORD.test(t)) return false;
  if (t.includes('..')) return false;
  if (/^[A-Za-z]:/.test(t)) return false; // drive path
  if (/[=:,]\//.test(t)) return false; // a path glued to a value (`x=/etc/passwd`, `http://`)
  return !t.split('/').some((seg) => seg.startsWith('.')); // hidden names (`.env`, `.git`)
}

/** After the safe `prefix`, is every token of `tail` an allowed flag or a simple word? Checked on every use. */
export function prefixTailOk(prefix: string, tail: readonly string[]): boolean {
  if (!SAFE_PREFIXES.includes(prefix)) return false;
  const git = GIT_PREFIXES.has(prefix);
  for (let i = 0; i < tail.length; i++) {
    const t = tail[i] as string;
    if (!git && t === '--filter') {
      const value = tail[i + 1];
      if (value === undefined || !simpleWord(value)) return false;
      i++;
      continue;
    }
    if (t.startsWith('-')) {
      if (!(git ? GIT_FLAGS : TOOL_FLAGS).has(t)) return false;
      continue;
    }
    if (!simpleWord(t)) return false;
  }
  return true;
}

/** `tokens` start with a program and subcommand of the closed list of D1? Otherwise the code to refuse with. */
function programCode(tokens: readonly string[]): NeverCode | undefined {
  const [program = '', sub, third] = tokens;
  if (INTERPRETERS.has(program)) return 'interpreter';
  if (PACKAGE_MANAGERS.has(program)) {
    if (sub === undefined) return 'tool';
    if (PM_NETWORK_SUBS.has(sub)) return 'network';
    if (PM_RUNNER_SUBS.has(sub)) return 'interpreter';
    if (PM_EXACT_SUBS.has(sub)) return undefined;
    if (sub === 'run' && third !== undefined && SCRIPT_NAME.test(third)) return undefined;
    return 'tool';
  }
  if (program === 'git') {
    if (sub !== undefined && GIT_SUBS.has(sub)) return undefined;
    if (sub === 'restore' && third === '--staged') return undefined;
    if (sub === 'stash' && third === 'list') return undefined;
    return 'tool';
  }
  if (BARE_TOOLS.has(program)) return undefined;
  if (program === 'cargo') return sub !== undefined && CARGO_SUBS.has(sub) ? undefined : 'tool';
  if (program === 'go') return sub !== undefined && GO_SUBS.has(sub) ? undefined : 'tool';
  return 'tool';
}

/**
 * The inspector reads `pnpm lint` as two commands, the runner and a possible binary `lint`. Only that exact pair, for a
 * listed subcommand, counts as one command here.
 */
function isScriptShorthand(tokens: readonly string[], commands: ReadonlyArray<{ words: ReadonlyArray<{ text: string }> }>): boolean {
  const sub = tokens[1];
  if (commands.length !== 2 || sub === undefined || !PM_EXACT_SUBS.has(sub) || !PACKAGE_MANAGERS.has(tokens[0] ?? '')) return false;
  return commands[1]?.words.map((w) => w.text).join(' ') === tokens.slice(1).join(' ');
}

export function classifyLearnable(command: string, scope: PathScope): Learnable {
  const never = (code: NeverCode): Learnable => ({ kind: 'never', code });
  if (command.length > MAX_LENGTH) return never('too_long');
  const tokens = command.split(' ');
  if (!PRINTABLE_ASCII.test(command) || tokens.some((t) => t === '')) return never('chars');
  if (SHELL_META.test(command)) return never('meta');
  // runners and network are named by program first: the classifier may call `npm publish` destructive, but it is network here
  const code = programCode(tokens);
  if (code === 'interpreter' || code === 'network') return never(code);
  const inspection = inspectCommand(command);
  if (inspection.verdict.kind === 'destructive') return never('destructive');
  if (inspection.verdict.kind === 'unparseable') return never('destructive');
  if (changesDirectory(inspection)) return never('cwd');
  if (usesNetwork(inspection)) return never('network');
  if (code !== undefined) return never(code);
  if (inspection.commands.length !== 1 && !isScriptShorthand(tokens, inspection.commands)) return never('multi');
  const only = inspection.commands[0];
  if (only === undefined || only.redirects.length > 0 || only.subshellPayload) return never('meta');
  if (httpWriteMethod(only.words) !== undefined) return never('destructive');
  if (inspectCommandPaths(inspection, scope) !== undefined) return never('paths');
  const header = SAFE_PREFIXES.filter((p) => command === p || command.startsWith(`${p} `)).sort((a, b) => b.length - a.length)[0];
  if (header !== undefined && prefixTailOk(header, command.slice(header.length).split(' ').filter(Boolean))) {
    return { kind: 'exact', value: command, prefix: header };
  }
  return { kind: 'exact', value: command };
}

const MAX_HOST = 100;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const INTERNAL_SUFFIXES: ReadonlyArray<string> = ['localhost', 'local', 'internal', 'lan', 'home', 'corp', 'intranet'];
/** `mcp__<server>__<tool>`; a name that can write, send, run or delete is never learned (D1, tools). */
const MCP_NAME = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/;
const MCP_RISKY = /(delete|remove|drop|write|send|publish|exec|run|shell|bash|post|put|patch|create|update|push|deploy)/i;

/** The host of an https URL a rule may cover: a plain DNS name, no user, no port, no IP, nothing internal. */
function learnableHost(url: unknown): string | undefined {
  if (typeof url !== 'string' || url.length > 2000 || !/^[\x21-\x7e]+$/.test(url) || url.includes('\\')) return undefined;
  if (!/^https:\/\//i.test(url)) return undefined;
  const authority = url.slice('https://'.length).split(/[/?#]/, 1)[0] ?? '';
  if (authority === '' || /[@:[\]%]/.test(authority)) return undefined;
  const host = authority.toLowerCase();
  if (host.length > MAX_HOST) return undefined;
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((l) => DNS_LABEL.test(l) && !l.startsWith('xn--'))) return undefined;
  const tld = labels[labels.length - 1] as string;
  if (/^[0-9]+$/.test(tld) || INTERNAL_SUFFIXES.includes(tld)) return undefined;
  try {
    if (new URL(url).hostname !== host) return undefined;
  } catch {
    return undefined;
  }
  return host;
}

/** What a click may teach about a non-Bash tool: a WebFetch host (rule `tool_domain`) or an exact MCP tool name (`mcp_tool`). */
export function classifyTool(tool: string, input: Record<string, unknown>): Learnable {
  if (tool === 'WebFetch') {
    const host = learnableHost(input.url);
    return host === undefined ? { kind: 'never', code: 'tool' } : { kind: 'exact', value: host };
  }
  if (tool.startsWith('mcp__') && tool.length <= 200 && MCP_NAME.test(tool) && !MCP_RISKY.test(tool)) return { kind: 'exact', value: tool };
  return { kind: 'never', code: 'tool' };
}
