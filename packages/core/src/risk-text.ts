import { httpWriteMethod, inspectCommand, type SimpleCommand, type Word } from './destructive';
import { safeCut, stripControl } from './text';

/**
 * What the confirmation card says about a destructive command, in two short PT-BR sentences (decided 2026-11-02):
 * `does` — what the command does; `may` — what can happen. Built here, deterministically, from the classifier's reading
 * of the line: templates plus the few names taken from the command (a path, a host, a branch), sanitized to one line.
 * Never produced by the brain, so nothing the brain writes can soften it.
 */
export interface RiskText {
  readonly does: string;
  readonly may: string;
}

/** A name taken from the command is shown this long at most (with an ellipsis). */
const NAME_MAX = 48;
const SENTENCE_MAX = 200;

/**
 * One line, backticks and control characters removed, at most NAME_MAX characters: safe inside `…` in a sentence.
 * A long path keeps its end (the name of what is touched), anything else its start.
 */
function name(text: string): string {
  const flat = stripControl(text).split('`').join('').replace(/\s+/g, ' ').trim();
  if (flat.length <= NAME_MAX) return flat;
  if (flat.includes('/') || flat.includes('\\')) {
    const tail = flat.slice(flat.length - (NAME_MAX - 1));
    return `…${/[\udc00-\udfff]/.test(tail.charAt(0)) ? tail.slice(1) : tail}`;
  }
  return `${safeCut(flat, NAME_MAX - 1)}…`;
}
const code = (text: string): string => `\`${name(text)}\``;
const sentence = (text: string): string => (text.length <= SENTENCE_MAX ? text : `${safeCut(text, SENTENCE_MAX - 1)}…`);

/** Lower-case file name of the program without folder and `.exe` (`C:\x\Git.EXE` → `git`). */
function programOf(c: SimpleCommand): string {
  const raw = c.words[0]?.bare ?? '';
  const cut = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
  const base = (cut >= 0 ? raw.slice(cut + 1) : raw).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

const isOpt = (w: Word): boolean => w.bare.startsWith('-');
/** cmd switches (`/s`, `/q`, `/f`): short slash words, not paths. */
const isSwitch = (w: Word): boolean => w.bare.length <= 3 && w.bare.startsWith('/') && !w.bare.slice(1).includes('/');
/** The word as typed (backslashes kept, cmd carets dropped): how a path is shown. */
const shown = (w: Word): string => w.text.split('^').join('');
const lower = (w: Word): string => w.bare.toLowerCase();

const RM_PROGRAMS: ReadonlySet<string> = new Set(['rm', 'rmdir', 'del', 'erase', 'rd', 'remove-item', 'ri', 'rimraf', 'unlink', 'srm']);
const FOLDER_PROGRAMS: ReadonlySet<string> = new Set(['rmdir', 'rd']);
/** PowerShell parameters whose value is not a path to delete. */
const PS_NON_PATH: ReadonlySet<string> = new Set(['-filter', '-include', '-exclude', '-credential', '-stream']);
const PS_PATH: ReadonlySet<string> = new Set(['-path', '-literalpath']);

/** The paths a removal names (options and their values left out). */
function targets(args: readonly Word[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const l = lower(w);
    if (PS_PATH.has(l) && args[i + 1]) {
      out.push(shown(args[++i]!));
      continue;
    }
    if (PS_NON_PATH.has(l)) {
      i++;
      continue;
    }
    if (isOpt(w) || isSwitch(w)) continue;
    out.push(shown(w));
  }
  return out;
}

/** `dist` is a folder; `notas.txt` looks like a file (an extension of 1–5 letters or digits). */
function looksLikeFile(path: string): boolean {
  const last = path.split('/').join('\\').split('\\').filter((p) => p !== '').pop() ?? '';
  const dot = last.lastIndexOf('.');
  if (dot <= 0 || dot === last.length - 1) return false;
  const ext = last.slice(dot + 1);
  return ext.length <= 5 && /^[a-z0-9]+$/i.test(ext) && last.indexOf('*') < 0;
}

function removal(program: string, args: readonly Word[]): RiskText {
  const paths = targets(args);
  const recursive =
    FOLDER_PROGRAMS.has(program) ||
    program === 'rimraf' ||
    args.some((w) => {
      const l = lower(w);
      return l === '--recursive' || l === '-recurse' || l === '/s' || (l.length > 1 && l[0] === '-' && l[1] !== '-' && /[rR]/.test(w.bare.slice(1)));
    });
  const first = paths[0];
  if (first === undefined) return { does: 'Apaga arquivos ou pastas, sem lixeira.', may: 'O que for apagado só volta com backup ou git.' };
  const more = paths.length > 1 ? ` e mais ${paths.length - 1} ${paths.length - 1 === 1 ? 'item' : 'itens'}` : '';
  if (recursive && !looksLikeFile(first)) {
    return {
      does: `Apaga a pasta ${code(first)}${more} e tudo dentro, sem lixeira.`,
      may: 'Todos os arquivos dentro se perdem; só voltam com backup ou git.',
    };
  }
  return { does: `Apaga ${code(first)}${more}, sem lixeira.`, may: 'O que for apagado só volta com backup ou git.' };
}

const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix']);
const GIT_DELETE_REFS: ReadonlySet<string> = new Set(['--delete', '-d']);

function git(args: readonly Word[]): RiskText | undefined {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!.bare;
    if (GIT_VALUE_OPTIONS.has(a)) i += 2;
    else if (isOpt(args[i]!)) i++;
    else break;
  }
  const sub = args[i]?.bare.toLowerCase();
  if (sub === undefined) return undefined;
  const rest = args.slice(i + 1);
  const flags = rest.map(lower);
  const plain = rest.filter((w) => !isOpt(w));
  const hasFlag = (...f: string[]): boolean => flags.some((x) => f.includes(x));
  const cluster = (letters: string): boolean => rest.some((w) => w.bare.length > 1 && w.bare[0] === '-' && w.bare[1] !== '-' && [...letters].some((l) => w.bare.slice(1).includes(l)));
  const lastPlain = plain[plain.length - 1]?.bare;
  switch (sub) {
    case 'push': {
      const force = hasFlag('--force', '--force-if-includes') || flags.some((x) => x.startsWith('--force-with-lease')) || cluster('f') || plain.some((w) => w.bare.startsWith('+'));
      const remove = hasFlag('--delete') || cluster('d') || plain.some((w) => w.bare.startsWith(':'));
      if (hasFlag('--mirror')) return { does: 'Espelha o repositório local no servidor (git push --mirror).', may: 'Branches e tags que só existem no servidor são apagadas.' };
      if (remove) return { does: 'Apaga uma branch ou tag no servidor remoto (git push --delete).', may: 'Quem usa essa branch ou tag perde a referência.' };
      if (force) return { does: 'Reescreve o histórico do git no servidor (force push).', may: 'Pode apagar commits de outras pessoas; não dá para desfazer só com a cópia local.' };
      return undefined;
    }
    case 'reset':
      return hasFlag('--hard', '--merge')
        ? { does: 'Descarta todas as alterações não commitadas e volta ao commit indicado (git reset --hard).', may: 'O trabalho que não foi commitado se perde.' }
        : undefined;
    case 'clean':
      return { does: 'Apaga os arquivos que o git não acompanha (git clean).', may: 'Arquivos novos não commitados somem, sem lixeira.' };
    case 'checkout':
    case 'restore':
    case 'switch':
      return { does: `Descarta alterações nos arquivos (git ${sub}).`, may: 'As alterações não commitadas nesses arquivos se perdem.' };
    case 'branch':
      return GIT_DELETE_REFS.has(flags[0] ?? '') || cluster('dD') || hasFlag('--delete', '--force')
        ? { does: `Apaga a branch ${code(lastPlain ?? '?')}.`, may: 'Commits que só existiam nela podem ficar sem referência.' }
        : undefined;
    case 'tag':
      return GIT_DELETE_REFS.has(flags[0] ?? '') || cluster('d') || hasFlag('--delete', '--force')
        ? { does: `Apaga ou sobrescreve a tag ${code(lastPlain ?? '?')}.`, may: 'Quem aponta para essa tag perde a referência.' }
        : undefined;
    case 'stash':
      return plain[0] && (lower(plain[0]) === 'drop' || lower(plain[0]) === 'clear')
        ? { does: 'Apaga o que foi guardado no stash.', may: 'As alterações guardadas se perdem.' }
        : undefined;
    case 'rm':
      return { does: 'Remove arquivos do git e do disco (git rm).', may: 'Os arquivos somem da pasta de trabalho.' };
    case 'rebase':
    case 'filter-branch':
    case 'filter-repo':
    case 'reflog':
    case 'gc':
    case 'update-ref':
    case 'replace':
      return { does: `Reescreve o histórico do git (git ${sub}).`, may: 'Commits podem sumir ou mudar de identificador.' };
    default:
      return { does: `Altera ou apaga dados do repositório (git ${name(sub).replace(/[^a-z-]/g, '').slice(0, 20) || '?'}).`, may: 'Alterações podem se perder.' };
  }
}

const NET_PROGRAMS: ReadonlySet<string> = new Set(['curl', 'wget', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'http', 'https', 'httpie', 'xh', 'xhs']);
const HTTPIE: ReadonlySet<string> = new Set(['http', 'https', 'httpie', 'xh', 'xhs']);
const HOST_CHARS = /^[A-Za-z0-9._:[\]-]+$/;

/** The host of the first URL-looking word (credentials dropped); undefined if none looks like a host. */
function hostOf(args: readonly Word[], httpie: boolean): string | undefined {
  for (const w of args) {
    let t = w.bare;
    const scheme = t.indexOf('://');
    if (scheme < 0 && !httpie) continue;
    if (scheme < 0 && (isOpt(w) || t.includes('=') || /^(get|head|post|put|patch|delete|options)$/i.test(t))) continue;
    if (scheme >= 0) t = t.slice(scheme + 3);
    const end = [...t].findIndex((ch) => ch === '/' || ch === '?' || ch === '#');
    let host = end < 0 ? t : t.slice(0, end);
    const at = host.lastIndexOf('@');
    if (at >= 0) host = host.slice(at + 1);
    if (host.startsWith(':')) host = `localhost${host}`;
    if (host !== '' && HOST_CHARS.test(host)) return name(host);
  }
  return undefined;
}

function network(program: string, args: readonly Word[]): RiskText | undefined {
  const httpie = HTTPIE.has(program);
  let method: string | undefined;
  if (httpie) {
    for (const w of args.filter((x) => !isOpt(x)).slice(0, 3)) {
      const m = lower(w);
      if (m === 'delete' || m === 'put' || m === 'patch') {
        method = m.toUpperCase();
        break;
      }
    }
    if (method === undefined && args.some((w) => w.bare.includes('$') || w.bare.includes('%'))) method = 'unknown';
  } else method = httpWriteMethod(args, program === 'curl');
  if (method === undefined) return undefined;
  const host = hostOf(args, httpie);
  const to = host !== undefined ? ` para ${code(host)}` : '';
  switch (method) {
    case 'DELETE':
      return { does: `Envia DELETE${to}.`, may: 'Pode apagar dados no servidor, sem como desfazer daqui.' };
    case 'PUT':
      return { does: `Envia PUT${to}.`, may: 'Pode sobrescrever dados no servidor.' };
    case 'PATCH':
      return { does: `Envia PATCH${to}.`, may: 'Pode alterar dados no servidor.' };
    default:
      return { does: `Envia uma requisição HTTP${to} com um método que não dá para ler.`, may: 'Pode apagar ou sobrescrever dados no servidor.' };
  }
}

const KILL_PROGRAMS: ReadonlySet<string> = new Set(['kill', 'pkill', 'killall', 'taskkill', 'stop-process', 'spps', 'tskill', 'xkill']);
const MOVE_PROGRAMS: ReadonlySet<string> = new Set(['mv', 'move', 'move-item', 'mi', 'ren', 'rename', 'rename-item', 'rni']);
const COPY_PROGRAMS: ReadonlySet<string> = new Set(['cp', 'copy', 'copy-item', 'cpi', 'xcopy', 'robocopy', 'rsync', 'scp']);

function describeCommand(c: SimpleCommand): RiskText | undefined {
  const program = programOf(c);
  const args = c.words.slice(1);
  if (RM_PROGRAMS.has(program)) return removal(program, args);
  if (program === 'git') return git(args);
  if (NET_PROGRAMS.has(program)) return network(program, args);
  if (KILL_PROGRAMS.has(program)) return { does: `Encerra processos (${name(program)}).`, may: 'O trabalho não salvo nesses programas se perde.' };
  if (MOVE_PROGRAMS.has(program) || COPY_PROGRAMS.has(program)) {
    const paths = targets(args);
    const verb = MOVE_PROGRAMS.has(program) ? 'Move ou renomeia' : 'Copia';
    const what = paths.length >= 2 ? `${code(paths[0]!)} para ${code(paths[paths.length - 1]!)}` : 'arquivos';
    return { does: `${verb} ${what}, sobrescrevendo o destino se ele já existir.`, may: 'O arquivo que estava no destino se perde.' };
  }
  return undefined;
}

/** `> file` / `>> file` of the first command that has one that is not a null device. */
function redirectText(commands: readonly SimpleCommand[]): RiskText | undefined {
  for (const c of commands) {
    for (const r of c.redirects) {
      if (r.op !== '>' && r.op !== '>>') continue;
      const t = r.target.toLowerCase();
      if (t === '/dev/null' || t === '$null' || t === 'nul' || t === 'nul:') continue;
      return r.op === '>'
        ? { does: `Grava em ${code(r.target)}, apagando o que já estiver lá.`, may: 'O conteúdo anterior do arquivo se perde.' }
        : { does: `Acrescenta texto ao final de ${code(r.target)}.`, may: 'Altera um arquivo que já existe.' };
    }
  }
  return undefined;
}

/**
 * The two sentences for a command line the classifier does not call safe; undefined for a safe one. A line that is
 * destructive for a reason without a template of its own gets the classifier's fixed reason text.
 */
export function describeRisk(line: string): RiskText | undefined {
  const inspection = inspectCommand(line);
  const v = inspection.verdict;
  if (v.kind === 'safe') return undefined;
  if (v.kind === 'unparseable') {
    return {
      does: sentence(`Comando que o Jarbas não consegue analisar por inteiro (${name(v.reason)}).`),
      may: 'Pode apagar ou sobrescrever dados sem aviso.',
    };
  }
  const found: RiskText[] = [];
  for (const c of inspection.commands) {
    const t = describeCommand(c);
    if (t) found.push(t);
  }
  const first = found[0] ?? redirectText(inspection.commands);
  if (first) {
    const extra = found.length > 1 ? ` (e mais ${found.length - 1} ${found.length === 2 ? 'ação' : 'ações'} no mesmo comando)` : '';
    return { does: sentence(first.does + extra), may: sentence(first.may) };
  }
  if (v.reasons.some((r) => r.startsWith('SQL destrutivo'))) {
    return { does: 'Contém SQL que apaga dados (DROP, TRUNCATE ou DELETE FROM).', may: 'Tabelas e registros apagados não voltam sem backup.' };
  }
  return {
    does: sentence(`Comando classificado como destrutivo: ${name(v.reasons[0] ?? 'altera ou apaga dados')}.`),
    may: 'Pode apagar ou sobrescrever dados sem como desfazer.',
  };
}

/**
 * The same reading as `describeRisk`, to be said aloud: a fixed phrase that completes "quer …" and takes no name, path,
 * host or branch from the command. Undefined for a safe line.
 */
export function spokenRisk(line: string): string | undefined {
  const inspection = inspectCommand(line);
  const v = inspection.verdict;
  if (v.kind === 'safe') return undefined;
  if (v.kind === 'unparseable') return 'rodar um comando que não consigo analisar';
  for (const c of inspection.commands) {
    const program = programOf(c);
    // a harmless part of a risky line (`git commit && npm publish`) is not what gets named
    if (describeCommand(c) === undefined || inspectCommand(c.words.map((w) => w.bare).join(' ')).verdict.kind === 'safe') continue;
    if (RM_PROGRAMS.has(program)) return 'apagar arquivos ou pastas, sem lixeira';
    if (program === 'git') return 'rodar um comando do git que apaga ou reescreve dados';
    if (NET_PROGRAMS.has(program)) return 'mandar um pedido que altera ou apaga dados num servidor';
    if (KILL_PROGRAMS.has(program)) return 'encerrar programas';
    return 'mover ou copiar arquivos por cima de outros';
  }
  if (redirectText(inspection.commands)) return 'gravar em um arquivo que pode já existir';
  if (v.reasons.some((r) => r.startsWith('SQL destrutivo'))) return 'rodar um comando que apaga dados do banco';
  if (inspection.commands.some((c) => spokenAction(c) === 'publicar um pacote')) return 'publicar um pacote';
  return 'rodar um comando destrutivo';
}

/** Highest impact first: the first of these that any command of the line does is what gets said. */
const SPOKEN_ACTIONS = [
  'enviar código para o servidor do git',
  'publicar um pacote',
  'instalar pacotes',
  'acessar a internet',
  'rodar um programa',
  'rodar um script do projeto',
  'fazer um commit',
  'rodar os testes',
] as const;
type SpokenAction = (typeof SPOKEN_ACTIONS)[number];

const PMS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INSTALLERS: ReadonlySet<string> = new Set([...PMS, 'pip', 'pip3', 'pipx', 'uv', 'cargo', 'gem', 'winget', 'choco', 'scoop', 'apt', 'apt-get', 'brew']);
const INSTALL_SUBS: ReadonlySet<string> = new Set(['install', 'i', 'add', 'ci', 'update', 'upgrade', 'up']);
const WEB_PROGRAMS: ReadonlySet<string> = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'http', 'ssh', 'scp', 'ftp', 'sftp']);
const GIT_WEB: ReadonlySet<string> = new Set(['clone', 'fetch', 'pull', 'ls-remote', 'remote', 'submodule']);
const RUNNERS: ReadonlySet<string> = new Set(['node', 'nodejs', 'deno', 'python', 'python3', 'py', 'ruby', 'perl', 'php', 'lua', 'npx', 'bunx', 'pnpx', 'tsx', 'ts-node', 'bash', 'sh', 'zsh', 'cmd', 'powershell', 'pwsh', 'make', 'wsl']);
const PM_RUNNERS: ReadonlySet<string> = new Set(['exec', 'dlx', 'x', 'create', 'start', 'node']);
const TEST_TOOLS: ReadonlySet<string> = new Set(['vitest', 'jest', 'pytest', 'mocha']);

function spokenAction(c: SimpleCommand): SpokenAction | undefined {
  const program = programOf(c);
  const args = c.words.slice(1).map((w) => w.bare.toLowerCase());
  if (program === 'git') {
    // the subcommand, past options and their values (`git -C dir push`)
    const sub = args.find((a) => a === 'push' || a === 'commit' || GIT_WEB.has(a));
    if (sub === 'push') return 'enviar código para o servidor do git';
    if (sub === 'commit') return 'fazer um commit';
    return sub === undefined ? undefined : 'acessar a internet';
  }
  const positional = args.filter((a) => !a.startsWith('-'));
  const [first, second] = positional;
  if ((PMS.has(program) || program === 'cargo') && first === 'publish') return 'publicar um pacote';
  if (INSTALLERS.has(program) && first !== undefined && INSTALL_SUBS.has(first)) return 'instalar pacotes';
  if (WEB_PROGRAMS.has(program)) return 'acessar a internet';
  if (PMS.has(program)) {
    if (first === undefined) return undefined;
    if (PM_RUNNERS.has(first)) return 'rodar um programa';
    const script = first === 'run' ? second : first;
    if (script === undefined) return undefined;
    if (script === 'test' || script.startsWith('test:')) return 'rodar os testes';
    return first === 'run' || script === 'build' || script === 'lint' || script === 'typecheck' ? 'rodar um script do projeto' : undefined;
  }
  if (RUNNERS.has(program)) return 'rodar um programa';
  if (TEST_TOOLS.has(program) || ((program === 'cargo' || program === 'go') && first === 'test')) return 'rodar os testes';
  return undefined;
}

/**
 * What a command line does, to be said after "quer": a fixed phrase chosen by the inspected programs and subcommands,
 * never any text of the line.
 */
export function spokenCommand(line: string): string {
  const all = inspectCommand(line).commands;
  const text = (c: SimpleCommand): string => c.words.map((w) => w.bare).join(' ');
  // the inspector also lists what a runner or wrapper may run (`pnpm test` → `test`): that is not another command
  const commands = all.filter((c, i) => !all.slice(0, i).some((p) => text(p).endsWith(` ${text(c)}`)));
  const found = new Set(commands.map(spokenAction));
  const said = SPOKEN_ACTIONS.find((a) => found.has(a)) ?? 'rodar um comando que está no cartão';
  return commands.length > 1 ? `${said} e mais comandos` : said;
}
