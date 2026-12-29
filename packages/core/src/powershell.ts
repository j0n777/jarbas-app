import path from 'node:path';
import { inspectCommand } from './destructive';
import { pathLockFor } from './permission-gate';
import { describeRisk } from './risk-text';
import { safeCut } from './text';

/*
 * The classifier for the ONE PowerShell line the brain's `executar_comando` runs (the shared lexer in destructive.ts
 * reads bash, cmd and PowerShell at once and gives up on most real PowerShell: `(Get-PSDrive C).Free / 1GB` was
 * "unparseable"). This one is a strict allow-list parser for PowerShell only:
 *  - one pipeline: `|` yes; `;`, `&&`, `||`, `&`, backtick, `$( )`, here-strings, assignments, methods, indexing, .NET
 *    calls (only `[math]::Round`-style and primitive casts), variables other than `$_`, `$true`… are refused;
 *  - script blocks `{ }` only as the argument of Where-Object, ForEach-Object, Select-Object… and their body is parsed
 *    as a pipeline too, so `% { iex $_ }` and `% { Remove-Item $_ }` are judged by what they run;
 *  - every command is looked up: read-only ones are `safe`, opening things and writing inside the user's folders are
 *    `normal` (a card the user may answer "confirmo N"), what the user must click (`risky`, `unparseable`) is anything
 *    that deletes, changes the system, runs text as code, goes out to the network with data, or that this file cannot
 *    read to the end. A command it does not know is judged by the old classifier: `legacy` (as before) or refused.
 * Nothing here runs, reads a file or touches the machine except the path locks (realpath of the words).
 */

export type PsClass = 'safe' | 'normal' | 'legacy' | 'risky' | 'unparseable';

export interface PsVerdict {
  readonly cls: PsClass;
  /** Fixed PT-BR reasons (never text of the command beyond a cmdlet name), at most 8. Empty for safe, normal and legacy. */
  readonly reasons: readonly string[];
  /** What a `normal` change does that deserves a warning on the card ("fecha o programa sem salvar"). */
  readonly note?: string;
  /** A `normal` change no autonomy level frees: always the card. */
  readonly cardAlways?: boolean;
  /** The two sentences of the card for `risky` and `unparseable` lines. */
  readonly does?: string;
  readonly may?: string;
}

export interface PsScope {
  /** The user's home: the writes the Jarbas may ask about stay inside it. */
  home: string;
  /** Where relative paths start (the folder the command runs in). */
  cwd: string;
  /** The Jarbas data paths: never read or written. */
  protectedPaths: readonly string[];
}

// ── limits and tables ───────────────────────────────────────────────────────────────────────────────────────────

const MAX_DEPTH = 4;
const MAX_ELEMENTS = 8;
const MAX_REASONS = 8;
const w32 = path.win32;

class Reject extends Error {}
const rej = (reason: string): never => {
  throw new Reject(reason);
};

const OPS: ReadonlySet<string> = new Set([
  'eq', 'ne', 'gt', 'ge', 'lt', 'le', 'like', 'notlike', 'match', 'notmatch', 'contains', 'notcontains', 'in', 'notin',
  'and', 'or', 'not', 'xor', 'replace', 'split', 'join', 'f', 'ceq', 'cne', 'cgt', 'cge', 'clt', 'cle', 'clike', 'cmatch',
]);
const CASTS: ReadonlySet<string> = new Set(['int', 'long', 'double', 'decimal', 'single', 'string', 'bool', 'byte', 'int32', 'int64', 'uint32', 'uint64']);
const MATH_FNS: ReadonlySet<string> = new Set(['round', 'floor', 'ceiling', 'abs', 'min', 'max', 'sqrt', 'pow', 'truncate']);
const PLAIN_VARS: ReadonlySet<string> = new Set(['_', 'true', 'false', 'null', 'psversiontable']);
/** `$env:NAME` that may be read; the first group may be followed by a path (`$env:USERPROFILE\Desktop`). */
const ENV_PATH: ReadonlySet<string> = new Set(['env:userprofile', 'env:temp', 'env:tmp', 'env:appdata', 'env:localappdata']);
const ENV_PLAIN: ReadonlySet<string> = new Set(['env:username', 'env:computername', 'env:os', 'env:processor_architecture', 'env:number_of_processors', 'env:userdomain']);
const HASH_KEYS: ReadonlySet<string> = new Set(['n', 'name', 'l', 'label', 'e', 'expression', 'width', 'align', 'descending', 'ascending', 'f', 'formatstring']);
/** Cmdlets that take a `{ script block }` or a `@{ calculated property }`. */
const BLOCK_OK: ReadonlySet<string> = new Set(['where-object', 'foreach-object', 'select-object', 'sort-object', 'group-object', 'format-table', 'format-list', 'format-wide']);
const WORD_CHAR = /[\p{L}\p{N}\p{M}_.\\/:~*?%+#@-]/u;
const NUMBER = /^[-+]?\d+(\.\d+)?(kb|mb|gb|tb|pb)?$/i;
const DELIMS = new Set([' ', '\t', '|', ',', ')', '}']);

/** PowerShell aliases (and the cmd-style names a shell session would use) of the commands judged below. */
const ALIASES: Readonly<Record<string, string>> = {
  gci: 'get-childitem', ls: 'get-childitem', dir: 'get-childitem', gc: 'get-content', cat: 'get-content', type: 'get-content', gi: 'get-item',
  gp: 'get-itemproperty', gpv: 'get-itempropertyvalue', gps: 'get-process', ps: 'get-process', gsv: 'get-service', gdr: 'get-psdrive',
  gcm: 'get-command', gm: 'get-member', gl: 'get-location', pwd: 'get-location', gal: 'get-alias', gcim: 'get-ciminstance', gwmi: 'get-wmiobject',
  gtz: 'get-timezone', gin: 'get-computerinfo', gcb: 'get-clipboard', scb: 'set-clipboard', measure: 'measure-object', select: 'select-object',
  sort: 'sort-object', where: 'where-object', '?': 'where-object', foreach: 'foreach-object', '%': 'foreach-object', group: 'group-object',
  ft: 'format-table', fl: 'format-list', fw: 'format-wide', echo: 'write-output', write: 'write-output', ac: 'add-content', ni: 'new-item',
  cpi: 'copy-item', copy: 'copy-item', cp: 'copy-item', mi: 'move-item', move: 'move-item', mv: 'move-item', rni: 'rename-item', ren: 'rename-item',
  ri: 'remove-item', rm: 'remove-item', rmdir: 'remove-item', del: 'remove-item', erase: 'remove-item', rd: 'remove-item', kill: 'stop-process',
  spps: 'stop-process', start: 'start-process', saps: 'start-process', iex: 'invoke-expression', iwr: 'invoke-webrequest', wget: 'invoke-webrequest',
  mkdir: 'new-item', md: 'new-item', curl: 'invoke-webrequest', irm: 'invoke-restmethod', icm: 'invoke-command', ii: 'invoke-item', sl: 'set-location', cd: 'set-location', chdir: 'set-location',
  clc: 'clear-content', cli: 'clear-item', clp: 'clear-itemproperty', sp: 'set-itemproperty', si: 'set-item', rp: 'remove-itemproperty', cls: 'clear-host',
  clear: 'clear-host', sleep: 'start-sleep', tee: 'tee-object',
};

type Role = 'path' | 'src' | 'dest' | 'data';

const SAFE_PLAIN: ReadonlySet<string> = new Set([
  'get-psdrive', 'get-volume', 'get-disk', 'get-partition', 'get-physicaldisk', 'get-process', 'get-service', 'get-date', 'get-computerinfo',
  'get-netipaddress', 'get-netipconfiguration', 'get-netadapter', 'get-nettcpconnection', 'get-netroute', 'get-dnsclientserveraddress', 'get-timezone',
  'get-uptime', 'get-host', 'get-location', 'get-culture', 'get-hotfix', 'get-command', 'get-alias', 'get-member', 'get-random', 'get-unique',
  'measure-object', 'select-object', 'where-object', 'sort-object', 'group-object', 'foreach-object', 'format-table', 'format-list', 'format-wide',
  'out-string', 'out-host', 'out-null', 'convertto-json', 'convertto-csv', 'write-output', 'write-host', 'get-help', 'split-path', 'join-path',
  'test-connection', 'test-netconnection', 'resolve-dnsname', 'start-sleep', 'clear-host', 'new-guid', 'new-timespan',
]);
/** Cmdlets whose path arguments are read: positional roles; every positional beyond the list is judged as a path too. */
const READ_PATHS: Readonly<Record<string, readonly Role[]>> = {
  'get-childitem': ['path'],
  'get-content': ['path'],
  'get-item': ['path'],
  'get-itemproperty': ['path'],
  'get-itempropertyvalue': ['path'],
  'test-path': ['path'],
  'resolve-path': ['path'],
  'get-filehash': ['path'],
  'get-acl': ['path'],
  'select-string': ['data', 'path'],
};
/** The ones that read what is INSIDE the files: without an explicit path (fed by a listing) or with a wildcard they ask. */
const CONTENT_READERS: ReadonlySet<string> = new Set(['get-content', 'select-string', 'get-filehash']);
/** Cmdlets that write inside the user's folders: positional roles. */
const WRITE_PATHS: Readonly<Record<string, readonly Role[]>> = {
  'new-item': ['dest', 'data'],
  'copy-item': ['src', 'dest'],
  'move-item': ['dest', 'dest'],
  'rename-item': ['dest', 'data'],
  'set-content': ['dest'],
  'add-content': ['dest'],
  'out-file': ['dest'],
};
const PATH_PARAMS = ['path', 'literalpath', 'pspath', 'filepath', 'destination'];
const DATA_PARAMS = [
  'value', 'newname', 'itemtype', 'encoding', 'filter', 'include', 'exclude', 'tail', 'totalcount', 'head', 'depth', 'pattern', 'stream', 'readcount',
  'algorithm', 'first', 'last', 'skip', 'count', 'width', 'property', 'expandproperty', 'inputobject', 'type',
];
/** The parameters Set-Content, New-Item, Copy-Item… may carry here; any other one is not judged (it could hold a path). */
const WRITE_PARAMS = [
  'path', 'literalpath', 'pspath', 'filepath', 'destination', 'name', 'value', 'newname', 'itemtype', 'encoding', 'force', 'recurse', 'passthru', 'nonewline',
  'whatif', 'confirm', 'append', 'noclobber', 'container', 'filter', 'include', 'exclude', 'stream', 'width', 'inputobject',
];
/** Never accepted on a command the classifier frees or asks about by voice: remote machines, other identities, jobs, variables. */
const DENY_PARAMS = ['computername', 'cimsession', 'session', 'credential', 'asjob', 'outvariable', 'errorvariable', 'informationvariable', 'warningvariable', 'outbuffer', 'throttlelimit', 'authentication', 'impersonation', 'usessl'];
const NET_CMDLETS: ReadonlySet<string> = new Set(['test-connection', 'test-netconnection', 'resolve-dnsname']);
const CIM_OK: ReadonlySet<string> = new Set([
  'win32_logicaldisk', 'win32_operatingsystem', 'win32_processor', 'win32_computersystem', 'win32_bios', 'win32_videocontroller', 'win32_physicalmemory',
  'win32_diskdrive', 'win32_battery', 'win32_networkadapterconfiguration', 'win32_baseboard', 'win32_volume',
]);
const CRITICAL_PROCESSES: ReadonlySet<string> = new Set([
  'system', 'idle', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'svchost', 'explorer', 'dwm', 'fontdrvhost', 'msmpeng', 'securityhealthservice',
  'jarbas', 'jarbasd',
]);
const SHELL_NAMES: ReadonlySet<string> = new Set([
  'cmd', 'powershell', 'pwsh', 'powershell_ise', 'wscript', 'cscript', 'mshta', 'rundll32', 'regsvr32', 'msiexec', 'certutil', 'bitsadmin', 'reg', 'regedit',
  'schtasks', 'sc', 'net', 'net1', 'wmic', 'wsl', 'bash', 'sh', 'python', 'python3', 'pythonw', 'py', 'node', 'msbuild', 'installutil', 'cmstp', 'odbcconf',
  'forfiles', 'pcalua', 'diskpart', 'format', 'cipher', 'vssadmin', 'bcdedit', 'shutdown', 'taskkill', 'curl', 'wget', 'ssh', 'scp', 'ftp', 'tftp', 'telnet',
  'attrib', 'takeown', 'icacls', 'robocopy', 'xcopy', 'fsutil', 'netsh', 'powercfg', 'sfc', 'dism', 'msg', 'tskill', 'wevtutil', 'compact', 'mklink', 'cacls', 'subst', 'setx',
]);
const GUI_APPS: ReadonlySet<string> = new Set(['notepad', 'calc', 'mspaint', 'taskmgr', 'snippingtool', 'winver', 'charmap', 'magnify', 'osk', 'write', 'wordpad']);
/** Programs that may get an `-ArgumentList` (a link or a file to open). */
const OPENERS: ReadonlySet<string> = new Set(['notepad', 'chrome', 'msedge', 'firefox', 'brave', 'opera', 'explorer', 'calc', 'mspaint', 'wordpad', 'code', 'spotify', 'vlc']);
const DOC_EXT: ReadonlySet<string> = new Set([
  'pdf', 'txt', 'md', 'csv', 'docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'odt', 'ods', 'rtf', 'png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'mp3', 'mp4',
  'wav', 'flac', 'mkv', 'avi', 'mov', 'webm', 'm4a', 'json', 'log', 'html', 'htm', 'epub',
]);
/** Writing one of these in the user's folders is a way to run code later: the user clicks. */
const EXEC_EXT: ReadonlySet<string> = new Set(['exe', 'dll', 'bat', 'cmd', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'msi', 'lnk', 'scr', 'com', 'reg', 'hta', 'jar', 'cpl', 'url', 'pif', 'sys']);
const URL_OK = /^https?:\/\/[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]+$/;
const SHELL_FOLDER = /^shell:[A-Za-z0-9 ._\\{}!-]+$/i;

const RISKY_VERB_TEXT: Readonly<Record<string, string>> = {
  remove: 'apaga arquivos, itens ou configurações',
  clear: 'apaga conteúdo',
  format: 'formata ou apaga discos',
  stop: 'encerra serviços, programas ou a máquina',
  restart: 'reinicia serviços ou a máquina',
  start: 'inicia serviços ou tarefas',
  disable: 'desliga recursos do sistema',
  enable: 'liga recursos do sistema',
  uninstall: 'desinstala programas',
  install: 'instala programas',
  set: 'altera configurações do sistema',
  new: 'cria itens do sistema (serviços, usuários, tarefas, objetos)',
  add: 'altera o sistema',
  update: 'altera o sistema',
  reset: 'redefine configurações',
  register: 'registra tarefas ou serviços',
  unregister: 'remove tarefas ou serviços',
  import: 'carrega código ou configurações',
  export: 'grava arquivos de exportação',
  invoke: 'executa código ou comandos',
  grant: 'muda permissões',
  revoke: 'muda permissões',
  block: 'muda regras de rede ou permissões',
  deny: 'muda permissões',
  move: 'move itens do sistema',
  rename: 'renomeia itens do sistema',
  copy: 'copia itens do sistema',
  out: 'grava arquivos',
  send: 'envia dados',
  connect: 'abre conexões',
  enter: 'abre uma sessão remota',
  suspend: 'suspende o sistema',
  checkpoint: 'altera o sistema',
  mount: 'monta discos',
  dismount: 'desmonta discos',
  repair: 'altera o sistema',
  optimize: 'altera discos',
  expand: 'extrai arquivos',
  compress: 'cria arquivos compactados',
  save: 'grava arquivos',
  publish: 'envia dados',
  push: 'envia dados',
};
const NATIVE: ReadonlySet<string> = new Set(['ipconfig', 'whoami', 'hostname', 'systeminfo', 'tasklist', 'getmac', 'nslookup', 'ping', 'netstat', 'arp', 'driverquery']);

// ── parsing ─────────────────────────────────────────────────────────────────────────────────────────────────────

interface Tok {
  readonly t: 'param' | 'val';
  /** Param name without `-` (lower case) or the value as written (strings unquoted). */
  readonly text: string;
  readonly kind: 'word' | 'str' | 'num' | 'var' | 'sub' | 'block' | 'hash' | 'arr' | 'name';
  readonly comma: boolean;
}
interface Cmd {
  /** Lower case name as typed (alias or cmdlet); `<expr>` for an expression element. */
  readonly name: string;
  readonly toks: Tok[];
  readonly redirects: string[];
  readonly text: string;
}
interface Parsed {
  readonly cmds: Cmd[];
  readonly pipelines: Cmd[][];
}

function parseLine(s: string): Parsed {
  let i = 0;
  let depth = 0;
  const cmds: Cmd[] = [];
  const pipelines: Cmd[][] = [];
  const ws = (): void => {
    while (s[i] === ' ' || s[i] === '\t') i++;
  };
  const isWord = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}\p{M}_]/u.test(c);
  const expect = (c: string): void => {
    if (s[i] !== c) rej(`faltou ${c}`);
    i++;
  };
  const endOk = (): void => {
    const c = s[i];
    if (c !== undefined && !DELIMS.has(c)) rej('texto grudado depois de um valor (o PowerShell separa em dois argumentos)');
  };

  const str = (): string => {
    const q = s[i]!;
    i++;
    let out = '';
    for (;;) {
      const c = s[i];
      if (c === undefined) return rej('texto entre aspas sem fim');
      if (c === q) {
        if (s[i + 1] === q) {
          out += q;
          i += 2;
          continue;
        }
        i++;
        break;
      }
      if (q === '"' && c === '$' && /^\$(env:(userprofile|temp|tmp|appdata|localappdata)|home)(?![A-Za-z0-9_:])/i.test(s.slice(i))) {
        // the user's folders may be spelled in a double-quoted path ("$env:USERPROFILE\Desktop"); judgePath expands them
        out += c;
        i++;
        continue;
      }
      if (q === '"' && (c === '$' || c === '`')) rej('texto entre aspas duplas com $ ou crase (o PowerShell expande)');
      out += c;
      i++;
    }
    endOkOrOperator();
    return out;
  };
  // after a string an operator, a member or a delimiter may follow, not more text
  const endOkOrOperator = (): void => {
    const c = s[i];
    if (c !== undefined && isWord(c)) rej('aspas seguidas de texto (o PowerShell separa em dois argumentos)');
  };
  const num = (): string => {
    const m = /^\d+(\.\d+)?(kb|mb|gb|tb|pb)?/i.exec(s.slice(i));
    if (!m) return rej('número ilegível');
    i += m[0].length;
    if (isWord(s[i]) || s[i] === '.') rej('número seguido de texto');
    return m[0];
  };
  const members = (): void => {
    while (s[i] === '.' && /[A-Za-z_]/.test(s[i + 1] ?? '')) {
      i++;
      while (/[A-Za-z0-9_]/.test(s[i] ?? '')) i++;
      if (s[i] === '(') rej('chamada de método (o Jarbas só lê propriedades)');
      if (s[i] === '[') rej('índice [ ] depois de um valor');
    }
    if (s[i] === '.' || (s[i] === ':' && s[i + 1] === ':')) rej('acesso dinâmico a membro ou chamada .NET');
    if (s[i] === '[') rej('índice [ ] depois de um valor');
  };
  const variable = (argMode: boolean): { text: string; pathLike: boolean } => {
    const start = i;
    i++;
    if (s[i] === '(' || s[i] === '{') rej('subexpressão $( ) ou variável com chaves');
    const m = /^[A-Za-z_][A-Za-z0-9_]*(:[A-Za-z_][A-Za-z0-9_]*)?/.exec(s.slice(i));
    if (!m) return rej('variável ilegível');
    const name = m[0].toLowerCase();
    i += m[0].length;
    let pathLike = false;
    if (name === 'home' || ENV_PATH.has(name)) pathLike = true;
    else if (!PLAIN_VARS.has(name) && !ENV_PLAIN.has(name)) rej(`variável não aceita ($${m[0]})`);
    if (pathLike && argMode) while (i < s.length && WORD_CHAR.test(s[i]!)) i++;
    if (!pathLike) members();
    return { text: s.slice(start, i), pathLike };
  };
  const bracket = (): void => {
    const j = s.indexOf(']', i);
    if (j < 0) rej('colchete sem fim');
    const type = s.slice(i + 1, j).trim().toLowerCase();
    i = j + 1;
    if (CASTS.has(type)) return;
    if (type === 'math' && s.startsWith('::', i)) {
      i += 2;
      const m = /^[A-Za-z]+/.exec(s.slice(i));
      if (!m || !MATH_FNS.has(m[0].toLowerCase())) rej('método de [math] não aceito');
      i += m![0].length;
      expect('(');
      expr(')');
      expect(')');
      return;
    }
    rej('tipo ou chamada .NET que o Jarbas não analisa');
  };

  function expr(closer: string | undefined): Cmd {
    const start = i;
    for (;;) {
      ws();
      const c = s[i];
      if (c === undefined || c === '|' || c === closer) break;
      if (c === '$') variable(false);
      else if (c === '(') {
        i++;
        pipeline(')');
        expect(')');
        members();
      } else if (c === "'" || c === '"') str();
      else if (c >= '0' && c <= '9') num();
      else if (c === '[') bracket();
      else if (c === '@' && s[i + 1] === '(') {
        i += 2;
        pipeline(')');
        expect(')');
      } else if (c === ',' || c === '+' || c === '*' || c === '/' || c === '%' || c === '!') i++;
      else if (c === '-') {
        const n = s[i + 1] ?? '';
        if (/[0-9$(]/.test(n)) i++;
        else {
          const m = /^-([A-Za-z]+)/.exec(s.slice(i));
          if (!m || !OPS.has(m[1]!.toLowerCase())) rej('operador não aceito');
          i += m![0].length;
          if (isWord(s[i])) rej('operador ilegível');
        }
      } else rej(`caractere não aceito numa expressão (${c})`);
    }
    return { name: '<expr>', toks: [], redirects: [], text: s.slice(start, i) };
  }

  const bare = (): string => {
    const start = i;
    if (s[i] === '#') rej('comentário no meio da linha');
    while (i < s.length && WORD_CHAR.test(s[i]!)) i++;
    if (i === start) return rej(`caractere não aceito (${s[i] ?? 'fim'})`);
    endOk();
    return s.slice(start, i);
  };

  const value = (cmdName: string, comma: boolean): Tok => {
    const c = s[i]!;
    if (c === "'" || c === '"') return { t: 'val', text: str(), kind: 'str', comma };
    if (c === '$') {
      const v = variable(true);
      endOk();
      return { t: 'val', text: v.text, kind: v.pathLike ? 'word' : 'var', comma };
    }
    if (c === '(') {
      const start = i;
      i++;
      pipeline(')');
      expect(')');
      members();
      return { t: 'val', text: s.slice(start, i), kind: 'sub', comma };
    }
    if (c === '@' && s[i + 1] === '(') {
      const start = i;
      i += 2;
      pipeline(')');
      expect(')');
      return { t: 'val', text: s.slice(start, i), kind: 'arr', comma };
    }
    if (c === '@' && s[i + 1] === '{') {
      if (!BLOCK_OK.has(cmdName)) rej('tabela de propriedades @{ } fora de Select-Object, Format-Table e parecidos');
      const start = i;
      i += 2;
      hashtable();
      return { t: 'val', text: s.slice(start, i), kind: 'hash', comma };
    }
    if (c === '@') return rej('@ (here-string ou splatting)');
    if (c === '{') {
      if (!BLOCK_OK.has(cmdName)) rej('bloco { } fora de Where-Object, ForEach-Object, Select-Object e parecidos');
      const start = i;
      i++;
      pipeline('}');
      expect('}');
      return { t: 'val', text: s.slice(start, i), kind: 'block', comma };
    }
    if (c === '[') return rej('colchete no argumento');
    const text = bare();
    return { t: 'val', text, kind: NUMBER.test(text) ? 'num' : 'word', comma };
  };

  function hashtable(): void {
    for (;;) {
      ws();
      if (s[i] === '}') {
        i++;
        return;
      }
      const m = /^[A-Za-z]+/.exec(s.slice(i));
      if (!m || !HASH_KEYS.has(m[0].toLowerCase())) rej('chave não aceita na tabela @{ }');
      i += m![0].length;
      ws();
      expect('=');
      ws();
      const c = s[i];
      if (c === '{') {
        i++;
        pipeline('}');
        expect('}');
      } else if (c === "'" || c === '"') str();
      else if (c === '$') variable(false);
      else if (c !== undefined && /[0-9-]/.test(c)) num();
      else rej('valor não aceito na tabela @{ }');
      ws();
      if (s[i] === ';') i++;
      else if (s[i] !== '}') rej('tabela @{ } mal formada');
    }
  }

  function command(closer: string | undefined): Cmd {
    const start = i;
    const nm = /^(?:[A-Za-z][A-Za-z0-9_-]*(?:\.exe)?|[%?])/.exec(s.slice(i));
    if (!nm) return rej('nome de comando não aceito (caminho, & ou ponto)');
    i += nm[0].length;
    if (s[i] === ';') rej('vários comandos na mesma linha (;)');
    if (s[i] !== undefined && !DELIMS.has(s[i]!) && s[i] !== closer) rej('texto grudado no nome do comando');
    const name = nm[0].toLowerCase();
    const cn = canon(name);
    const toks: Tok[] = [];
    const redirects: string[] = [];
    let comma = false;
    for (;;) {
      ws();
      const c = s[i];
      if (c === undefined || c === '|' || c === closer) break;
      if (c === ';') rej('vários comandos na mesma linha (;)');
      if (c === '&') rej('& ou && (operador de chamada ou encadeamento)');
      if (c === '<') rej('redirecionamento de entrada');
      if (c === '`') rej('crase (escape do PowerShell)');
      if (c === ',') {
        comma = true;
        i++;
        continue;
      }
      const rd = /^([0-9*])?>>?(&[12])?/.exec(s.slice(i));
      if (rd && (c === '>' || c === '*' || (c >= '0' && c <= '9'))) {
        i += rd[0].length;
        if (rd[2] === undefined) {
          ws();
          const t = value(cn, false);
          if (t.kind !== 'sub' && t.text.toLowerCase() !== '$null' && t.text.toLowerCase() !== '$false') redirects.push(t.text);
          else if (t.kind === 'sub') rej('destino do redirecionamento calculado');
        }
        comma = false;
        continue;
      }
      if (c === '-' && /[A-Za-z]/.test(s[i + 1] ?? '')) {
        const pm = /^-([A-Za-z][A-Za-z0-9]*)/.exec(s.slice(i))!;
        i += pm[0].length;
        toks.push({ t: 'param', text: pm[1]!.toLowerCase(), kind: 'name', comma: false });
        if (s[i] === ':') {
          i++;
          toks.push(value(cn, false));
        } else if (s[i] !== undefined && !DELIMS.has(s[i]!) && s[i] !== closer) rej('texto grudado no parâmetro');
        comma = false;
        continue;
      }
      toks.push(value(cn, comma));
      comma = false;
    }
    const text = s.slice(start, i).trim();
    const cmd: Cmd = { name, toks, redirects, text };
    cmds.push(cmd);
    return cmd;
  }

  function element(closer: string | undefined): Cmd {
    ws();
    const c = s[i];
    if (c === undefined || c === '|' || c === closer) return rej('comando vazio');
    if (c === '$' || c === '(' || c === "'" || c === '"' || c === '[' || c === '@' || (c >= '0' && c <= '9')) return expr(closer);
    if (/[A-Za-z%?]/.test(c)) return command(closer);
    return rej(`começo de comando não aceito (${c})`);
  }

  function pipeline(closer: string | undefined): void {
    if (++depth > MAX_DEPTH) rej('aninhamento demais');
    const els: Cmd[] = [];
    for (;;) {
      if (els.length >= MAX_ELEMENTS) rej('pipeline longo demais');
      els.push(element(closer));
      ws();
      const c = s[i];
      if (c === '|') {
        if (s[i + 1] === '|') rej('|| (encadeamento)');
        i++;
        continue;
      }
      if (c === undefined || c === closer) break;
      rej(`caractere não aceito (${c})`);
    }
    pipelines.push(els);
    depth--;
  }

  pipeline(undefined);
  if (i < s.length) rej('texto depois do fim do comando');
  return { cmds, pipelines };
}

const canon = (name: string): string => {
  const n = name.endsWith('.exe') ? name.slice(0, -4) : name;
  return ALIASES[n] ?? n;
};

// ── judging ─────────────────────────────────────────────────────────────────────────────────────────────────────

interface Part {
  readonly cls: PsClass;
  readonly reason?: string;
  readonly note?: string;
  readonly cardAlways?: boolean;
}
const SAFE: Part = { cls: 'safe' };
const risky = (reason: string): Part => ({ cls: 'risky', reason });
const normal = (reason: string, extra: Partial<Part> = {}): Part => ({ cls: 'normal', reason, ...extra });

/** Lower-case canonical parameter match: `-Pa` is a prefix of `Path`. */
const prefixOf = (p: string, names: readonly string[]): boolean => p.length > 0 && names.some((n) => n.startsWith(p));
const valsOf = (c: Cmd): Tok[] => c.toks.filter((t) => t.t === 'val');

interface PathRef {
  readonly raw: string;
  readonly role: Role;
}

/** The path words of a cmdlet that reads or writes files: by parameter, or by position (`positions`). */
function pathRefs(c: Cmd, positions: readonly Role[], mode: 'read' | 'write'): PathRef[] {
  const out: PathRef[] = [];
  let pending: Role | 'skip' | undefined;
  let pos = 0;
  let lastRole: Role | 'skip' = 'skip';
  for (const t of c.toks) {
    if (t.t === 'param') {
      if (prefixOf(t.text, ['destination'])) pending = 'dest';
      else if (prefixOf(t.text, PATH_PARAMS)) pending = positions.includes('src') ? 'src' : (positions[0] ?? 'path');
      else if (mode === 'write' && prefixOf(t.text, ['name'])) pending = 'dest';
      else if (prefixOf(t.text, DATA_PARAMS)) pending = 'skip';
      else pending = undefined;
      continue;
    }
    let role: Role | 'skip';
    if (t.comma) role = lastRole;
    else if (pending !== undefined) {
      role = pending;
      pending = undefined;
    } else {
      role = positions[pos] ?? (mode === 'read' ? 'path' : 'data');
      pos++;
    }
    lastRole = role;
    if (role === 'skip' || role === 'data') continue;
    if (t.kind === 'num' || /^\$(true|false|null)$/i.test(t.text)) continue;
    // a path the command calculates (`$_`, `(...)`, a block) cannot be judged
    out.push({ raw: t.kind === 'word' || t.kind === 'str' ? t.text : '\u0000', role });
  }
  return out;
}

/** Expands `~`, `$HOME`, `$env:USERPROFILE`… to the user's folders; undefined for a variable it does not know. */
function expand(raw: string, scope: PsScope): string | undefined {
  const lower = raw.toLowerCase();
  const home = scope.home;
  const tail = (n: number): string => raw.slice(n);
  if (raw === '~' || raw.startsWith('~\\') || raw.startsWith('~/')) return home + tail(1);
  if (lower.startsWith('$home')) return home + tail(5);
  if (lower.startsWith('$env:userprofile')) return home + tail(16);
  if (lower.startsWith('$env:temp')) return w32.join(home, 'AppData', 'Local', 'Temp') + tail(9);
  if (lower.startsWith('$env:tmp')) return w32.join(home, 'AppData', 'Local', 'Temp') + tail(8);
  if (lower.startsWith('$env:localappdata')) return w32.join(home, 'AppData', 'Local') + tail(17);
  if (lower.startsWith('$env:appdata')) return w32.join(home, 'AppData', 'Roaming') + tail(12);
  if (raw.includes('$')) return undefined;
  return raw;
}

const SYSTEM_READ_LOCKS = ['\\windows\\system32\\config', '\\windows\\repair', '\\windows\\ntds', '\\programdata\\microsoft\\crypto'];

/** Judges one path of the line; `ok: true` or the class and reason that stop it. */
function judgePath(raw: string, mode: 'read' | 'write', scope: PsScope): Part | undefined {
  if (raw === '\u0000') return { cls: 'unparseable', reason: 'caminho calculado pelo comando' };
  const expanded = expand(raw, scope);
  if (expanded === undefined) return { cls: 'unparseable', reason: 'caminho com variável que o Jarbas não segue' };
  if (expanded === '') return { cls: 'unparseable', reason: 'caminho vazio' };
  const provider = /^([A-Za-z][A-Za-z0-9._]+)::?/.exec(expanded);
  if (provider && !/^[A-Za-z]:/.test(expanded)) {
    const p = provider[1]!.toLowerCase();
    if (mode === 'write') return risky('grava no registro ou em outro provedor do PowerShell');
    if (['hklm', 'hkcu', 'hkcr', 'hku', 'hkcc'].includes(p)) return normal('lê o registro do Windows');
    if (p === 'env') return normal('lê as variáveis de ambiente (podem ter segredos)');
    if (['variable', 'function', 'alias'].includes(p)) return undefined;
    return risky('provedor do PowerShell que o Jarbas não analisa');
  }
  if (/^[\\/]{2}/.test(expanded)) return risky('caminho de rede ou de dispositivo');
  if (/[[\]]/.test(expanded)) return { cls: 'unparseable', reason: 'caminho com colchetes (curinga do PowerShell)' };
  if (mode === 'write' && /[*?]/.test(expanded)) return risky('curinga num caminho que será gravado');
  const abs = w32.resolve(scope.cwd, expanded);
  const lower = abs.toLowerCase();
  const homeLower = scope.home.toLowerCase();
  const usersRoot = w32.dirname(homeLower);
  if (lower.startsWith(`${usersRoot}\\`) && !lower.startsWith(`${homeLower}\\`) && lower !== homeLower) {
    const owner = lower.slice(usersRoot.length + 1).split('\\')[0];
    if (owner !== undefined && owner !== 'public' && owner !== 'default' && owner !== '') return risky('pasta de outro usuário');
  }
  const scoped = { projectRoot: scope.home, protectedPaths: scope.protectedPaths };
  if (mode === 'read') {
    if (SYSTEM_READ_LOCKS.some((l) => lower.includes(l))) return risky('arquivos de segurança do Windows');
    const lock = pathLockFor('read', abs, scoped);
    if (lock) return risky(lock);
    // program settings (browser profiles, tokens) are not a place to browse unasked: a card
    const under = lower.startsWith(`${homeLower}\\`) ? lower.slice(homeLower.length + 1).split('\\') : [];
    if (under[0] === 'appdata' && !(under[1] === 'local' && under[2] === 'temp')) return normal('lê a pasta AppData (configurações de programas)');
    return undefined;
  }
  const rel = lower.startsWith(`${homeLower}\\`) ? lower.slice(homeLower.length + 1).split('\\') : [];
  if (rel[0] === 'appdata' && !(rel[1] === 'local' && rel[2] === 'temp')) return risky('pasta AppData (configurações de programas)');
  const ext = /\.([a-z0-9]+)$/.exec(lower)?.[1];
  if (ext !== undefined && EXEC_EXT.has(ext)) return risky('grava um arquivo executável ou script');
  const lock = pathLockFor('edit', abs, scoped);
  return lock ? risky(lock.replace('fora do projeto', 'fora das suas pastas')) : undefined;
}

/** The first problem among the paths (read or write), or undefined. */
function judgePaths(refs: readonly PathRef[], scope: PsScope): Part | undefined {
  let found: Part | undefined;
  for (const r of refs) {
    const p = judgePath(r.raw, r.role === 'src' || r.role === 'path' ? 'read' : 'write', scope);
    if (p) found = found === undefined ? p : worst(found, p);
  }
  return found;
}

const worst = (a: Part, b: Part): Part => {
  const rank: Record<PsClass, number> = { safe: 0, legacy: 1, normal: 2, risky: 3, unparseable: 4 };
  return rank[b.cls] > rank[a.cls] ? b : a;
};

function params(c: Cmd): string[] {
  return c.toks.filter((t) => t.t === 'param').map((t) => t.text);
}

function startProcess(c: Cmd, scope: PsScope): Part {
  const known = ['filepath', 'argumentlist', 'workingdirectory', 'windowstyle', 'wait', 'passthru', 'nonewwindow'];
  const bad = ['verb', 'credential', 'loaduserprofile', 'redirectstandardinput', 'redirectstandardoutput', 'redirectstandarderror', 'usenewenvironment'];
  let target: string | undefined;
  const args: Tok[] = [];
  let mode: 'file' | 'args' | 'wd' | 'other' | 'none' = 'none';
  let hasArgs = false;
  for (const t of c.toks) {
    if (t.t === 'param') {
      if (prefixOf(t.text, bad) && !prefixOf(t.text, known)) return risky('Start-Process com -Verb, credencial ou redirecionamento');
      if (prefixOf(t.text, ['argumentlist'])) {
        mode = 'args';
        hasArgs = true;
      } else if (prefixOf(t.text, ['filepath'])) mode = 'file';
      else if (prefixOf(t.text, ['workingdirectory'])) mode = 'wd';
      else if (prefixOf(t.text, ['windowstyle'])) mode = 'other';
      else if (prefixOf(t.text, known)) mode = 'none';
      else return risky('parâmetro do Start-Process que o Jarbas não conhece');
      continue;
    }
    if (mode === 'args' || (t.comma && args.length > 0)) {
      args.push(t);
      continue;
    }
    if (mode === 'wd') {
      const p = judgePath(t.text, 'read', scope);
      if (p) return p;
      mode = 'none';
      continue;
    }
    if (mode === 'other') {
      mode = 'none';
      if (t.kind === 'num' || /^\$(true|false)$/i.test(t.text) || /^(hidden|normal|minimized|maximized)$/i.test(t.text)) continue;
    }
    if (target === undefined) target = t.text;
    else if (!hasArgs) args.push(t); // positional second word is the argument list
  }
  if (target === undefined) return risky('Start-Process sem o que abrir');
  const lowerT = target.toLowerCase();
  if (URL_OK.test(target)) {
    if (/^https?:\/\/[^/?#]*@/.test(target)) return risky('link com usuário e senha');
    return args.length === 0 ? normal('abre um link') : risky('Start-Process de um link com argumentos');
  }
  const base = lowerT.replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
  if (/[\\/:]/.test(target) || target.startsWith('~') || target.startsWith('$')) {
    const ext = /\.([a-z0-9]+)$/.exec(lowerT)?.[1];
    if (ext !== undefined && !DOC_EXT.has(ext)) return risky('abre um programa ou arquivo executável por caminho');
    const p = judgePath(target, 'read', scope);
    if (p) return p;
    return args.length === 0 ? normal(ext === undefined ? 'abre uma pasta' : 'abre um arquivo') : risky('Start-Process de um arquivo com argumentos');
  }
  if (SHELL_NAMES.has(base)) return risky('abre um interpretador de comandos');
  if (args.length > 0) {
    if (!OPENERS.has(base)) return risky('Start-Process com argumentos num programa fora da lista');
    for (const a of args) {
      if (a.kind === 'num' || (a.t === 'val' && /^-{1,2}[A-Za-z][A-Za-z0-9-]*$/.test(a.text) && a.kind === 'word')) continue;
      if (URL_OK.test(a.text)) continue;
      if (a.kind === 'var' || a.kind === 'sub' || a.kind === 'block' || a.kind === 'hash' || a.kind === 'arr') return risky('argumento calculado no Start-Process');
      const p = judgePath(a.text, 'read', scope);
      if (p) return p;
    }
  }
  return normal('abre um programa');
}

function stopProcess(c: Cmd, pipeline: readonly Cmd[]): Part {
  const names: string[] = [];
  let explicit = false;
  let mode: 'name' | 'id' | 'none' = 'none';
  for (const t of c.toks) {
    if (t.t === 'param') {
      if (prefixOf(t.text, ['name'])) mode = 'name';
      else if (prefixOf(t.text, ['id'])) mode = 'id';
      else if (prefixOf(t.text, ['force', 'passthru', 'confirm', 'whatif'])) mode = 'none';
      else return risky('parâmetro do Stop-Process que o Jarbas não conhece');
      continue;
    }
    if (t.kind === 'num') {
      if (Number(t.text) <= 4) return risky('encerra um processo do Windows');
      explicit = true;
      continue;
    }
    if (mode === 'id' || (t.kind !== 'word' && t.kind !== 'str')) return risky('Stop-Process por valor calculado');
    names.push(t.text);
    explicit = true;
  }
  // `Get-Process chrome | Stop-Process`: the names come from the Get-Process before it
  if (!explicit) {
    const idx = pipeline.indexOf(c);
    const src = pipeline.slice(0, Math.max(0, idx)).find((p) => canon(p.name) === 'get-process');
    if (src === undefined) return risky('Stop-Process sem dizer qual programa');
    for (const t of valsOf(src)) {
      if (t.kind === 'num') continue;
      if (t.kind !== 'word' && t.kind !== 'str') return risky('Stop-Process sobre uma lista calculada');
      names.push(t.text);
    }
    let named = names.length > 0;
    for (let k = 0; k < src.toks.length; k++) {
      const t = src.toks[k]!;
      if (t.t === 'param' && prefixOf(t.text, ['id'])) named = true;
    }
    if (!named) return risky('Stop-Process sobre todos os programas');
  }
  for (const n of names) {
    const base = n.toLowerCase().replace(/\.exe$/, '');
    if (/[*?]/.test(base) || base === '') return risky('Stop-Process com curinga');
    if (CRITICAL_PROCESSES.has(base) || base.startsWith('jarbas')) return risky('encerra um processo do Windows ou do próprio Jarbas');
  }
  return normal('fecha programas', { note: 'fecha o programa sem salvar', cardAlways: true });
}

function taskkill(c: Cmd): Part {
  const names: string[] = [];
  let mode: 'im' | 'pid' | 'none' = 'none';
  for (const t of c.toks) {
    const x = t.text.toLowerCase();
    if (t.t === 'val' && /^\/(im|pid)$/.test(x)) {
      mode = x === '/im' ? 'im' : 'pid';
      continue;
    }
    if (t.t === 'val' && /^\/(f|t)$/.test(x)) continue;
    if (t.t === 'val' && mode !== 'none' && (t.kind === 'word' || t.kind === 'str' || t.kind === 'num')) {
      if (mode === 'im') names.push(t.text);
      else if (!(Number(t.text) > 4)) return risky('encerra um processo do Windows');
      mode = 'none';
      continue;
    }
    return risky('taskkill com opção que o Jarbas não analisa');
  }
  if (names.length === 0 && !c.toks.some((t) => t.text.toLowerCase() === '/pid')) return risky('taskkill sem dizer qual programa');
  for (const n of names) {
    const base = n.toLowerCase().replace(/\.exe$/, '');
    if (/[*?]/.test(base) || CRITICAL_PROCESSES.has(base) || base.startsWith('jarbas')) return risky('encerra um processo do Windows ou do próprio Jarbas');
  }
  return normal('fecha programas', { note: 'fecha o programa sem salvar', cardAlways: true });
}

function native(name: string, c: Cmd): Part {
  // parameters count too (`ping -t`, `arp -a`): they are written back with their dash
  const vals = c.toks.map((t) => (t.t === 'param' ? `-${t.text}` : t.text).toLowerCase());
  const has = (re: RegExp): boolean => vals.some((v) => re.test(v));
  switch (name) {
    case 'ipconfig':
      if (has(/^\/(release|renew)6?$/)) return normal('derruba ou renova a conexão de rede');
      if (has(/^\/(flushdns|registerdns)$/)) return normal('limpa o cache de DNS');
      return vals.every((v) => /^\/(all|displaydns)$/.test(v)) ? SAFE : risky('ipconfig com opção que o Jarbas não conhece');
    case 'tasklist':
    case 'systeminfo':
    case 'getmac':
      return has(/^\/(s|u|p)$/) ? risky(`${name} em outra máquina`) : SAFE;
    case 'arp':
      return vals.length === 1 && vals[0] === '-a' ? SAFE : risky('arp altera a tabela de rede');
    case 'ping': {
      const ni = vals.findIndex((v) => /^[-/]n$/.test(v));
      const count = ni >= 0 ? Number(vals[ni + 1]) : 4;
      return has(/^[-/]t$/) || !(count >= 1 && count <= 10) ? normal('ping sem fim ou longo') : SAFE;
    }
    default:
      return SAFE;
  }
}

function judgeCmd(c: Cmd, pipeline: readonly Cmd[], scope: PsScope): Part {
  if (c.name === '<expr>') return SAFE;
  const n = canon(c.name);
  const ps = params(c);
  if (ps.some((p) => p.length >= 2 && prefixOf(p, DENY_PARAMS) && !(NET_CMDLETS.has(n) && prefixOf(p, ['computername'])))) {
    return risky('parâmetro que age em outra máquina, outro usuário ou guarda variáveis');
  }
  let part: Part;
  if (n === 'start-process' || n === 'invoke-item') part = startProcess(c, scope);
  else if (n === 'stop-process') part = stopProcess(c, pipeline);
  else if (n === 'taskkill') part = taskkill(c);
  else if (n === 'explorer') part = explorer(c, scope);
  else if (GUI_APPS.has(n)) part = guiApp(n, c, scope);
  else if (n === 'get-clipboard') part = normal('lê a área de transferência (pode ter senhas)');
  else if (n === 'set-clipboard') part = normal('escreve na área de transferência');
  else if (n === 'get-credential' || n.startsWith('get-secret') || n === 'convertfrom-securestring' || n === 'get-storedcredential') part = risky('pede ou lê credenciais');
  else if (n === 'get-ciminstance' || n === 'get-wmiobject') part = cim(c);
  else if (n === 'invoke-webrequest' || n === 'invoke-restmethod') part = web(c);
  else if (n === 'test-connection') part = testConnection(c);
  else if (WRITE_PATHS[n] !== undefined) part = writeCmd(n, c, scope);
  else if (READ_PATHS[n] !== undefined) part = readCmd(n, c, scope);
  else if (n === 'foreach-object') part = foreachObject(c);
  else if (SAFE_PLAIN.has(n)) part = SAFE;
  else if (NATIVE.has(n)) part = native(n, c);
  else if (n === 'invoke-expression' || SHELL_NAMES.has(n)) part = risky(n === 'invoke-expression' ? 'executa texto como comando (Invoke-Expression)' : 'abre outro interpretador ou ferramenta de sistema');
  else {
    const verb = n.split('-')[0]!;
    const text = n.includes('-') ? RISKY_VERB_TEXT[verb] : undefined;
    if (text !== undefined) part = risky(`${n} ${text}`);
    else part = fallback(c);
  }
  if (part.cls === 'safe' || part.cls === 'normal') {
    for (const r of c.redirects) {
      const p = judgePath(r, 'write', scope);
      if (p) return p;
      part = worst(part, normal('grava a saída num arquivo'));
    }
  }
  return part;
}

/** A command this file does not know: the old classifier decides (a destructive one is refused, a safe one asks as before). */
function fallback(c: Cmd): Part {
  const v = inspectCommand(c.text).verdict;
  if (v.kind === 'destructive') return risky(v.reasons[0] ?? 'comando destrutivo');
  if (v.kind === 'safe' && /^[a-z][a-z0-9_-]*$/.test(c.name)) return { cls: 'legacy' };
  return { cls: 'unparseable', reason: 'comando que o Jarbas não conhece' };
}

/** ForEach-Object runs a script block; a bare word is `-MemberName` (`% Kill` calls the method). */
function foreachObject(c: Cmd): Part {
  for (const t of c.toks) {
    if (t.t === 'param' ? !prefixOf(t.text, ['begin', 'process', 'end']) : t.kind !== 'block') return risky('ForEach-Object chamando um método pelo nome');
  }
  return SAFE;
}

function readCmd(n: string, c: Cmd, scope: PsScope): Part {
  const refs = pathRefs(c, READ_PATHS[n]!, 'read');
  const bad = judgePaths(refs, scope);
  if (bad) return bad;
  // no path word: the command reads the folder it runs in (or, for a content reader, what a listing feeds it)
  if (refs.length === 0) {
    if (CONTENT_READERS.has(n)) return normal('lê o conteúdo de arquivos que vêm de outra listagem');
    return judgePath('.', 'read', scope) ?? SAFE;
  }
  if (CONTENT_READERS.has(n) && refs.some((r) => /[*?]/.test(r.raw))) return normal('lê o conteúdo de arquivos escolhidos por curinga');
  return SAFE;
}

function writeCmd(n: string, c: Cmd, scope: PsScope): Part {
  const ps = params(c);
  if (ps.some((p) => !prefixOf(p, WRITE_PARAMS))) return { cls: 'unparseable', reason: `${n} com parâmetro que o Jarbas não conhece` };
  if (ps.some((p) => prefixOf(p, ['force'])) && n !== 'set-content' && n !== 'add-content') return risky(`${n} -Force sobrescreve sem perguntar`);
  if (c.toks.some((t) => t.t === 'val' && t.kind !== 'num' && t.text.split(/[\\/]/).includes('..'))) return risky('caminho com .. (sobe de pasta)');
  if (n === 'new-item') {
    const type = c.toks.findIndex((t) => t.t === 'param' && prefixOf(t.text, ['itemtype']));
    const kind = (type >= 0 ? c.toks[type + 1]?.text : valsOf(c)[1]?.text)?.toLowerCase();
    if (kind !== undefined && !['directory', 'file', 'd', 'f'].includes(kind)) return risky('New-Item de link simbólico, junção ou outro tipo');
  }
  if (n === 'rename-item') {
    const nn = c.toks.findIndex((t) => t.t === 'param' && prefixOf(t.text, ['newname']));
    const name = nn >= 0 ? c.toks[nn + 1]?.text : valsOf(c)[1]?.text;
    if (name === undefined || /[\\/:]/.test(name)) return risky('Rename-Item sem um nome simples');
  }
  const refs = pathRefs(c, WRITE_PATHS[n]!, 'write');
  if (!refs.some((r) => r.role === 'dest')) return risky(`${n} sem dizer onde grava`);
  const bad = judgePaths(refs, scope);
  if (bad) return bad;
  const what: Record<string, string> = {
    'new-item': 'cria um arquivo ou pasta',
    'copy-item': 'copia arquivos',
    'move-item': 'move arquivos',
    'rename-item': 'renomeia um arquivo',
    'set-content': 'grava um arquivo (substitui o conteúdo)',
    'add-content': 'acrescenta a um arquivo',
    'out-file': 'grava um arquivo',
  };
  return normal(what[n] ?? 'grava arquivos');
}

function explorer(c: Cmd, scope: PsScope): Part {
  const vals = valsOf(c);
  if (vals.length === 0 && c.toks.length === 0) return normal('abre o Explorador de Arquivos');
  if (vals.length !== 1 || c.toks.some((t) => t.t === 'param')) return risky('explorer com argumentos que o Jarbas não conhece');
  const v = vals[0]!;
  if (SHELL_FOLDER.test(v.text) && !/^shell:::/i.test(v.text)) return normal('abre uma pasta do Windows');
  if (URL_OK.test(v.text)) return normal('abre um link');
  const raw = v.text.toLowerCase().startsWith('/select,') ? v.text.slice(8) : v.text;
  const p = judgePath(raw, 'read', scope);
  return p ?? normal('abre uma pasta');
}

function guiApp(n: string, c: Cmd, scope: PsScope): Part {
  const vals = valsOf(c);
  if (vals.length === 0) return normal('abre um programa');
  if (vals.length > 1 || c.toks.some((t) => t.t === 'param')) return risky(`${n} com argumentos que o Jarbas não conhece`);
  const v = vals[0]!;
  const ext = /\.([a-z0-9]+)$/i.exec(v.text)?.[1]?.toLowerCase();
  if (ext !== undefined && EXEC_EXT.has(ext)) return risky('abre um arquivo executável ou script');
  return judgePath(v.text, 'read', scope) ?? normal('abre um programa');
}

function cim(c: Cmd): Part {
  if (c.toks.some((x) => x.t === 'param' && prefixOf(x.text, ['query', 'namespace']))) return normal('consulta o sistema por texto livre');
  let cls: string | undefined;
  for (let k = 0; k < c.toks.length; k++) {
    const t = c.toks[k]!;
    if (t.t === 'param' && prefixOf(t.text, ['classname', 'class'])) {
      cls = c.toks[k + 1]?.text;
      break;
    }
  }
  cls ??= valsOf(c)[0]?.text;
  if (cls === undefined) return normal('consulta o sistema sem dizer a classe');
  return CIM_OK.has(cls.toLowerCase()) ? SAFE : normal('consulta o sistema por uma classe fora da lista');
}

function web(c: Cmd): Part {
  const ps = params(c);
  if (ps.some((p) => prefixOf(p, ['outfile', 'infile', 'body', 'method', 'headers', 'form', 'contenttype', 'proxy', 'websession', 'sessionvariable', 'usedefaultcredentials', 'token']))) {
    return risky('requisição de rede que envia dados ou grava um arquivo');
  }
  const url = valsOf(c)[0]?.text;
  if (url === undefined || !URL_OK.test(url) || /^https?:\/\/[^/?#]*@/.test(url)) return risky('requisição de rede sem um endereço simples');
  return normal('lê uma página da internet');
}

function testConnection(c: Cmd): Part {
  const idx = c.toks.findIndex((t) => t.t === 'param' && prefixOf(t.text, ['count']));
  if (c.toks.some((t) => t.t === 'param' && prefixOf(t.text, ['continuous', 'source', 'delay', 'repeat']))) return normal('teste de conexão sem fim');
  if (idx >= 0) {
    const n = Number(c.toks[idx + 1]?.text);
    if (!(n >= 1 && n <= 10)) return normal('teste de conexão longo');
  }
  return SAFE;
}

/** Judges the whole line. `safe`/`normal`/`legacy` carry no reasons; `risky`/`unparseable` carry the sentences of the card. */
export function classifyPowerShell(line: string, scope: PsScope): PsVerdict {
  const trimmed = line.trim();
  const refuse = (cls: 'risky' | 'unparseable', reasons: string[]): PsVerdict => {
    const first = reasons[0] ?? 'comando que o Jarbas não analisa';
    const old = inspectCommand(trimmed);
    const t = cls === 'risky' && old.verdict.kind === 'destructive' ? describeRisk(trimmed) : undefined;
    const does = t?.does ?? (cls === 'risky' ? `Comando que ${first}.` : `Comando que o Jarbas não consegue analisar por inteiro (${first}).`);
    const may = t?.may ?? (cls === 'risky' ? 'Pode alterar o sistema ou apagar dados sem como desfazer.' : 'Pode apagar ou sobrescrever dados sem aviso.');
    return { cls, reasons: reasons.slice(0, MAX_REASONS).map((r) => safeCut(r, 200)), does: safeCut(does, 200), may: safeCut(may, 200) };
  };
  if (trimmed === '') return refuse('unparseable', ['comando vazio']);
  for (const ch of trimmed) {
    const code = ch.codePointAt(0)!;
    if (code === 9) continue;
    if (code < 32 || code === 127) return refuse('unparseable', ['caractere de controle']);
    if (code > 126 && !/[\p{L}\p{N}\p{M}]/u.test(ch)) return refuse('unparseable', ['caractere invisível, aspas ou traço tipográfico (o PowerShell lê de outro jeito)']);
  }
  let parsed: Parsed;
  try {
    parsed = parseLine(trimmed);
  } catch (e) {
    // anything else (a bug here) is also "cannot read it": never a verdict that frees
    return refuse('unparseable', [e instanceof Reject ? e.message : 'não foi possível ler o comando']);
  }
  let total: Part = SAFE;
  const reasons: string[] = [];
  const notes: string[] = [];
  let cardAlways = false;
  const pipelineOf = (c: Cmd): readonly Cmd[] => parsed.pipelines.find((p) => p.includes(c)) ?? [];
  try {
    for (const c of parsed.cmds) {
      const part = judgeCmd(c, pipelineOf(c), scope);
      if ((part.cls === 'risky' || part.cls === 'unparseable') && part.reason !== undefined && !reasons.includes(part.reason)) reasons.push(part.reason);
      if (part.note !== undefined && !notes.includes(part.note)) notes.push(part.note);
      if (part.cardAlways) cardAlways = true;
      total = worst(total, part);
    }
  } catch {
    return refuse('unparseable', ['não foi possível julgar o comando']);
  }
  if (total.cls === 'risky' || total.cls === 'unparseable') {
    // an unreadable part and a risky one together: the card says both, the class is the stricter reading
    return refuse(total.cls, reasons.length > 0 ? reasons : ['comando que o Jarbas não analisa']);
  }
  if (total.cls === 'safe') {
    // the old classifier as a second net: a line it calls destructive never frees
    const old = inspectCommand(trimmed).verdict;
    if (old.kind === 'destructive') return refuse('risky', [...old.reasons]);
    return { cls: 'safe', reasons: [] };
  }
  return { cls: total.cls, reasons: [], ...(notes.length > 0 ? { note: notes.join('; ') } : {}), ...(cardAlways ? { cardAlways: true } : {}) };
}
