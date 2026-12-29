import { safeCut } from './text';

/**
 * Destructive-command classifier (spec 3M §5.2). Part 1: a character-by-character tokenizer for one command line
 * that may be bash, PowerShell or cmd. No regular expressions: every decision is a comparison or a table lookup, so
 * the time is linear in the input. Conservative: whatever it does not model, and whatever two of those shells would
 * split differently, is "unparseable" (the caller confirms).
 */

/** A word of a simple command. */
export interface Word {
  /** Quotes removed; backslashes and cmd carets kept (`C:\x`, `de^l`). Words starting with `/` are kept verbatim. */
  readonly text: string;
  /** Quotes, backslashes and carets removed (`r\m` → `rm`, `de^l` → `del`): how a shell may really read it. */
  readonly bare: string;
}

export type RedirectOp = '>' | '>>' | '<' | 'dup';
export interface Redirect {
  readonly op: RedirectOp;
  /** The target word (`dup`: the descriptor, e.g. `1`). */
  readonly target: string;
}
/** How a simple command is joined to the previous one: `pipe` makes a pipeline. */
export type Join = 'start' | 'seq' | 'pipe';
export interface SimpleCommand {
  readonly words: readonly Word[];
  readonly redirects: readonly Redirect[];
  readonly joinedBy: Join;
  /**
   * The program is a shell (`cmd`, `bash`, `sh`, `zsh`, `powershell`, `pwsh`, `wsl`…), so some argument may be a whole
   * script (`cmd /c "…"`, `bash -c '…'`, `pwsh -Command …`) that this tokenizer saw as one word. Contract: the
   * classifier must re-lex that payload with the target shell's rules or treat the command as unparseable — never
   * judge it by its words here. (A reserved word / cmd keyword anywhere in a cmd payload is already refused; that
   * is a floor, not a substitute for the re-lex.)
   */
  readonly subshellPayload: boolean;
}

/** Why a line cannot be read: a fixed code (for audit) with a fixed PT-BR text (for people). Never the command. */
export type UnparseableCode =
  | 'too_long'
  | 'control_char'
  | 'unicode'
  | 'unclosed_quote'
  | 'line_continuation'
  | 'no_target'
  | 'command_substitution'
  | 'backtick'
  | 'here_doc'
  | 'here_string'
  | 'process_substitution'
  | 'parentheses'
  | 'braces'
  | 'ansi_c_quote'
  | 'ambiguous_escape'
  | 'reserved_word'
  | 'source'
  | 'call_operator'
  | 'block_comment'
  | 'ambiguous_quote'
  | 'glued_program'
  | 'assignment_only'
  | 'empty_program'
  | 'locale_quote'
  | 'variable_program'
  | 'arithmetic'
  | 'history_expansion'
  | 'glob_program'
  | 'multiline'
  | 'comment'
  | 'cmd_delimiter'
  | 'assignment_prefix'
  | 'quote_split'
  | 'escaped_space';

export const UNPARSEABLE_REASONS: Readonly<Record<UnparseableCode, string>> = {
  too_long: 'comando longo demais para analisar',
  control_char: 'caractere de controle',
  unicode: 'espaço, aspas, traço ou caractere invisível Unicode',
  unclosed_quote: 'aspas sem fechar',
  line_continuation: 'continuação de linha',
  no_target: 'redirecionamento sem destino',
  command_substitution: 'substituição de comando',
  backtick: 'crase (substituição de comando ou escape do PowerShell)',
  here_doc: 'here-doc',
  here_string: 'here-string do PowerShell',
  process_substitution: 'substituição de processo',
  parentheses: 'subshell ou expressão entre parênteses',
  braces: 'bloco entre chaves',
  ansi_c_quote: "aspas $'…' do bash",
  ambiguous_escape: 'escape que bash, PowerShell e cmd leem de jeitos diferentes',
  reserved_word: 'palavra reservada do shell (if, for, while…) no lugar do comando',
  source: 'script executado no próprio shell (. ou source)',
  call_operator: 'operador de chamada do PowerShell (& ou .)',
  block_comment: 'comentário de bloco do PowerShell (<# … #>)',
  ambiguous_quote: 'aspas simples com operador que o cmd lê fora delas',
  glued_program: 'programa grudado em / , = ou \\ (o cmd separa ali)',
  assignment_only: 'só atribuição de variável, sem programa',
  empty_program: 'programa vazio',
  locale_quote: 'aspas $"…" do bash',
  variable_program: 'programa vindo de variável ($)',
  arithmetic: 'expressão aritmética $[…]',
  history_expansion: 'expansão de histórico (!) no lugar do comando',
  glob_program: 'curinga (* ? [) no nome do programa',
  multiline: 'comando em mais de uma linha',
  comment: 'comentário (#) que um shell lê e outro não',
  cmd_delimiter: 'comando interno do cmd com , = ou ; grudado (o cmd separa ali)',
  assignment_prefix: 'atribuição de variável antes do programa (o cmd lê outro programa)',
  quote_split: 'aspas seguidas de texto (o PowerShell separa em dois argumentos)',
  escaped_space: 'barra invertida antes de espaço (o bash junta as palavras, o cmd e o PowerShell não)',
};

export type Lexed =
  | { readonly ok: true; readonly commands: readonly SimpleCommand[] }
  | { readonly ok: false; readonly code: UnparseableCode; readonly reason: string };

/** Longer lines are not analysed at all (unparseable). */
export const COMMAND_LINE_MAX = 8192;

const NULL_DEVICES: ReadonlySet<string> = new Set(['/dev/null', '$null', 'nul', 'nul:', '/dev/stdout', '/dev/stderr']);

/** Writing to these never overwrites a file. */
export const isNullDevice = (target: string): boolean => NULL_DEVICES.has(target.toLowerCase());

/** bash reserved words and cmd keywords: in command position they open control flow the tokenizer does not model. */
const RESERVED_WORDS: ReadonlySet<string> = new Set([
  // bash
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'in', 'select', 'function', 'time', 'coproc', '!',
  // cmd (case-insensitive, like everything here)
  'exist', 'not', 'errorlevel',
]);
/** Programs that run a script inside the current shell. */
const SOURCE_PROGRAMS: ReadonlySet<string> = new Set(['.', 'source']);
/** After a backslash outside quotes, these characters make bash, PowerShell and cmd split the line differently. */
const ESCAPE_AMBIGUOUS: ReadonlySet<string> = new Set([';', '&', '|', '<', '>', '(', ')', '{', '}', "'", '"', '`']);
/** After a backslash inside double quotes, likewise (`\"` ends the string for PowerShell and cmd; `\$(` runs there). */
const QUOTED_ESCAPE_AMBIGUOUS: ReadonlySet<string> = new Set(['"', '$', '`']);

/**
 * Characters no command line from the brain needs, and that some shell reads differently from what is shown:
 * controls, and Unicode spaces, quotes, dashes and invisible marks (PowerShell treats typographic quotes, dashes and
 * spaces like the ASCII ones).
 */
function forbiddenChar(code: number): UnparseableCode | undefined {
  if (code === 9 || code === 10 || code === 13) return undefined;
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return 'control_char';
  if (code === 0xa0 || code === 0xad || code === 0x1680 || code === 0x180e || (code >= 0x2000 && code <= 0x206f) || code === 0x3000 || code === 0xfeff) {
    return 'unicode';
  }
  return undefined;
}

/** What may follow a closing quote that opened a word: PowerShell ends the argument there (`"origin"--force` is two). */
const QUOTED_WORD_ENDS: ReadonlySet<string> = new Set([' ', '\t', ';', '&', '|', '<', '>']);

/** cmd does not quote with `'`: these characters inside single quotes are operators for it. */
const CMD_OPERATORS: ReadonlySet<string> = new Set(['&', '|', '<', '>', '^', '"']);

function singleQuotedProblem(body: string): UnparseableCode | undefined {
  for (let i = 0; i < body.length; i++) {
    const why = forbiddenChar(body.charCodeAt(i));
    if (why) return why;
    if (CMD_OPERATORS.has(body[i]!)) return 'ambiguous_quote';
  }
  return undefined;
}

const isDigit = (c: string | undefined): boolean => c !== undefined && c.length === 1 && c >= '0' && c <= '9';
const isNameStart = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';

/** `NAME=value` (a shell variable assignment before the program). */
function isAssignment(text: string): boolean {
  if (text.length < 2 || !isNameStart(text[0]!)) return false;
  for (let i = 1; i < text.length; i++) {
    const c = text[i]!;
    if (c === '=') return true;
    if (!isNameStart(c) && !isDigit(c)) return false;
  }
  return false;
}

/** The program's file name, lower case, without `.exe` (`C:\Windows\System32\CMD.EXE` → `cmd`). */
function programName(text: string): string {
  let start = 0;
  for (let i = 0; i < text.length; i++) if (text[i] === '\\' || text[i] === '/') start = i + 1;
  const name = text.slice(start).toLowerCase();
  return name.endsWith('.exe') ? name.slice(0, -4) : name;
}

/** Where cmd ends a word inside a payload (blanks, its operators and delimiters); carets are dropped. */
const PAYLOAD_DELIMITERS: ReadonlySet<string> = new Set([' ', '\t', '&', '|', ';', '(', ')', '<', '>', ',', '=', '@']);

/** Any reserved word / cmd keyword among the words of a (lower-cased) cmd payload. */
function payloadHasKeyword(s: string): boolean {
  let token = '';
  for (let i = 0; i <= s.length; i++) {
    const c = s[i];
    if (c === '^') continue;
    if (c === undefined || PAYLOAD_DELIMITERS.has(c)) {
      if (token !== '' && isKeyword(token)) return true;
      token = '';
    } else token += c;
  }
  return false;
}

/** The first of these ends a cmd built-in's name: `del.txt`, `rd..`, `del+x`, `del:x`, `echo.` run `del`, `rd`, `echo`. */
const CMD_NAME_ENDS: ReadonlySet<string> = new Set(['.', '+', '[', ']', ':', ',', '=', '/', '\\']);

/** A cmd built-in glued to something (`del.txt`); `cmd.exe` itself is fine. */
function cmdBuiltinGlued(word: string): boolean {
  for (let i = 0; i < word.length; i++) {
    if (CMD_NAME_ENDS.has(word[i]!)) {
      const prefix = word.slice(0, i);
      return CMD_GLUE_NAMES.has(prefix) && !(prefix === 'cmd' && word === 'cmd.exe');
    }
  }
  return false;
}

/** A reserved word / cmd keyword, alone or glued to cmd's `/c` / `/k` (`/cif`). */
function isKeyword(lower: string): boolean {
  if (RESERVED_WORDS.has(lower)) return true;
  return lower.length > 2 && lower[0] === '/' && (lower[1] === 'c' || lower[1] === 'k') && RESERVED_WORDS.has(lower.slice(2));
}

/** `,` `=` anywhere, both `/` and `\`, or `/` `\` after a plain name: cmd splits there (`rd/s/q`, `del,/q`, `cmd/c`). */
function gluedProgram(text: string): boolean {
  let slash = -1;
  let backslash = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === ',' || c === '=') return true;
    if (c === '/' && slash < 0) slash = i;
    if (c === '\\' && backslash < 0) backslash = i;
  }
  if (slash >= 0 && backslash >= 0) return true;
  const sep = slash >= 0 ? slash : backslash;
  if (sep <= 0) return false;
  const prefix = text.slice(0, sep);
  // path roots: `./x`, `../x`, `~/x`, `C:\x`
  if (prefix === '.' || prefix === '..' || prefix === '~') return false;
  return !(prefix.length === 2 && prefix[1] === ':' && isNameStart(prefix[0]!) && prefix[0] !== '_');
}

/** Globs in a program name (`*`, `r?`, `r[m]`); the test command `[` / `[[` is fine. */
function globProgram(bare: string): boolean {
  if (bare === '[' || bare === '[[') return false;
  for (let i = 0; i < bare.length; i++) {
    const c = bare[i]!;
    if (c === '*' || c === '?' || c === '[') return true;
  }
  return false;
}

/** cmd built-ins (and cmd itself): `rd=/s x` runs `rd /s x` in cmd, so such a NAME is never an assignment. */
const CMD_GLUE_NAMES: ReadonlySet<string> = new Set([
  'assoc', 'attrib', 'break', 'call', 'cd', 'chdir', 'cls', 'cmd', 'color', 'copy', 'date', 'del', 'dir', 'echo', 'endlocal', 'erase', 'exit',
  'for', 'format', 'ftype', 'goto', 'if', 'md', 'mkdir', 'mklink', 'move', 'path', 'pause', 'popd', 'prompt', 'pushd', 'rd', 'rem', 'ren',
  'rename', 'rmdir', 'set', 'setlocal', 'shift', 'start', 'time', 'title', 'type', 'ver', 'verify', 'vol',
]);
/** Programs whose arguments are a script for another shell (`cmd /c …`, `bash -c …`). */
const SHELL_PROGRAMS: ReadonlySet<string> = new Set(['cmd', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'powershell', 'pwsh', 'wsl']);

interface Analysed {
  readonly problem?: UnparseableCode;
  readonly words: readonly Word[];
  readonly subshellPayload: boolean;
  /** The program is a cmd built-in (`del`, `rd`, `echo`…), which cmd splits at `,` `;` `=` too. */
  readonly cmdBuiltin: boolean;
}

/** Checks the command position of one simple command; strips cmd's leading `@` from the program. */
function analyseCommand(words: readonly Word[]): Analysed {
  const none = (problem?: UnparseableCode): Analysed => ({ problem, words, subshellPayload: false, cmdBuiltin: false });
  if (words.length === 0) return none();
  let i = 0;
  while (i < words.length && isAssignment(words[i]!.text)) {
    const t = words[i]!.text;
    if (CMD_GLUE_NAMES.has(t.slice(0, t.indexOf('=')).toLowerCase())) return none('glued_program');
    i++;
  }
  if (i === words.length) return none('assignment_only');
  // cmd ends any program name at `=`: `pwsh=x -c …` runs pwsh there, while bash runs `-c` with a variable set
  if (i > 0) return none('assignment_prefix');
  let first = words[i]!;
  let at = 0;
  while (at < first.text.length && first.text[at] === '@') at++;
  if (at > 0) {
    let atBare = 0;
    while (atBare < first.bare.length && first.bare[atBare] === '@') atBare++;
    first = { text: first.text.slice(at), bare: first.bare.slice(atBare) };
    const copy = words.slice();
    copy[i] = first;
    words = copy;
  }
  const bare = first.bare.toLowerCase();
  const text = first.text.toLowerCase();
  if (bare === '' || text === '') return none('empty_program');
  if (bare.includes('$') || text.includes('$') || bare.includes('%') || text.includes('%')) return none('variable_program');
  if (bare === '!' || text === '!') return none('reserved_word');
  if (bare[0] === '!' || text[0] === '!') return none('history_expansion');
  if (RESERVED_WORDS.has(bare) || RESERVED_WORDS.has(text)) return none('reserved_word');
  if (SOURCE_PROGRAMS.has(bare) || SOURCE_PROGRAMS.has(text)) return none('source');
  if (globProgram(bare)) return none('glob_program');
  if (gluedProgram(text) || gluedProgram(bare) || cmdBuiltinGlued(text) || cmdBuiltinGlued(bare)) return none('glued_program');
  const name = programName(text);
  const nameBare = programName(bare);
  const subshellPayload = SHELL_PROGRAMS.has(name) || SHELL_PROGRAMS.has(nameBare);
  const cmdBuiltin = CMD_GLUE_NAMES.has(name) || CMD_GLUE_NAMES.has(nameBare);
  const result = (problem?: UnparseableCode): Analysed => ({ problem, words, subshellPayload, cmdBuiltin });
  if (name === 'cmd' || nameBare === 'cmd') {
    // `cmd /c if exist x del x` / `cmd /c "dir & if …"`: the rest is a cmd line; refuse a keyword anywhere in it
    for (let j = i + 1; j < words.length; j++) {
      if (payloadHasKeyword(words[j]!.bare.toLowerCase()) || payloadHasKeyword(words[j]!.text.toLowerCase())) return result('reserved_word');
    }
  }
  if (cmdBuiltin) {
    // cmd splits arguments at `,` and `=` too: `del a,b`, `del /q x=y`
    for (let j = i + 1; j < words.length; j++) {
      const w = words[j]!;
      if (w.text.includes(',') || w.text.includes('=') || w.bare.includes(',') || w.bare.includes('=')) return result('cmd_delimiter');
    }
  }
  return result();
}

/**
 * Splits one command line into simple commands (words + redirections), or says why it cannot be read.
 * `maxLength` exists so tests can prove linear time on huge inputs; callers keep the default.
 */
export function lexCommandLine(line: string, maxLength: number = COMMAND_LINE_MAX): Lexed {
  const fail = (code: UnparseableCode): Lexed => ({ ok: false, code, reason: UNPARSEABLE_REASONS[code] });
  if (line.length > maxLength) return fail('too_long');
  const commands: SimpleCommand[] = [];
  let words: Word[] = [];
  let redirects: Redirect[] = [];
  let joinedBy: Join = 'start';
  let text = '';
  let bare = '';
  let inWord = false;
  /** The current word has quotes, escapes or carets (so `"10">x` keeps `10` as a word). */
  let quoted = false;
  let redirect: Exclude<RedirectOp, 'dup'> | undefined;

  const add = (t: string, b: string) => {
    text += t;
    bare += b;
    inWord = true;
  };
  const addQuoted = (t: string, b: string) => {
    add(t, b);
    quoted = true;
  };
  const endWord = () => {
    if (!inWord) return;
    if (redirect !== undefined) {
      redirects.push({ op: redirect, target: text });
      redirect = undefined;
    } else words.push({ text, bare });
    text = '';
    bare = '';
    inWord = false;
    quoted = false;
  };
  const commandEmpty = () => words.length === 0 && redirects.length === 0 && !inWord && redirect === undefined;
  /**
   * `gluedSemicolon`: the command ends at a `;` right after a word, which cmd built-ins read as a delimiter;
   * `gluedToProgram`: that word is the program, and cmd ends any program name there (`reg;delete …`).
   */
  const endCommand = (next: Join, gluedSemicolon = false, gluedToProgram = false): UnparseableCode | undefined => {
    endWord();
    if (redirect !== undefined) return 'no_target';
    const a = analyseCommand(words);
    if (a.problem) return a.problem;
    // for cmd, `echo x; y` only prints the rest; for bash and PowerShell `y` is a command, read on its own right after this one
    const prints = a.words[0]?.text.toLowerCase() === 'echo' && a.words[0].bare.toLowerCase() === 'echo';
    if ((gluedSemicolon && a.cmdBuiltin && !prints) || gluedToProgram) return 'cmd_delimiter';
    if (words.length > 0 || redirects.length > 0) commands.push({ words: a.words, redirects, joinedBy, subshellPayload: a.subshellPayload });
    words = [];
    redirects = [];
    joinedBy = next;
    return undefined;
  };
  /** `2>`, `10>`: the descriptor is not a word. (`*>` keeps `*`: bash reads a glob there, PowerShell all streams.) */
  const dropDescriptor = () => {
    if (!inWord || redirect !== undefined || quoted) return;
    for (let k = 0; k < text.length; k++) if (!isDigit(text[k])) return;
    text = '';
    bare = '';
    inWord = false;
  };

  const n = line.length;
  // One line only (quoted new lines included); PowerShell block comments hide everything between `<#` and `#>`
  for (let k = 0; k < n; k++) {
    const c = line[k];
    if (c === '\n' || c === '\r') return fail('multiline');
    if ((c === '<' && line[k + 1] === '#') || (c === '#' && line[k + 1] === '>')) return fail('block_comment');
  }
  let i = 0;
  while (i < n) {
    const c = line[i]!;
    const bad = forbiddenChar(c.charCodeAt(0));
    if (bad) return fail(bad);
    const next = i + 1 < n ? line[i + 1]! : '';
    switch (c) {
      case ' ':
      case '\t':
        endWord();
        i++;
        continue;
      case ';': {
        const why = endCommand('seq', inWord, inWord && redirect === undefined && words.length === 0);
        if (why) return fail(why);
        i++;
        continue;
      }
      case '&': {
        if (next === '&') {
          const why = endCommand('seq');
          if (why) return fail(why);
          i += 2;
          continue;
        }
        if (next === '>') {
          // `&>file` / `&>>file`: both streams
          endWord();
          if (redirect !== undefined) return fail('no_target');
          i += 2;
          redirect = '>';
          if (line[i] === '>') {
            redirect = '>>';
            i++;
          }
          continue;
        }
        // a lone `&` with nothing before it is PowerShell's call operator: `& 'rm' x`, `& $cmd`
        if (commandEmpty()) return fail('call_operator');
        const why = endCommand('seq');
        if (why) return fail(why);
        i++;
        continue;
      }
      case '|': {
        const why = endCommand(next === '|' ? 'seq' : 'pipe');
        if (why) return fail(why);
        i += next === '|' || next === '&' ? 2 : 1;
        continue;
      }
      case '(':
      case ')':
        return fail('parentheses');
      case '{':
      case '}':
        if (c === '{' && next === '}' && !inWord) {
          add('{}', '{}');
          i += 2;
          continue;
        }
        return fail('braces');
      case '`':
        return fail('backtick');
      case '$':
        if (next === '(') return fail('command_substitution');
        if (next === "'") return fail('ansi_c_quote');
        if (next === '"') return fail('locale_quote');
        if (next === '[') return fail('arithmetic');
        add('$', '$');
        i++;
        continue;
      case '@':
        if (!inWord && (next === '"' || next === "'")) return fail('here_string');
        add('@', '@');
        i++;
        continue;
      case '.':
        // PowerShell dot-sourcing glued to its target: `.'x.ps1'`, `."x"`, `.$script`
        if (!inWord && words.length === 0 && (next === "'" || next === '"' || next === '$')) return fail('call_operator');
        add('.', '.');
        i++;
        continue;
      case '\\': {
        if (next === '' || next === '\n' || next === '\r') return fail('line_continuation');
        // `C:\ push`: bash reads one word `C: push`, cmd and PowerShell two (`git -C C:\ push --force`)
        if (next === ' ' || next === '\t') return fail('escaped_space');
        const why = forbiddenChar(next.charCodeAt(0));
        if (why) return fail(why);
        if (next === ';') {
          // find's `\;` is fine only where it ends the command (PowerShell and cmd keep reading after it)
          let j = i + 2;
          while (j < n && (line[j] === ' ' || line[j] === '\t')) j++;
          const after = line[j];
          if (!(after === undefined || after === '\n' || after === '\r' || after === ';' || after === '&' || after === '|')) {
            return fail('ambiguous_escape');
          }
        } else if (ESCAPE_AMBIGUOUS.has(next)) return fail('ambiguous_escape');
        addQuoted(`\\${next}`, next);
        i += 2;
        continue;
      }
      case '^':
        // cmd's escape: `de^l` runs `del`; `^"` hides a quote from cmd only; a final `^` continues the line
        if (next === '' || next === '\n' || next === '\r') return fail('line_continuation');
        if (next === '"' || next === "'") return fail('ambiguous_escape');
        addQuoted('^', '');
        i++;
        continue;
      case "'": {
        const close = line.indexOf("'", i + 1);
        if (close < 0) return fail('unclosed_quote');
        const body = line.slice(i + 1, close);
        const why = singleQuotedProblem(body);
        if (why) return fail(why);
        if (!inWord && close + 1 < n && !QUOTED_WORD_ENDS.has(line[close + 1]!)) return fail('quote_split');
        addQuoted(body, body);
        i = close + 1;
        continue;
      }
      case '"': {
        let j = i + 1;
        let t = '';
        let b = '';
        for (;;) {
          if (j >= n) return fail('unclosed_quote');
          const d = line[j]!;
          const why = forbiddenChar(d.charCodeAt(0));
          if (why) return fail(why);
          if (d === '"') break;
          if (d === '`') return fail('backtick');
          if (d === '$' && line[j + 1] === '(') return fail('command_substitution');
          if (d === '$' && line[j + 1] === '{') return fail('braces');
          if (d === '$' && line[j + 1] === '[') return fail('arithmetic');
          if (d === '\\' && j + 1 < n) {
            const e = line[j + 1]!;
            if (e === '\n' || e === '\r') return fail('line_continuation');
            if (QUOTED_ESCAPE_AMBIGUOUS.has(e)) return fail('ambiguous_escape');
            const whyNext = forbiddenChar(e.charCodeAt(0));
            if (whyNext) return fail(whyNext);
            t += d + e;
            b += e;
            j += 2;
            continue;
          }
          t += d;
          b += d;
          j++;
        }
        if (!inWord && j + 1 < n && !QUOTED_WORD_ENDS.has(line[j + 1]!)) return fail('quote_split');
        addQuoted(t, b);
        i = j + 1;
        continue;
      }
      case '<':
        if (next === '<') return fail('here_doc');
        if (next === '(') return fail('process_substitution');
        dropDescriptor();
        endWord();
        if (redirect !== undefined) return fail('no_target');
        redirect = '<';
        i++;
        continue;
      case '>': {
        if (next === '(') return fail('process_substitution');
        dropDescriptor();
        endWord();
        if (redirect !== undefined) return fail('no_target');
        i++;
        if (line[i] === '>') {
          redirect = '>>';
          i++;
          continue;
        }
        if (line[i] === '|') {
          redirect = '>';
          i++;
          continue;
        }
        if (line[i] === '&') {
          let j = i + 1;
          let fd = '';
          while (j < n && (isDigit(line[j]) || line[j] === '-')) {
            fd += line[j]!;
            j++;
          }
          if (fd !== '') {
            redirects.push({ op: 'dup', target: fd });
            i = j;
            continue;
          }
          // `>&file`: both streams to a file
          redirect = '>';
          i++;
          continue;
        }
        redirect = '>';
        continue;
      }
      case '#':
        // a comment for bash and PowerShell (not for cmd): `#'…` can hide the rest of the line from one shell only
        if (!inWord) return fail('comment');
        add(c, c);
        i++;
        continue;
      default:
        add(c, c);
        i++;
    }
  }
  const why = endCommand('seq');
  if (why) return fail(why);
  return { ok: true, commands };
}

// ---- part 2: classification (spec 3M §5.2) ----

export type Verdict =
  | { readonly kind: 'safe' }
  | { readonly kind: 'destructive'; readonly reasons: readonly string[] }
  | { readonly kind: 'unparseable'; readonly reason: string };

export interface Inspection {
  readonly verdict: Verdict;
  /** Every simple command looked at, inner ones included (`bash -c`, `cmd /c`, wrappers, `find -exec`): the gate checks their paths. */
  readonly commands: readonly SimpleCommand[];
  /** Words that are free text in their program's syntax (`textSlots`): the gate does not path-check them. */
  readonly textWords: ReadonlySet<Word>;
}

type Outcome = { readonly reasons: readonly string[] } | { readonly unparseable: string };
type Rule = (args: readonly Word[], depth: number, seen: SimpleCommand[]) => Outcome;
interface InlineSpec {
  /** Single-dash letters that take inline code (`-c`, `-e`), also inside clusters (`-Ic`). */
  readonly short: string;
  readonly long: readonly string[];
  /** Subcommands that take inline code (`deno eval`). */
  readonly words: readonly string[];
}

/** Nesting of shells, `cmd /c`, PowerShell `-Command`, wrappers and `find -exec`; deeper is unparseable. */
const MAX_DEPTH = 3;
const MAX_REASONS = 8;
const REASON_MAX = 200;
/** Program names found later in a wrapper's words (a misread option value) that are classified as commands too. */
const MAX_LATER_STARTS = 4;
const NONE: Outcome = { reasons: [] };
const hit = (reason: string): Outcome => ({ reasons: [reason] });
const unreadable = (reason: string): Outcome => ({ unparseable: reason });

// Reasons are fixed PT-BR text plus names from the tables below — never text taken from the command line.
const R_WRITE_REDIRECT = 'redirecionamento grava em arquivo (> ou >>)';
const R_SQL = 'SQL destrutivo (DROP, TRUNCATE ou DELETE FROM)';
const R_DOWNLOAD_RUN = 'download executado direto num interpretador';
const R_DESTRUCTIVE_ARG = 'programa destrutivo como argumento';
const R_QUOTED_COMMAND = 'comando entre aspas';
/** Space, tab or another blank inside one word (a quoted payload). */
const hasWhitespace = (t: string): boolean => {
  for (const c of t) if (c.trim() === '') return true;
  return false;
};
/** The text up to the first blank, leading blanks skipped (no regex in this file). */
const firstToken = (t: string): string => {
  let out = '';
  for (const c of t) {
    if (c.trim() === '') {
      if (out !== '') break;
      continue;
    }
    out += c;
  }
  return out;
};

function table(groups: readonly (readonly [readonly string[], string])[]): ReadonlyMap<string, string> {
  const m = new Map<string, string>();
  for (const [names, reason] of groups) for (const name of names) m.set(name, reason);
  return m;
}
const words = (s: string): string[] => s.split(' ').filter((x) => x !== '');

/** Destructive whatever the arguments. PowerShell aliases are not here: they resolve to their cmdlets (PS_ALIASES). */
const DESTRUCTIVE = table([
  [['rm', 'rmdir', 'del', 'erase', 'rd', 'unlink', 'rimraf', 'trash', 'trash-put', 'srm', 'remove-item'], 'apaga arquivos ou pastas'],
  [['clear-content', 'truncate'], 'esvazia arquivos'],
  [['mv', 'move', 'move-item', 'ren', 'rename', 'rename-item'], 'move ou renomeia (pode sobrescrever)'],
  [['cp', 'copy', 'copy-item', 'xcopy', 'robocopy', 'rsync', 'scp', 'sftp', 'ftp', 'install'], 'copia sobrescrevendo arquivos'],
  [['tee', 'tee-object', 'out-file', 'set-content', 'add-content', 'export-csv', 'export-clixml', 'zip', 'aria2c'], 'grava sobre arquivos'],
  [['sc'], 'Set-Content no PowerShell ou controle de serviços no cmd'],
  [['expand-archive', 'patch', 'unrar', 'unar', 'cabextract', 'expand'], 'extrai ou aplica alterações sobre arquivos existentes'],
  [
    ['format', 'format-volume', 'clear-disk', 'initialize-disk', 'diskpart', 'dd', 'shred', 'wipefs', 'fdisk', 'sfdisk', 'parted', 'mkswap', 'mount', 'umount',
      'mke2fs', 'mkntfs', 'blkdiscard', 'sgdisk', 'gdisk', 'lvremove', 'vgremove', 'pvremove', 'lvreduce'],
    'mexe no disco',
  ],
  [
    [
      'kill', 'pkill', 'killall', 'taskkill', 'tskill', 'xkill', 'stop-process', 'shutdown', 'reboot', 'halt', 'poweroff', 'init', 'telinit',
      'restart-computer', 'stop-computer', 'logoff',
    ],
    'encerra processos ou a máquina',
  ],
  [
    [
      'remove-itemproperty', 'remove-service', 'new-service', 'new-localuser', 'new-itemproperty', 'new-smbshare', 'new-scheduledtask',
      'new-scheduledtaskaction', 'new-scheduledtasktrigger', 'add-mppreference', 'add-localgroupmember', 'schtasks', 'vssadmin', 'bcdedit', 'bcdboot',
      'bootrec', 'fsutil', 'wmic', 'regsvr32', 'rundll32', 'mshta', 'msiexec', 'bitsadmin', 'certutil', 'mklink', 'setx', 'set-executionpolicy', 'netsh',
      'iptables', 'ufw', 'nft', 'firewall-cmd', 'takeown', 'chattr', 'cacls', 'xcacls', 'regedit', 'dism', 'sfc', 'wevtutil', 'powercfg', 'manage-bde',
      'compact', 'subst', 'assoc', 'ftype',
    ],
    'altera o sistema, serviços ou permissões',
  ],
  [['chmod', 'chown', 'chgrp', 'setfacl', 'chcon'], 'muda permissões ou dono'],
  [['passwd', 'useradd', 'userdel', 'usermod', 'groupdel', 'chpasswd', 'adduser', 'deluser'], 'altera contas de usuário'],
  [['sudo', 'su', 'doas', 'runas', 'pkexec', 'gsudo', 'chroot'], 'executa com privilégio elevado'],
  // like `curl | sh`: a package that is not in the project's lockfile is downloaded and run (the 2026-10-04 biome incident)
  [['npx', 'pnpx', 'bunx', 'uvx'], 'pode baixar e executar um pacote'],
]);

/** Unreadable whatever the arguments: they run text as code, run another program indirectly, or edit interactively. */
const UNREADABLE = table([
  [['eval', 'invoke-expression'], 'executa texto como comando'],
  [['alias', 'unalias', 'set-alias', 'new-alias', 'import-alias', 'trap'], 'redefine comandos'],
  [
    [
      'invoke-command', 'start-job', 'start-threadjob', 'invoke-item', 'start-process', 'start', 'open', 'xdg-open', 'explorer', 'wsl', 'ssh', 'at',
      'foreach-object', 'invoke-wmimethod', 'invoke-cimmethod', 'invoke-history', 'enter-pssession', 'trace-command', 'forfiles', 'pcalua', 'conhost',
      'runonce', 'scriptrunner', 'cmstp', 'installutil', 'regasm', 'regsvcs', 'odbcconf', 'mavinject', 'winrs', 'psexec', 'script', 'unshare',
      'nsenter', 'systemd-run', 'strace', 'ltrace', 'gdb', 'watch', 'parallel', 'tmux', 'screen',
    ],
    'executa outro programa de forma indireta',
  ],
  [['vim', 'vi', 'nvim', 'emacs', 'nano', 'pico', 'micro', 'ed', 'ex', 'joe', 'hx', 'kak'], 'editor (pode gravar ou executar comandos)'],
  [['sed', 'awk', 'gawk', 'mawk', 'nawk'], 'linguagem própria que pode executar comandos'],
  [['nu', 'xonsh', 'elvish'], 'shell com sintaxe que o Jarbas não analisa'],
  [['wt', 'cross-env-shell'], 'abre um terminal ou shell que executa comandos'],
  [['wscript', 'cscript', 'batch'], 'executa um script do Windows Script Host ou agendado'],
  [['nix-shell', 'hyperfine'], 'executa texto como comando num shell'],
]);

/** Shells whose `-c` text the tokenizer can re-read (POSIX-like quoting). */
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'mksh', 'csh', 'tcsh', 'yash', 'rbash', 'posh']);
const PWSH: ReadonlySet<string> = new Set(['powershell', 'pwsh']);
/** Run the command that follows their options. */
const WRAPPERS: ReadonlySet<string> = new Set([
  'env', 'command', 'builtin', 'exec', 'nice', 'nohup', 'timeout', 'stdbuf', 'xargs', 'busybox', 'call', 'setsid', 'ionice', 'taskset',
  'unbuffer', 'caffeinate', 'flock', 'entr', 'cross-env', 'chrt', 'firejail', 'fakeroot', 'setpriv', 'numactl', 'xvfb-run', 'dotenv',
  'chronic', 'with-contenv', 'dbus-run-session', 'proot',
]);
/** A wrapper's options that take the next word as their value (so that word is not the command). */
const WRAPPER_VALUES: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  (
    [
      ['env', '-u --unset -C --chdir'],
      ['xargs', '-a -d -E -I -L -n -P -s --arg-file --delimiter --eof --replace --max-lines --max-args --max-procs --max-chars --process-slot-var'],
      ['timeout', '-s -k --signal --kill-after'],
      ['nice', '-n --adjustment'],
      ['ionice', '-c -n -p --class --classdata --pid'],
      ['taskset', '-c --cpu-list'],
      ['stdbuf', '-i -o -e --input --output --error'],
      ['exec', '-a'],
      ['caffeinate', '-t -w'],
      ['flock', '-w -E --timeout --conflict-exit-code'],
      ['fakeroot', '-l -s -i --lib --faked'],
      ['runuser', '-u -g -G -w --user --group --supp-group --whitelist-environment'],
      [
        'setpriv',
        '--reuid --regid --ruid --euid --rgid --egid --groups --inh-caps --ambient-caps --bounding-set --securebits --pdeathsig --selinux-label --apparmor-profile --landlock-access --landlock-rule',
      ],
      ['numactl', '-N -m -C -p -i -P -w --cpunodebind --membind --physcpubind --preferred --interleave --preferred-many --weighted-interleave'],
      ['xvfb-run', '-n -s -e -f -w -p --server-num --server-args --error-file --auth-file --wait --xauth-protocol'],
      ['dotenv', '-e -c -v -p'],
      ['proot', '-r -b -m -w -q -k --rootfs --bind --mount --cwd --qemu --kernel-release'],
      ['volta-run', '--node --npm --pnpm --yarn --env'],
      ['fnm-exec', '--using --shell'],
      ['conda-run', '-n -p --name --prefix --cwd'],
      ['devbox-run', '-c --config -e --env --env-file'],
      ['uv-run', '--with --with-requirements --with-editable --python -p --project --directory --env-file --extra --group --only-group --package --index --default-index --index-url --extra-index-url --find-links -f --from'],
    ] as const
  ).map(([k, v]) => [k, new Set(words(v))]),
);
/** Wrappers whose first plain word is not the command (`flock LOCKFILE cmd`, `taskset MASK cmd`). */
const WRAPPER_POSITIONALS: ReadonlyMap<string, number> = new Map([
  ['flock', 1],
  ['taskset', 1],
  ['direnv-exec', 1],
]);
const DOWNLOADERS: ReadonlySet<string> = new Set(['curl', 'wget', 'invoke-webrequest', 'invoke-restmethod', 'aria2c']);
const INLINE: ReadonlyMap<string, InlineSpec> = new Map<string, InlineSpec>([
  ['python', { short: 'c', long: [], words: [] }],
  ['pythonw', { short: 'c', long: [], words: [] }],
  ['py', { short: 'c', long: [], words: [] }],
  ['pypy', { short: 'c', long: [], words: [] }],
  ['ipython', { short: 'c', long: [], words: [] }],
  ['node', { short: 'ep', long: ['--eval', '--print'], words: [] }],
  ['nodejs', { short: 'ep', long: ['--eval', '--print'], words: [] }],
  ['tsx', { short: 'ep', long: ['--eval', '--print'], words: [] }],
  ['ts-node', { short: 'ep', long: ['--eval', '--print'], words: [] }],
  ['perl', { short: 'eE', long: [], words: [] }],
  ['ruby', { short: 'e', long: [], words: [] }],
  ['jruby', { short: 'e', long: [], words: [] }],
  ['php', { short: 'rBRE', long: [], words: [] }],
  ['lua', { short: 'e', long: [], words: [] }],
  ['julia', { short: 'e', long: ['--eval', '--print'], words: [] }],
  ['groovy', { short: 'e', long: [], words: [] }],
  ['expect', { short: 'c', long: [], words: [] }],
  ['rscript', { short: 'e', long: [], words: [] }],
  ['osascript', { short: 'e', long: [], words: [] }],
  ['bun', { short: 'e', long: ['--eval', '--print'], words: [] }],
  ['deno', { short: '', long: [], words: ['eval'] }],
]);
/** Programs that run text as code: found later in a wrapper's line (a misplaced option value), the line is unreadable. */
const INDIRECT_EXTRA: ReadonlySet<string> = new Set([
  'eval', 'invoke-expression', 'start-process', 'start-job', 'invoke-command', 'invoke-item', 'invoke-history', 'enter-pssession', 'trace-command',
  'forfiles', 'psexec', 'winrs', 'wsl', 'ssh', 'watch', 'parallel', 'nu', 'xonsh', 'elvish',
]);
/**
 * Shells, cmd, PowerShell, inline-code interpreters and the INDIRECT_EXTRA runners. Not every unreadable name: words
 * like `start` or `open` are common arguments (`timeout 60 npm start`).
 */
const indirect = (k: string): boolean => SHELLS.has(k) || PWSH.has(k) || k === 'cmd' || INLINE.has(k) || INDIRECT_EXTRA.has(k);
/** What a download must never be piped into. */
const isSink = (k: string): boolean => SHELLS.has(k) || PWSH.has(k) || k === 'cmd' || INLINE.has(k) || k === 'eval' || k === 'invoke-expression';

/** PowerShell aliases (built in, Windows PowerShell 5 and 7) of cmdlets; a name with its own meaning here keeps it. */
const PS_ALIASES: ReadonlyMap<string, string> = new Map(
  (
    [
      ['add-content', 'ac'], ['add-pssnapin', 'asnp'], ['clear-content', 'clc'], ['clear-history', 'clhy'], ['clear-host', 'cls clear'],
      ['clear-item', 'cli'], ['clear-itemproperty', 'clp'], ['clear-variable', 'clv'], ['compare-object', 'compare diff'],
      ['connect-pssession', 'cnsn'], ['convert-path', 'cvpa'], ['copy-item', 'cpi'], ['copy-itemproperty', 'cpp'],
      ['disable-psbreakpoint', 'dbp'], ['disconnect-pssession', 'dnsn'], ['enable-psbreakpoint', 'ebp'], ['enter-pssession', 'etsn'],
      ['exit-pssession', 'exsn'], ['export-alias', 'epal'], ['export-csv', 'epcsv'], ['export-pssession', 'epsn'], ['foreach-object', 'foreach'],
      ['format-custom', 'fc'], ['format-hex', 'fhx'], ['format-list', 'fl'], ['format-table', 'ft'], ['format-wide', 'fw'], ['get-alias', 'gal'],
      ['get-childitem', 'gci ls dir'], ['get-ciminstance', 'gcim'], ['get-cimclass', 'gcls'], ['get-cimsession', 'gcms'], ['get-clipboard', 'gcb'],
      ['get-command', 'gcm'], ['get-computerinfo', 'gin'], ['get-content', 'gc cat type'], ['get-history', 'ghy h history'], ['get-item', 'gi'],
      ['get-itemproperty', 'gp'], ['get-itempropertyvalue', 'gpv'], ['get-job', 'gjb'], ['get-location', 'gl pwd'], ['get-member', 'gm'],
      ['get-module', 'gmo'], ['get-process', 'gps ps'], ['get-psbreakpoint', 'gbp'], ['get-pscallstack', 'gcs'], ['get-psdrive', 'gdr'],
      ['get-pssession', 'gsn'], ['get-service', 'gsv'], ['get-timezone', 'gtz'], ['get-unique', 'gu'], ['get-variable', 'gv'],
      ['get-wmiobject', 'gwmi'], ['group-object', 'group'], ['import-alias', 'ipal'], ['import-csv', 'ipcsv'], ['import-module', 'ipmo'],
      ['import-pssession', 'ipsn'], ['invoke-cimmethod', 'icim'], ['invoke-command', 'icm'], ['invoke-expression', 'iex'],
      ['invoke-history', 'ihy r'], ['invoke-item', 'ii'], ['invoke-restmethod', 'irm'], ['invoke-webrequest', 'iwr'], ['invoke-wmimethod', 'iwmi'],
      ['measure-object', 'measure'], ['move-item', 'mi'], ['move-itemproperty', 'mp'], ['new-alias', 'nal'], ['new-ciminstance', 'ncim'],
      ['new-cimsession', 'ncms'], ['new-item', 'ni'], ['new-module', 'nmo'], ['new-psdrive', 'ndr'], ['new-pssession', 'nsn'],
      ['new-variable', 'nv'], ['out-gridview', 'ogv'], ['out-host', 'oh'], ['out-printer', 'lp'], ['pop-location', 'popd'],
      ['push-location', 'pushd'], ['receive-job', 'rcjb'], ['receive-pssession', 'rcsn'], ['remove-ciminstance', 'rcim'],
      ['remove-cimsession', 'rcms'], ['remove-item', 'ri'], ['remove-itemproperty', 'rp'], ['remove-job', 'rjb'], ['remove-module', 'rmo'],
      ['remove-psbreakpoint', 'rbp'], ['remove-psdrive', 'rdr'], ['remove-pssession', 'rsn'], ['remove-pssnapin', 'rsnp'],
      ['remove-variable', 'rv'], ['remove-wmiobject', 'rwmi'], ['rename-item', 'rni'], ['rename-itemproperty', 'rnp'], ['resolve-path', 'rvpa'],
      ['resume-job', 'rujb'], ['select-object', 'select'], ['select-string', 'sls'], ['set-alias', 'sal'], ['set-ciminstance', 'scim'],
      ['set-clipboard', 'scb'], ['set-item', 'si'], ['set-itemproperty', 'sp'], ['set-location', 'sl cd chdir'], ['set-psbreakpoint', 'sbp'],
      ['set-timezone', 'stz'], ['set-variable', 'sv set'], ['set-wmiinstance', 'swmi'], ['show-command', 'shcm'], ['sort-object', 'sort'],
      ['start-job', 'sajb'], ['start-process', 'saps'], ['start-service', 'sasv'], ['start-sleep', 'sleep'], ['stop-job', 'spjb'],
      ['stop-process', 'spps'], ['stop-service', 'spsv'], ['suspend-job', 'sujb'], ['trace-command', 'trcm'], ['wait-job', 'wjb'],
      ['where-object', 'where'], ['write-output', 'echo write'],
    ] as const
  ).flatMap(([cmdlet, aliases]) => words(aliases).map((a) => [a, cmdlet] as const)),
);
/** Cmdlet names this file knows: a reason may name them (they are table text, not command text). */
const KNOWN_CMDLETS: ReadonlySet<string> = new Set(PS_ALIASES.values());

/** Approved PowerShell verbs (Get-Verb) and the unapproved ones built-in cmdlets use. */
const PS_VERBS: ReadonlySet<string> = new Set(
  words(
    'add approve assert backup block build checkpoint clear close compare complete compress confirm connect convert convertfrom convertto copy ' +
      'debug deny deploy disable disconnect dismount edit enable enter exit expand export find format get grant group hide import initialize ' +
      'install invoke join limit lock measure merge mount move new open optimize out ping pop protect publish push read receive redo register ' +
      'remove rename repair request reset resize resolve restart restore resume revoke save search select send set show skip split start step ' +
      'stop submit suspend switch sync test trace unblock undo uninstall unlock unprotect unpublish unregister update use wait watch write sort ' +
      'where foreach tee',
  ),
);
/** Verbs that only read or display. */
const PS_SAFE_VERBS: ReadonlySet<string> = new Set(
  words(
    'get select sort measure compare convert convertfrom convertto format test resolve find search show wait watch read receive write out push pop group join split ping exit where confirm assert',
  ),
);
/** Harmless cmdlets of a verb that otherwise changes something. */
const PS_SAFE_CMDLETS: ReadonlySet<string> = new Set([
  'set-location', 'set-strictmode', 'set-variable', 'set-psreadlineoption', 'set-psdebug', 'clear-host', 'clear-variable', 'stop-transcript', 'start-sleep',
  'new-object', 'new-guid', 'new-timespan', 'new-variable', 'new-temporaryfile', 'import-csv', 'import-clixml', 'import-powershelldatafile',
  'import-localizeddata',
]);

/** Known `/` switches of cmd and Windows tools (lower case, without a `:value`); any other `/` word is a path. */
const WIN_SWITCHES: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  (
    [
      [['cmd'], '/c /k /r /s /q /d /a /u /x /y /?'],
      [['del', 'erase'], '/p /f /s /q /a /?'],
      [['rd', 'rmdir'], '/s /q /?'],
      [['dir'], '/a /b /c /d /l /n /o /p /q /r /s /t /w /x /4 /?'],
      [['copy'], '/a /b /d /v /n /y /-y /z /l /?'],
      [['xcopy'], '/a /m /d /p /s /e /v /w /c /i /q /f /l /g /h /r /t /u /k /n /o /x /y /-y /z /b /j /?'],
      [
        ['robocopy'],
        '/s /e /z /b /zb /j /sec /copyall /nocopy /secfix /timfix /purge /mir /mov /move /create /fat /256 /xj /xjd /xjf /xx /xl /xc /xn /xo /is /it /l /x /v /ts /fp /bytes /ns /nc /nfl /ndl /np /eta /njh /njs /unicode /tee /?',
      ],
      [['move'], '/y /-y /?'],
      [['attrib'], '/s /d /l /?'],
      [['tasklist'], '/s /u /p /m /svc /apps /v /fi /fo /nh /?'],
      [['taskkill'], '/s /u /p /fi /pid /im /t /f /?'],
      [['shutdown'], '/i /l /s /sg /r /g /a /p /h /hybrid /fw /e /o /m /t /d /c /f /soft /?'],
      [['where'], '/r /q /f /t /?'],
      [['findstr'], '/b /e /l /r /s /i /x /v /n /m /o /p /offline /?'],
      [['icacls'], '/grant /deny /remove /setintegritylevel /inheritance /reset /save /restore /setowner /findsid /verify /t /c /l /q /substitute /?'],
      [['cipher'], '/e /d /c /s /b /h /k /r /u /n /w /x /y /adduser /removeuser /rekey /flushcache /?'],
      [['reg'], '/v /ve /s /se /f /k /d /c /e /t /z /?'],
      [['net', 'net1'], '/add /delete /del /domain /active /y /n /yes /no /persistent /savecred /smartcard /home /grant /users /unlimited /cache /?'],
      [['takeown'], '/s /u /p /f /a /r /d /?'],
      [['mklink'], '/d /h /j /?'],
      [['format'], '/fs /v /q /c /x /p /s /a /f /t /n /r /l /?'],
      [['timeout'], '/t /nobreak /?'],
      [
        ['schtasks'],
        '/create /delete /query /change /run /end /showsid /tn /tr /sc /mo /d /m /i /st /sd /ed /et /k /du /it /z /f /ru /rp /s /u /p /xml /v1 /np /hresult /rl /delay /fo /nh /v /?',
      ],
      [['bcdedit'], '/set /deletevalue /enum /delete /create /copy /store /export /import /default /displayorder /timeout /bootsequence /v /? /f /cleanup /application /d /inherit /device'],
      [['vssadmin'], '/all /quiet /oldest /?'],
      [['compact'], '/c /u /s /a /i /f /q /exe /compactos /?'],
      [['diskpart'], '/s /?'],
      [['chkdsk'], '/f /v /r /x /i /c /b /scan /spotfix /perf /?'],
      [['type', 'ren', 'rename', 'mkdir', 'md', 'echo', 'cd', 'chdir', 'cls', 'ver', 'vol', 'whoami', 'hostname'], '/?'],
    ] as const
  ).flatMap(([names, list]) => names.map((n) => [n, new Set(words(list))] as const)),
);

const EXTENSIONS = ['.exe', '.com', '.cmd', '.bat', '.ps1'];
/** Lowercase basename (either separator) without trailing dots/spaces and without an executable extension. */
function baseName(s: string): string {
  const cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  let b = (cut >= 0 ? s.slice(cut + 1) : s).toLowerCase();
  while (b.endsWith('.') || b.endsWith(' ')) b = b.slice(0, -1);
  for (const e of EXTENSIONS) if (b.length > e.length && b.endsWith(e)) return b.slice(0, -e.length);
  return b;
}

/** `python3.12` → `python`, `php8` → `php`: only toward interpreters and shells. */
function versionless(k: string): string | undefined {
  let end = k.length;
  while (end > 0 && ((k[end - 1]! >= '0' && k[end - 1]! <= '9') || k[end - 1] === '.' || k[end - 1] === '-')) end--;
  if (end === k.length || end < 2) return undefined;
  const v = k.slice(0, end);
  return INLINE.has(v) || SHELLS.has(v) || PWSH.has(v) ? v : undefined;
}

/** A name with a meaning of its own here (so a PowerShell alias of the same name does not replace it). */
function ownMeaning(k: string): boolean {
  return (
    DESTRUCTIVE.has(k) || UNREADABLE.has(k) || RULES.has(k) || WRAPPERS.has(k) || SHELLS.has(k) || PWSH.has(k) || k === 'cmd' || INLINE.has(k)
  );
}

/** Every name a shell may run for this word (`C:\x\rm.exe`, `r\m`, `de^l`, `python3`, PowerShell's `sp`); any dangerous one counts. */
function programKeys(w: Word): string[] {
  const out = new Set<string>();
  for (const raw of [w.text.split('^').join(''), w.bare]) {
    const b = baseName(raw);
    if (b === '') continue;
    out.add(b);
    const v = versionless(b);
    if (v !== undefined) out.add(v);
  }
  for (const k of [...out]) {
    const cmdlet = PS_ALIASES.get(k);
    if (cmdlet !== undefined && !ownMeaning(k)) out.add(cmdlet);
  }
  return [...out];
}

const VARIABLE_CHARS = '$%!*?[=';
/** The tokenizer refuses these at the start of a line; inner programs (wrappers, `find -exec`) get the same check. */
function programProblem(w: Word): string | undefined {
  const t = w.bare;
  if (t === '') return 'nome de programa vazio';
  if (t === '[' || t === '[[') return undefined;
  for (let i = 0; i < t.length; i++) {
    if (t.charCodeAt(i) > 0x7e) return 'nome de programa com caractere não ASCII';
    if (VARIABLE_CHARS.includes(t[i]!)) return 'nome de programa variável, com curinga ou com =';
  }
  if (t.includes('::')) return 'chamada de método do .NET';
  return undefined;
}

const startsWithDigit = (s: string) => s.length > 0 && s[0]! >= '0' && s[0]! <= '9';
const lc = (w: Word) => w.bare.toLowerCase();
/** Only `-` starts an option; a `/` word is a switch only through WIN_SWITCHES (controller ruling: otherwise a path). */
const isOption = (s: string) => s.startsWith('-');
const nonOptions = (args: readonly Word[]) => args.filter((a) => !isOption(a.bare)).map(lc);
const has = (args: readonly Word[], ...flags: string[]) => args.some((a) => flags.includes(a.bare));
const hasPrefix = (args: readonly Word[], ...prefixes: string[]) => args.some((a) => prefixes.some((p) => a.bare.startsWith(p)));
/** A single-dash cluster (`-fd`) holding any of `letters` (case-sensitive). */
const cluster = (args: readonly Word[], letters: string) =>
  args.some((a) => a.bare.length > 1 && a.bare[0] === '-' && a.bare[1] !== '-' && [...letters].some((l) => a.bare.slice(1).includes(l)));
const when = (cond: boolean, reason: string): Outcome => (cond ? hit(reason) : NONE);
/** `subs` are table words, so the reason may name the one found. */
const anySub = (subs: readonly string[], reason: string): Rule => (args) => {
  const s = nonOptions(args).find((x) => subs.includes(x));
  return s === undefined ? NONE : hit(`${reason} (${s})`);
};
const merge = (a: Outcome, b: Outcome): Outcome =>
  'unparseable' in a ? a : 'unparseable' in b ? b : { reasons: [...a.reasons, ...b.reasons] };

/** A known `/` switch of this program (`del /q`), without a `:value`. */
function knownSwitch(key: string, w: Word): boolean {
  const l = w.text.toLowerCase();
  if (l.length < 2 || l[0] !== '/' || l.includes(':')) return false;
  if (key === 'cmd' && (l.startsWith('/c') || l.startsWith('/k') || l.startsWith('/r'))) return true; // `/cdir`: the payload is read on its own
  if (PWSH.has(key)) return psParam(l.slice(1)) !== 'unknown';
  return WIN_SWITCHES.get(key)?.has(l) ?? false;
}

/** SQL that destroys data in any argument: DROP, TRUNCATE, DELETE FROM (case-insensitive, word by word). */
function hasDestructiveSql(ws: readonly Word[]): boolean {
  let afterDelete = false;
  const token = (t: string): boolean => {
    if (t === '') return false;
    if (t === 'drop' || t === 'truncate' || (afterDelete && t === 'from')) return true;
    afterDelete = t === 'delete';
    return false;
  };
  for (const w of ws) {
    let t = '';
    for (const ch of w.bare.toLowerCase()) {
      const c = ch.charCodeAt(0);
      if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) t += ch;
      else {
        if (token(t)) return true;
        t = '';
      }
    }
    if (token(t)) return true;
  }
  return false;
}

function hasInline(args: readonly Word[], spec: InlineSpec): boolean {
  return args.some(({ bare: a }) => {
    if (spec.long.some((l) => a === l || a.startsWith(`${l}=`))) return true;
    if (spec.words.includes(a)) return true;
    return spec.short !== '' && a.length > 1 && a[0] === '-' && a[1] !== '-' && [...spec.short].some((l) => a.slice(1).includes(l));
  });
}

/**
 * A "script file" that is really the standard input or a device (`-`, `/dev/stdin`, `/dev/fd/N`, `/proc/self/fd/N`,
 * Windows `CON` and `\\.\…` / `\\?\…` paths): the code comes from elsewhere, so it cannot be read here.
 */
function isDevicePath(w: Word): boolean {
  // `text` keeps `\\` (also without cmd's carets: `^\\.\x`, `\^\.\x`); `bare` collapses it (`\\.\pipe` → `\.pipe`)
  for (const raw of [w.text, w.text.split('^').join(''), w.bare]) {
    const t = raw.toLowerCase();
    if (t === '-' || t === '/dev/stdin' || t === '/dev/tty' || t === 'con' || t === 'con:' || t === 'conin$') return true;
    if (DEVICE_PREFIXES.some((p) => t.startsWith(p))) return true;
  }
  return false;
}
const DEVICE_PREFIXES = ['/dev/fd/', '/proc/', '\\\\.\\', '\\\\?\\', '//./', '//?/', '\\.', '\\?'];

/** An interpreter at the end of a pipe with no script argument (or `-`) runs whatever text came through the pipe. */
const readsProgramFromStdin = (args: readonly Word[]): boolean => args.every((a) => isOption(a.bare)) || has(args, '-');

/** Re-reads a payload (`bash -c '…'`, `cmd /c …`, `pwsh -Command …`) as a command line of its own, one level deeper. */
function recurseText(text: string, depth: number, seen: SimpleCommand[]): Outcome {
  if (depth + 1 > MAX_DEPTH) return unreadable('comandos aninhados demais');
  const v = inspectLine(text, depth + 1, seen);
  return v.kind === 'unparseable' ? unreadable(v.reason) : { reasons: v.kind === 'destructive' ? v.reasons : [] };
}

/** Classifies words a program runs directly (wrappers, `find -exec`), one level deeper. */
function classifyInner(ws: readonly Word[], depth: number, seen: SimpleCommand[]): Outcome {
  if (depth + 1 > MAX_DEPTH) return unreadable('comandos aninhados demais');
  const inner: SimpleCommand = { words: ws, redirects: [], joinedBy: 'start', subshellPayload: false };
  seen.push(inner);
  return classifySimple(inner, depth + 1, seen, false);
}

/** A name that is dangerous by itself (table, `mkfs*`, PowerShell verb), wherever it appears. */
function nameHazard(k: string): Outcome | undefined {
  const d = DESTRUCTIVE.get(k);
  if (d !== undefined) return hit(`${d} (${k})`);
  if (k.startsWith('mkfs')) return hit('formata disco (mkfs)');
  return psVerb(k);
}

/**
 * The words of a wrapper or of a PowerShell command other than the program it runs (`skip`): a runner among them is
 * unreadable, a dangerous name counts, and a known program (git, find, a wrapper…) is classified as a command from
 * there — an option value we misread may have hidden the real command. Bounded: at most MAX_LATER_STARTS such starts.
 */
function scanLaterWords(
  ws: readonly Word[],
  isIndirect: (k: string) => boolean,
  depth: number,
  seen: SimpleCommand[],
  skip: ReadonlySet<number> = new Set(),
): Outcome {
  const reasons: string[] = [];
  let starts = 0;
  for (let i = 0; i < ws.length; i++) {
    if (skip.has(i)) continue;
    const keys = programKeys(ws[i]!);
    for (const k of keys) {
      if (isIndirect(k)) return unreadable(`comando indireto dentro de outro (${k})`);
      const n = nameHazard(k);
      if (n === undefined) continue;
      if ('unparseable' in n) return n;
      reasons.push(...n.reasons);
    }
    if (keys.some((k) => RULES.has(k) || WRAPPERS.has(k))) {
      if (++starts > MAX_LATER_STARTS) return unreadable('comandos demais dentro de outro');
      const o = classifyInner(ws.slice(i), depth, seen);
      if ('unparseable' in o) return o;
      reasons.push(...o.reasons);
    }
  }
  return { reasons };
}

/** `env`, `xargs`, `pnpm exec`…: classifies the command after the options and scans the other words. */
function wrapped(key: string, args: readonly Word[], depth: number, seen: SimpleCommand[], requireCommand = false): Outcome {
  const values = WRAPPER_VALUES.get(key);
  let positionals = WRAPPER_POSITIONALS.get(key) ?? 0;
  /** The inner program and the values of known options: not scanned as possible commands (`timeout -s KILL`). */
  const skip = new Set<number>();
  let i = 0;
  for (; i < args.length; i++) {
    const w = args[i]!;
    const a = w.bare;
    if (key === 'env' && (a.startsWith('--split-string') || (a.length > 1 && a[0] === '-' && a[1] !== '-' && a.includes('S')))) {
      return unreadable('env -S separa texto em comando');
    }
    if ((key === 'flock' || key === 'entr') && (a === '-c' || a === '-s' || a.startsWith('--command'))) return unreadable(`${key} executa texto num shell`);
    if (isOption(a) || knownSwitch(key, w)) {
      if (values?.has(a)) skip.add(++i);
      continue;
    }
    // an assignment handed to a wrapper runs code through the environment (GIT_SSH_COMMAND, PAGER, BASH_ENV, LD_PRELOAD…)
    if (isAssignment(w.text) || isAssignment(a)) return unreadable('variável de ambiente passada a outro programa (pode executar código)');
    if (startsWithDigit(a) && key !== 'flock') continue;
    if (positionals > 0) {
      positionals--;
      continue;
    }
    break;
  }
  // a runner (mise, nvm, volta, conda…) without a command we can see: unreadable (fail closed)
  if (i >= args.length) return requireCommand ? unreadable('executor sem comando visível') : NONE;
  // xargs builds the command from its input: a shell or interpreter there runs input text
  if (key === 'xargs' && programKeys(args[i]!).some(indirect)) return unreadable('xargs passa texto da entrada para um shell');
  const inner = classifyInner(args.slice(i), depth, seen);
  if ('unparseable' in inner) return inner;
  skip.add(i);
  return merge(inner, scanLaterWords(args, indirect, depth, seen, skip));
}

const SHELL_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
/**
 * `bash -c 'text'` (also `-lc`, `-ec`, `-c -- 'text'`, fish's `--command[=text]`): the text is classified. A script
 * file is project code (safe here; the gate checks its path); no script (`-s`, `-i`, the standard input) is unreadable.
 */
function classifyShell(args: readonly Word[], depth: number, seen: SimpleCommand[]): Outcome {
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const a = w.bare;
    if (a.startsWith('--command=')) return recurseText(w.text.slice(w.text.indexOf('=') + 1), depth, seen);
    const short = a.length > 1 && a[0] === '-' && a[1] !== '-';
    if (a === '--command' || (short && a.includes('c'))) {
      const k = args[i + 1]?.bare === '--' ? i + 2 : i + 1;
      const script = args[k];
      return script ? recurseText(script.text, depth, seen) : unreadable('shell -c sem comando');
    }
    if (short && (a.includes('s') || a.includes('i'))) break; // -s / -i: commands from the standard input
    if (SHELL_VALUE_OPTIONS.has(a)) {
      i++;
      continue;
    }
    // a script file is project code (like `pnpm test`): the gate checks its path
    if (a === '--') return args[i + 1] === undefined ? unreadable('shell sem script nem -c: lê a entrada padrão') : NONE;
    if (!(a.startsWith('-') || a.startsWith('+'))) return NONE;
  }
  return unreadable('shell sem script nem -c: lê a entrada padrão');
}

/** `cmd /c …`, `/k`, `/r` (also glued: `/cdel x`) after known switches: the rest of the line is classified. */
function classifyCmd(args: readonly Word[], depth: number, seen: SimpleCommand[]): Outcome {
  for (let i = 0; i < args.length; i++) {
    const l = lc(args[i]!);
    if (l.startsWith('/c') || l.startsWith('/k') || l.startsWith('/r')) {
      const rest = [args[i]!.text.slice(2), ...args.slice(i + 1).map((w) => w.text)].filter((s) => s !== '').join(' ');
      return rest === '' ? unreadable('cmd /c sem comando') : recurseText(rest, depth, seen);
    }
    const valued = l.length > 3 && l[0] === '/' && 'efvt'.includes(l[1]!) && l[2] === ':'; // /e:on /f:off /v:on /t:0a
    if (!valued && !knownSwitch('cmd', args[i]!)) return unreadable('cmd com argumento que o Jarbas não reconhece antes de /c');
  }
  return unreadable('cmd sem /c: lê comandos da entrada padrão');
}

type PsParam = 'stdin' | 'command' | 'encoded' | 'file' | 'value' | 'flag' | 'unknown';
const PS_VALUE_PARAMS = [
  'windowstyle', 'inputformat', 'outputformat', 'version', 'psconsolefile', 'configurationname', 'settingsfile', 'workingdirectory', 'custompipename',
];
const PS_FLAG_PARAMS = ['noprofile', 'noninteractive', 'nologo', 'noexit', 'sta', 'mta', 'login', 'interactive', 'help'];
const PS_VALUE_ALIASES: ReadonlySet<string> = new Set(['w', 'v', 'wd', 'of', 'o', 'if', 'inp', 'config', 'settings']);
const PS_FLAG_ALIASES: ReadonlySet<string> = new Set(['nop', 'noni', 'nol', 'noe', 'l', 'i', 'h', '?']);
/** What powershell / pwsh does with a parameter name (lower case, without its `-`, `--` or `/`; any unique prefix). */
function psParam(o: string): PsParam {
  if (o === '') return 'stdin';
  if ('command'.startsWith(o) || 'commandwithargs'.startsWith(o) || o === 'cwa') return 'command';
  if (o === 'ep' || o.startsWith('ex')) return 'value'; // -ExecutionPolicy
  if (o.startsWith('e')) return 'encoded'; // -EncodedCommand, -ec, -EncodedArguments
  if ('file'.startsWith(o)) return 'file';
  if (PS_VALUE_ALIASES.has(o) || PS_VALUE_PARAMS.some((p) => p.startsWith(o))) return 'value';
  if (PS_FLAG_ALIASES.has(o) || (o.length >= 2 && PS_FLAG_PARAMS.some((p) => p.startsWith(o)))) return 'flag';
  return 'unknown';
}
/**
 * powershell / pwsh: `-Command` (any prefix) or, for Windows PowerShell, the first positional word starts the command.
 * A script file (`-File x.ps1`, pwsh's positional word) is project code; `-EncodedCommand`, the standard input and
 * unknown options are unreadable.
 */
function classifyPowershell(key: string, args: readonly Word[], depth: number, seen: SimpleCommand[]): Outcome {
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const raw = w.bare;
    let name: string | undefined;
    if (raw.startsWith('--')) name = raw.slice(2).toLowerCase();
    else if (raw.startsWith('-')) name = raw.slice(1).toLowerCase();
    else if (raw.startsWith('/') && psParam(raw.slice(1).toLowerCase()) !== 'unknown') name = raw.slice(1).toLowerCase();
    if (name === undefined) {
      // pwsh runs a positional word as a script file (project code, path-checked by the gate); Windows PowerShell as a command
      return key === 'pwsh' ? NONE : psCommand(args, args.slice(i), depth, seen);
    }
    switch (psParam(name)) {
      case 'stdin':
        return unreadable('comando lido da entrada padrão');
      case 'command': {
        const rest = args.slice(i + 1);
        if (rest.length === 0 || rest[0]!.bare === '-') return unreadable('powershell -Command sem texto legível');
        return psCommand(args, rest, depth, seen);
      }
      case 'encoded':
        return unreadable('comando codificado (-EncodedCommand)');
      case 'file': {
        const file = args[i + 1]?.bare;
        return file === undefined || file === '-' ? unreadable('powershell -File sem arquivo: lê a entrada padrão') : NONE;
      }
      case 'value':
        i++;
        break;
      case 'flag':
        break;
      default:
        return unreadable('opção do PowerShell que o Jarbas não reconhece');
    }
  }
  return unreadable('powershell sem comando: lê a entrada padrão');
}
/** The words PowerShell runs as a command, classified as a line; every other word is scanned (a misplaced value option). */
function psCommand(all: readonly Word[], command: readonly Word[], depth: number, seen: SimpleCommand[]): Outcome {
  const scan = scanLaterWords(all, (k) => INDIRECT_EXTRA.has(k), depth, seen, new Set([all.length - command.length]));
  if ('unparseable' in scan) return scan;
  return merge(recurseText(command.map((w) => w.text).join(' '), depth, seen), scan);
}

/** A `git checkout` argument that names files, not a branch: `.`, `:/`, `./x`, `src/`, globs. */
function isPathspec(p: string): boolean {
  if (p === '.' || p === '..' || p.startsWith(':') || p.startsWith('./') || p.startsWith('.\\') || p.startsWith('../') || p.startsWith('..\\')) return true;
  if (p.endsWith('/') || p.endsWith('\\')) return true;
  for (let i = 0; i < p.length; i++) if (p[i] === '*' || p[i] === '?' || p[i] === '[') return true;
  return false;
}

const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix']);
const GIT_ALWAYS: ReadonlySet<string> = new Set(['clean', 'rebase', 'filter-branch', 'filter-repo', 'update-ref', 'prune']);
const GIT_CONFIG = 'git config altera a configuração (pode executar código)';
/** `--o`, `--ou`, `--out`… (an abbreviation of `--output`, with or without `=value`). */
function isOutputPrefix(t: string): boolean {
  if (!t.startsWith('--')) return false;
  const eq = t.indexOf('=');
  const name = t.slice(2, eq < 0 ? undefined : eq);
  return name.length >= 1 && 'output'.startsWith(name);
}
const GIT_RUNS = 'git executa um comando externo';
function git(args: readonly Word[], depth: number, seen: SimpleCommand[]): Outcome {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!.bare;
    if (a === '-c' || (a.startsWith('-c') && !a.startsWith('--')) || a.startsWith('--config-env') || a.startsWith('--exec-path')) {
      return hit('git com configuração ou executável na linha de comando');
    }
    if (GIT_VALUE_OPTIONS.has(a)) {
      i += 2;
      continue;
    }
    if (!isOption(a)) break;
    i++;
  }
  const sub = args[i]?.bare;
  if (sub === undefined) return NONE;
  const rest = args.slice(i + 1);
  const plain = nonOptions(rest);
  const first = plain[0];
  if (hasPrefix(rest, '--upload-pack', '--receive-pack', '--exec') || rest.some((a) => lc(a).startsWith('ext::'))) return unreadable(GIT_RUNS);
  if (GIT_ALWAYS.has(sub)) return hit(`git ${sub} reescreve ou apaga`);
  // `--output=<file>` (log, diff, show…) overwrites the file; display options sharing the prefix confirm too (conservative)
  // git takes unambiguous prefixes of long options: `--out=x`, `--o x` may be `--output` too
  if (hasPrefix(rest, '--output') || rest.some((w) => isOutputPrefix(w.bare))) return hit('git --output grava arquivo');
  switch (sub) {
    case 'format-patch':
      return hit('git format-patch grava arquivos de patch');
    case 'bundle':
      return when(first === 'create', 'git bundle create grava arquivo');
    case 'push':
      return when(
        has(rest, '--force', '--delete', '--mirror', '--prune', '--force-if-includes') ||
          hasPrefix(rest, '--force-with-lease') ||
          cluster(rest, 'fd') ||
          rest.some((a) => !isOption(a.bare) && (a.bare.startsWith('+') || a.bare.startsWith(':'))),
        'git push que força, apaga ou espelha refs',
      );
    case 'reset':
      return when(has(rest, '--hard', '--merge'), 'git reset --hard descarta alterações');
    case 'checkout':
      return when(
        has(rest, '--', '--force', '--ours', '--theirs', '--patch', '--no-overlay') ||
          cluster(rest, 'fBp') ||
          hasPrefix(rest, '--pathspec-from-file') ||
          plain.some(isPathspec) ||
          (plain.length >= 2 && !has(rest, '-b', '--orphan')),
        'git checkout que descarta alterações',
      );
    case 'restore':
      return when(!(has(rest, '--staged', '-S') && !has(rest, '--worktree', '-W')), 'git restore descarta alterações');
    case 'switch':
      return when(has(rest, '--discard-changes', '--force', '--force-create') || cluster(rest, 'fC'), 'git switch que descarta alterações');
    case 'branch':
      return when(has(rest, '--delete', '--force') || cluster(rest, 'DdMCf'), 'git branch que apaga ou sobrescreve');
    case 'tag':
      return when(has(rest, '--delete', '--force') || cluster(rest, 'df'), 'git tag que apaga ou sobrescreve');
    case 'stash':
      return when(first === 'drop' || first === 'clear', 'git stash drop/clear apaga');
    case 'reflog':
      return when(first === 'expire' || first === 'delete', 'git reflog expire apaga histórico');
    case 'gc':
      return when(hasPrefix(rest, '--prune'), 'git gc --prune apaga objetos');
    case 'worktree':
      return when(first === 'remove' || first === 'prune', 'git worktree remove apaga');
    case 'read-tree':
      return when(has(rest, '--reset') || cluster(rest, 'u'), 'git read-tree sobrescreve a árvore de trabalho');
    case 'checkout-index':
      return when(has(rest, '--force') || cluster(rest, 'f'), 'git checkout-index -f sobrescreve arquivos');
    case 'lfs':
      return when(first === 'prune', 'git lfs prune apaga objetos');
    case 'merge':
    case 'am':
    case 'cherry-pick':
    case 'revert':
      return when(has(rest, '--abort'), 'git --abort descarta alterações em andamento');
    case 'notes':
      return when(first === 'remove' || first === 'prune', 'git notes remove apaga');
    case 'rm':
      return when(!has(rest, '--cached'), 'git rm apaga arquivos');
    case 'mv':
      return when(has(rest, '--force') || cluster(rest, 'f'), 'git mv -f sobrescreve');
    case 'submodule':
      if (first === 'foreach') return unreadable('git submodule foreach executa comandos');
      return when(first === 'deinit', 'git submodule deinit apaga');
    case 'symbolic-ref':
      return when(has(rest, '-d', '--delete') || plain.length >= 2, 'git symbolic-ref grava ou apaga uma ref');
    case 'replace':
      return when(!(rest.length === 0 || has(rest, '-l', '--list')), 'git replace altera ou apaga substituições');
    case 'apply':
      return when(
        !(has(rest, '--check', '--stat', '--numstat', '--summary') && !has(rest, '--apply', '--index', '--cached', '-3', '--3way')),
        'git apply altera arquivos',
      );
    case 'archive':
      return when(has(rest, '-o') || hasPrefix(rest, '--output'), 'git archive grava arquivo');
    case 'clone':
    case 'init':
      if (sub === 'clone' && has(rest, '-u')) return unreadable(GIT_RUNS);
      return when(has(rest, '-c') || hasPrefix(rest, '--config', '--template', '-c'), 'git com configuração ou modelos que executam código');
    case 'bisect': {
      const run = rest.findIndex((a) => a.bare === 'run');
      return run < 0 || first !== 'run' ? NONE : classifyInner(rest.slice(run + 1), depth, seen);
    }
    case 'difftool':
    case 'mergetool':
      return has(rest, '-x', '-t') || hasPrefix(rest, '--extcmd', '--tool') ? unreadable(GIT_RUNS) : NONE;
    case 'grep':
      return hasPrefix(rest, '-O', '--open-files-in-pager') ? unreadable(GIT_RUNS) : NONE;
    case 'config': {
      if (has(rest, '--unset', '--unset-all', '--add', '--replace-all', '--rename-section', '--remove-section', '-e', '--edit')) return hit(GIT_CONFIG);
      return when(plain[0] === 'set' || plain[0] === 'unset' || plain.length >= 2, GIT_CONFIG);
    }
    default:
      return NONE;
  }
}

/** The command after `flag` runs once per file: a shell there gets file names as code; otherwise it is classified. */
function execs(args: readonly Word[], at: number, end: number, label: string, depth: number, seen: SimpleCommand[]): Outcome {
  if (end <= at + 1) return unreadable(`${label} sem comando`);
  const inner = args.slice(at + 1, end);
  if (programKeys(inner[0]!).some(indirect)) return unreadable(`${label} passa nomes de arquivo para um shell`);
  return classifyInner(inner, depth, seen);
}

const FIND_EXEC: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const find: Rule = (args, depth, seen) => {
  const reasons: string[] = [];
  if (has(args, '-delete')) reasons.push('find -delete apaga arquivos');
  if (has(args, '-fprint', '-fprint0', '-fprintf', '-fls')) reasons.push('find grava arquivo');
  for (let i = 0; i < args.length; i++) {
    if (!FIND_EXEC.has(args[i]!.bare)) continue;
    let j = i + 1;
    while (j < args.length && args[j]!.bare !== ';' && args[j]!.bare !== '+') j++;
    const o = execs(args, i, j, 'find -exec', depth, seen);
    if ('unparseable' in o) return o;
    reasons.push(...o.reasons);
    i = j;
  }
  return { reasons };
};
const fd: Rule = (args, depth, seen) => {
  const at = args.findIndex((a) => a.bare === '-x' || a.bare === '-X' || a.bare === '--exec' || a.bare === '--exec-batch');
  return at < 0 ? NONE : execs(args, at, args.length, 'fd -x', depth, seen);
};

const ICACLS_CHANGES = ['/reset', '/grant', '/remove', '/deny', '/setowner', '/restore', '/setintegritylevel', '/inheritance', '/save', '/substitute'];
const NET_READS: ReadonlySet<string> = new Set(['view', 'statistics', 'stats', 'help', 'helpmsg']);
const PUBLISH = ['publish', 'unpublish', 'deprecate', 'dist-tag', 'owner', 'access', 'token'];
const CONTAINER_CHANGES = ['rm', 'rmi', 'prune', 'kill', 'down', 'cp'];
const PACKAGE_REMOVALS = ['remove', 'uninstall', 'purge', 'autoremove', 'erase', 'rm', 'un'];
const TAR_WRITE = 'xcruA';
const TAR_LONG = ['--extract', '--get', '--create', '--append', '--update', '--delete', '--catenate', '--concatenate'];
const TAR_RUNS = ['--to-command', '--checkpoint-action', '--use-compress-program', '--rsh-command', '--info-script', '--new-volume-script'];
const LINK_TYPES = ['symboliclink', 'junction', 'hardlink'];
/** pnpm / yarn / bun subcommands of their own; any other word runs a package script or an installed binary. */
const PM_OWN: ReadonlySet<string> = new Set(
  words(
    'install i add remove rm uninstall un update up upgrade outdated list ls ll la why info view audit run run-script test t start init import ' +
      'link ln unlink prune store config c get set root bin env rebuild rb fetch dedupe licenses setup help cache version pack node patch ' +
      'patch-commit recursive outdated plugin constraints upgrade-interactive',
  ),
);

/** `config` / `pkg` actions that write `.npmrc` (user or project) or `package.json`, e.g. `script-shell` or `scripts.*`. */
const PM_CONFIG_WRITES: ReadonlySet<string> = new Set(['set', 'delete', 'rm', 'unset', 'edit', 'fix']);
/** `npm config` / `npm pkg` and the abbreviations npm accepts. */
const PM_CONFIG_SUBS: ReadonlySet<string> = new Set(['config', 'c', 'con', 'conf', 'confi', 'pkg', 'pk']);

/**
 * npm, pnpm, yarn, bun: publishing and configuration writes (`config set`, `set`, `pkg set`) are destructive; `dlx` / `x` / `create` (and `npm exec`, `npm init <pkg>`) may download
 * a package and run it (destructive, like `curl | sh`); `exec` and, for pnpm/yarn/bun, an unknown subcommand run an
 * installed binary, which is classified.
 */
const packageManager =
  (pm: string): Rule =>
  (args, depth, seen) => {
    const pub = nonOptions(args).find((s) => PUBLISH.includes(s));
    if (pub !== undefined) return hit(`publica ou altera pacote (${pub})`);
    const at = args.findIndex((a) => !isOption(a.bare));
    if (at < 0) return NONE;
    const sub = lc(args[at]!);
    const after = args.slice(at + 1);
    // `config`/`pkg` (or an abbreviation) anywhere — global options with values (`-w a`, `--location user`) may come
    // first — followed by any write action
    const cfg = args.findIndex((w) => PM_CONFIG_SUBS.has(lc(w)));
    const writesConfig =
      sub === 'set' || sub === 'set-script' || (cfg >= 0 && args.slice(cfg + 1).some((w) => PM_CONFIG_WRITES.has(lc(w))));
    if (writesConfig) return hit(`altera a configuração do gerenciador de pacotes ou do package.json (${pm})`);
    const downloads =
      sub === 'dlx' || sub === 'x' || sub === 'create' || (pm === 'npm' && (sub === 'exec' || (sub === 'init' && nonOptions(after).length > 0)));
    if (downloads) return merge(hit(`pode baixar e executar um pacote (${pm} ${sub})`), sub === 'create' || sub === 'init' ? NONE : wrapped('', after, depth, seen));
    if (sub === 'exec') return wrapped('', after, depth, seen);
    if (pm === 'npm' || PM_OWN.has(sub)) return NONE;
    return wrapped('', args.slice(at), depth, seen);
  };
const container: Rule = (args) => {
  const plain = nonOptions(args);
  if (plain.includes('exec') || plain.includes('run')) return unreadable('executa comando dentro do contêiner');
  const sub = plain.find((s) => CONTAINER_CHANGES.includes(s));
  return sub === undefined ? NONE : hit(`apaga contêineres, imagens, volumes ou redes (${sub})`);
};
const kubectl: Rule = (args, depth, seen) => {
  const plain = nonOptions(args);
  if (plain.includes('exec')) return unreadable('executa comando dentro do cluster');
  const scaleToZero = has(args, '--replicas=0') || args.some((a, i) => a.bare === '--replicas' && args[i + 1]?.bare === '0');
  const force = args.some((a) => a.bare === '--force' || (a.bare.startsWith('--force=') && a.bare !== '--force=false'));
  if (plain.includes('apply') || (plain.includes('replace') && force) || (plain.includes('scale') && scaleToZero)) {
    return hit('altera ou apaga recursos do cluster');
  }
  return anySub(['delete', 'drain'], 'apaga recursos do cluster')(args, depth, seen);
};
/**
 * Network writes (decided 2026-11-02): an HTTP request with method DELETE, PUT or PATCH can delete or overwrite data on
 * a server, so it is destructive like `rm`. GET and HEAD stay as they were; POST too (it is how most forms and read-only
 * APIs are called, and `-d`/`--data` already implies it), by decision — only the three methods below count.
 */
const NET_WRITE_METHODS: ReadonlySet<string> = new Set(['delete', 'put', 'patch']);
/** What the method option's value is read as: a write method, a value no one can read (`$m`), or harmless. */
export type NetMethod = 'DELETE' | 'PUT' | 'PATCH' | 'unknown';
function netMethodOf(value: string | undefined): NetMethod | undefined {
  if (value === undefined) return undefined;
  const m = value.trim().toLowerCase();
  if (NET_WRITE_METHODS.has(m)) return m.toUpperCase() as NetMethod;
  return m.includes('$') || m.includes('%') ? 'unknown' : undefined;
}
/** True if `name` is `full` or an unambiguous-looking abbreviation of it (curl, wget and PowerShell take prefixes). */
const abbreviates = (name: string, full: string, min: number): boolean => name.length >= min && full.startsWith(name);

/**
 * The write method an HTTP client's arguments ask for, whatever the spelling: curl `-X DELETE`, `-XDELETE`, `-sSX PUT`,
 * `--request=PATCH`, `--req DELETE`; wget `--method=PUT`; PowerShell `-Method Delete`, `-Method:Put`, `-Me Patch`,
 * `-CustomMethod DELETE` (quotes are already gone in `bare`). `-T` / `--upload-file` is a PUT (curl only: `upload`).
 * A method the line does not spell out (`-X $m`) is `unknown` and counts too. The first match wins.
 */
export function httpWriteMethod(args: readonly Word[], upload = false): NetMethod | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!.bare;
    const next = args[i + 1]?.bare;
    if (a.length < 2 || a[0] !== '-') continue;
    if (a[1] === '-') {
      const eq = a.indexOf('=');
      const name = (eq < 0 ? a.slice(2) : a.slice(2, eq)).toLowerCase();
      if (abbreviates(name, 'request', 3) || abbreviates(name, 'method', 3)) {
        const m = netMethodOf(eq < 0 ? next : a.slice(eq + 1));
        if (m) return m;
      }
      if (upload && abbreviates(name, 'upload-file', 3)) return 'PUT';
      continue;
    }
    // PowerShell: `-Method Delete`, `-Method:Put`, `-Me Patch`, `-CustomMethod DELETE`
    const colon = a.indexOf(':');
    const pname = (colon < 0 ? a.slice(1) : a.slice(1, colon)).toLowerCase();
    if (abbreviates(pname, 'method', 2) || abbreviates(pname, 'custommethod', 2)) {
      const m = netMethodOf(colon < 0 ? next : a.slice(colon + 1));
      if (m) return m;
    }
    // curl short options, alone or in a cluster: `-X DELETE`, `-XDELETE`, `-sSX PUT`
    const x = a.indexOf('X');
    if (x > 0) {
      const glued = a.slice(x + 1);
      const m = netMethodOf(glued !== '' ? glued : next);
      if (m) return m;
    }
    // `-T file` uploads with PUT; a word that already has `-X` spells its own method (`-XGET` holds a T)
    if (upload && x <= 0 && a.indexOf('T') > 0 && !a.includes(':')) return 'PUT';
  }
  return undefined;
}
const netWriteReason = (m: NetMethod): string =>
  m === 'unknown' ? 'requisição HTTP com método que o Jarbas não consegue ler (pode ser DELETE, PUT ou PATCH)' : `requisição HTTP ${m} altera ou apaga dados no servidor`;
const netWrite = (args: readonly Word[], upload = false): Outcome => {
  const m = httpWriteMethod(args, upload);
  return m === undefined ? NONE : hit(netWriteReason(m));
};
/** httpie / xh: the method is the first word that is not an option (`http DELETE api/x`, `http -f PUT url`). */
const HTTPIE_PROGRAMS: ReadonlySet<string> = new Set(['http', 'https', 'httpie', 'xh', 'xhs']);
const httpie: Rule = (args) => {
  // an option's value (`-a user:pass`, `--session x`) may come first: look at the first three plain words; a path or a
  // `key=value` item after the method is data
  const plain = args.filter((w) => !isOption(w.bare)).slice(0, 3);
  for (const [i, w] of plain.entries()) {
    const m = netMethodOf(w.bare);
    if (m === 'unknown' && i > 0) continue;
    if (m !== undefined) return hit(netWriteReason(m));
  }
  return NONE;
};
const webOut: Rule = (args) =>
  merge(
    when(
      args.some((a) => {
        const l = lc(a);
        return l.startsWith('-o') && !l.startsWith('-outv') && l !== '-ov';
      }),
      'download grava arquivo (-OutFile)',
    ),
    netWrite(args),
  );
const net: Rule = (args) => when(args.length > 0 && !NET_READS.has(lc(args[0]!)), 'altera contas, compartilhamentos ou serviços (net)');
/** gzip and friends replace the file they read, unless writing to the standard output, listing or testing. */
const compressor: Rule = (args) =>
  when(
    !(nonOptions(args).length === 0 || has(args, '--stdout', '--to-stdout', '--list', '--test') || cluster(args, 'clt')),
    'comprime ou descomprime substituindo o arquivo',
  );
const removal = anySub(PACKAGE_REMOVALS, 'remove pacotes');
/** `poetry run x`, `bundle exec x`…: the words after the subcommand are a command (classified). */
/**
 * The first word equal to the subcommand, wherever it is: global options with values (`poetry -C dir run`,
 * `bundle _2.0_ exec`, `uv --directory x run`) cannot hide it.
 */
const subAt = (args: readonly Word[], sub: string): number => args.findIndex((a) => lc(a) === sub);
const runSub =
  (sub: string): Rule =>
  (args, depth, seen) => {
    const at = subAt(args, sub);
    return at >= 0 ? wrapped('', args.slice(at + 1), depth, seen) : NONE;
  };
const uv: Rule = (args, depth, seen) => {
  const plain = nonOptions(args);
  if (plain[0] === 'tool' && (plain[1] === 'run' || plain[1] === 'install')) return hit('pode baixar e executar um pacote (uv tool)');
  const at = subAt(args, 'run');
  if (at < 0) return when(plain[0] === 'remove' || (plain[0] === 'pip' && plain[1] === 'uninstall'), 'remove pacotes (uv)');
  const after = args.slice(at + 1);
  const inner = wrapped('uv-run', after, depth, seen);
  return hasPrefix(after, '--with') ? merge(hit('pode baixar e executar um pacote (uv run --with)'), inner) : inner;
};
/**
 * Toolchain runners (Task 17 review): `<runner> <sub> [options] cmd…` runs the command after the runner's own options
 * and selectors; no visible command is unreadable.
 */
const subRunner =
  (subs: readonly string[], key: string): Rule =>
  (args, depth, seen) => {
    const at = args.findIndex((a) => subs.includes(lc(a)));
    return at >= 0 ? wrapped(key, args.slice(at + 1), depth, seen, true) : NONE;
  };
/** `mise exec|x [tool@version…] -- cmd`: the command follows `--`; without it tools and command cannot be told apart. */
const mise: Rule = (args, depth, seen) => {
  const at = args.findIndex((a) => lc(a) === 'exec' || lc(a) === 'x');
  if (at < 0) return NONE;
  const rest = args.slice(at + 1);
  const dd = rest.findIndex((a) => a.bare === '--');
  if (dd < 0 || dd === rest.length - 1) return unreadable('mise exec sem -- seguido do comando');
  return merge(classifyInner(rest.slice(dd + 1), depth, seen), scanLaterWords(rest.slice(0, dd), indirect, depth, seen));
};
const NVM_VERSION_WORDS: ReadonlySet<string> = new Set(['node', 'stable', 'unstable', 'iojs', 'system', 'default', 'current']);
const nvmVersion = (t: string): boolean => isDigit(t[0]) || (t[0] === 'v' && isDigit(t[1])) || t.startsWith('lts/') || NVM_VERSION_WORDS.has(t);
/** `nvm exec [version] cmd` runs cmd; `nvm run [version] args` runs node with args (`-e` included). */
const nvm: Rule = (args, depth, seen) => {
  const at = args.findIndex((a) => !isOption(a.bare));
  if (at < 0) return NONE;
  const sub = lc(args[at]!);
  if (sub !== 'exec' && sub !== 'run') return NONE;
  const rest = args.slice(at + 1);
  let i = 0;
  while (i < rest.length && isOption(rest[i]!.bare)) i++;
  if (i < rest.length && nvmVersion(lc(rest[i]!))) i++;
  const inner = rest.slice(i);
  if (sub === 'run') return classifyInner([{ text: 'node', bare: 'node' }, ...inner], depth, seen);
  if (inner.length === 0 || isOption(inner[0]!.bare)) return unreadable('nvm exec sem comando visível');
  return classifyInner(inner, depth, seen);
};
const COREPACK_OWN: ReadonlySet<string> = new Set(['enable', 'disable', 'prepare', 'install', 'pack', 'use', 'up', 'cache', 'hydrate']);
const COREPACK_MANAGERS: ReadonlySet<string> = new Set(['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'yarnpkg']);
/** `corepack <manager> …` runs that package manager (`corepack pnpm dlx`, `corepack npx`); its own subcommands are safe. */
const corepack: Rule = (args, depth, seen) => {
  const at = args.findIndex((a) => !isOption(a.bare));
  if (at < 0) return NONE;
  const sub = lc(args[at]!);
  if (COREPACK_OWN.has(sub)) return NONE;
  if (!COREPACK_MANAGERS.has(sub)) return unreadable('corepack com gerenciador desconhecido ou com versão');
  return classifyInner(args.slice(at), depth, seen);
};

/** Cloud and hosting CLIs: deleting or terminating resources. */
const CLOUD_CHANGES: ReadonlySet<string> = new Set(['rm', 'rb', 'del', 'purge', 'mv', 'cp', 'sync', 'rsync']);
const cloud: Rule = (args) =>
  when(
    nonOptions(args).some(
      (x) => CLOUD_CHANGES.has(x) || x.startsWith('delete') || x.startsWith('terminate') || x.startsWith('remove'),
    ) || has(args, '--delete', '--delete-removed', '--delete-destination'),
    'apaga, move ou sobrescreve recursos na nuvem',
  );
/** `gh api` with fields, a body, a method or GraphQL may write; aliases redefine commands; extensions are downloaded code. */
const gh: Rule = (args) => {
  const plain = nonOptions(args);
  if (plain[0] === 'api') {
    const writes = args.some((a) => {
      const b = a.bare;
      if (b.startsWith('--input') || b.startsWith('--method') || b.startsWith('--field') || b.startsWith('--raw-field')) return true;
      return b.length >= 2 && b[0] === '-' && b[1] !== '-' && (b[1] === 'f' || b[1] === 'F' || b[1] === 'X');
    });
    return when(writes || plain.includes('graphql'), 'gh api pode alterar ou apagar recursos no GitHub');
  }
  if (plain[0] === 'alias' && (plain[1] === 'set' || plain[1] === 'import')) return hit('gh alias redefine comandos');
  if ((plain[0] === 'extension' || plain[0] === 'extensions' || plain[0] === 'ext') && (plain[1] === 'install' || plain[1] === 'upgrade')) {
    return hit('pode baixar e executar um pacote (gh extension)');
  }
  return when(plain.some((x) => x.startsWith('delete') || x === 'archive'), 'apaga ou altera recursos no GitHub');
};
/** Hosting CLIs, colon subcommands included (`heroku pg:reset`, `netlify sites:delete`). */
const HOSTING_CHANGES: ReadonlySet<string> = new Set(['destroy', 'delete', 'remove', 'rm', 'reset', 'purge', 'down', 'drop', 'wipe']);
/** Subcommands that run a project command locally with the service's environment (classified). */
const HOSTING_LOCAL_RUN: ReadonlyMap<string, string> = new Map([
  ['railway', 'run'],
  ['heroku', 'local:run'],
]);
const hosting =
  (name: string): Rule =>
  (args, depth, seen) => {
    const plain = nonOptions(args);
    const local = HOSTING_LOCAL_RUN.get(name);
    const at = local === undefined ? -1 : subAt(args, local);
    if (at >= 0) return wrapped('', args.slice(at + 1), depth, seen);
    // remote shells, consoles, `heroku run`, `netlify dev --command`, SQL execution: not readable here
    const remote =
      plain.includes('execute') ||
      plain.includes('ssh') ||
      plain.includes('console') ||
      plain.some((x) => x === 'run' || x.startsWith('run:')) ||
      (plain.includes('dev') && (has(args, '-c') || hasPrefix(args, '--command')));
    if (remote) return unreadable('executa comandos no serviço ou num shell remoto');
    return hostingChanges(args);
  };
const hostingChanges = (args: readonly Word[]): Outcome => {
  const plain = nonOptions(args);
  return when(
    plain.some((x) => HOSTING_CHANGES.has(x.slice(x.lastIndexOf(':') + 1))) || has(args, '--force-reset', '--accept-data-loss'),
    'apaga ou reinicia recursos de hospedagem ou do banco',
  );
};
const infra =
  (subs: readonly string[]): Rule =>
  (args, depth, seen) => {
    const plain = nonOptions(args);
    if (plain[0] === 'state' && ['rm', 'mv', 'push', 'replace-provider'].includes(plain[1] ?? '')) return hit('altera o estado da infraestrutura');
    return anySub(subs, 'altera ou destrói infraestrutura')(args, depth, seen);
  };
/** Database clients: a script file, or a meta-command that runs the shell or writes files, cannot be read here. */
const DB_CLIENTS: ReadonlySet<string> = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'mongosh', 'mongo', 'sqlplus', 'clickhouse-client', 'cqlsh', 'redis-cli', 'duckdb',
]);
const DB_INFO: ReadonlySet<string> = new Set(['--version', '-V', '--help', '-?', '-l', '--list']);
/**
 * Database clients are never judged by their SQL (`COPY … TO PROGRAM`, `xp_cmdshell`, `\!`, `.shell`, `INTO OUTFILE`,
 * `FLUSHALL`…): any query, script or session is unparseable; only version/help/list are safe.
 */
const dbClient: Rule = (args) =>
  args.length > 0 && args.every((a) => DB_INFO.has(a.bare)) ? NONE : unreadable('cliente de banco de dados: consulta ou sessão que o Jarbas não analisa');

const tar: Rule = (args) => {
  if (hasPrefix(args, ...TAR_RUNS) || has(args, '-I', '-F')) return unreadable('tar executa um programa');
  const first = args[0]?.bare ?? '';
  const oldStyle = first !== '' && !isOption(first) && [...TAR_WRITE].some((l) => first.includes(l));
  return when(oldStyle || cluster(args, TAR_WRITE) || has(args, ...TAR_LONG), 'tar grava ou extrai sobre arquivos');
};
const RCLONE_DELETES = ['delete', 'deletefile', 'purge', 'rmdir', 'rmdirs', 'cleanup', 'dedupe'];
const RCLONE_WRITES = ['sync', 'bisync', 'copy', 'copyto', 'copyurl', 'move', 'moveto', 'mount', 'serve'];

function newItem(args: readonly Word[]): Outcome {
  for (let i = 0; i < args.length; i++) {
    const l = lc(args[i]!);
    if (l.startsWith('-f')) return hit('New-Item -Force sobrescreve');
    const value = args[i + 1];
    if ((l.startsWith('-it') || l === '-type') && value !== undefined && LINK_TYPES.includes(lc(value))) return hit('cria link que pode desviar escritas');
  }
  return NONE;
}

const RULES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ['git', git],
  ['find', find],
  ['fd', fd],
  ['fdfind', fd],
  ['rg', (args) => (args.some((a) => a.bare === '--pre' || a.bare.startsWith('--pre=')) ? unreadable('rg --pre executa um programa') : NONE)],
  ['icacls', (args) => when(args.some((a) => ICACLS_CHANGES.some((f) => lc(a).startsWith(f))), 'muda permissões (icacls)')],
  [
    'cipher',
    (args) =>
      when(
        args.some((a) => {
          const l = lc(a);
          return l.startsWith('/') && !(l === '/c' || l === '/h' || l === '/?' || l === '/s' || l.startsWith('/s:'));
        }),
        'cipher altera ou apaga dados do disco',
      ),
  ],
  ['attrib', (args) => when(args.some((a) => a.bare.startsWith('+') || a.bare.startsWith('-')), 'muda atributos de arquivos (attrib)')],
  [
    'chkdsk',
    (args) => when(args.some((a) => ['/f', '/r', '/x', '/b', '/spotfix', '/offlinescanandfix', '/forceofflinefix'].includes(lc(a))), 'chkdsk corrige o disco'),
  ],
  ['reg', (args) => when(!(args.length === 0 || ['query', 'compare', '/?'].includes(lc(args[0]!))), 'altera o registro (reg)')],
  ['net', net],
  ['net1', net],
  ['npm', packageManager('npm')],
  ['pnpm', packageManager('pnpm')],
  ['yarn', packageManager('yarn')],
  ['bun', packageManager('bun')],
  ['deno', (args) => when(args.some((a) => ['http://', 'https://', 'npm:', 'jsr:'].some((p) => lc(a).startsWith(p))), 'pode baixar e executar código (deno)')],
  ['go', (args) => when(nonOptions(args)[0] === 'run' && args.some((a) => a.bare.includes('@')), 'pode baixar e executar um pacote (go run)')],
  ['poetry', runSub('run')],
  ['mise', mise],
  ['nvm', nvm],
  ['volta', subRunner(['run'], 'volta-run')],
  ['fnm', subRunner(['exec'], 'fnm-exec')],
  ['asdf', subRunner(['exec'], '')],
  ['conda', subRunner(['run'], 'conda-run')],
  ['mamba', subRunner(['run'], 'conda-run')],
  ['micromamba', subRunner(['run'], 'conda-run')],
  ['devbox', subRunner(['run'], 'devbox-run')],
  ['direnv', subRunner(['exec'], 'direnv-exec')],
  ['corepack', corepack],
  ['nix', (args) => (nonOptions(args).some((s) => s === 'shell' || s === 'develop' || s === 'run') ? unreadable('nix abre um shell ou executa um pacote') : NONE)],
  ['pipenv', runSub('run')],
  ['bundle', runSub('exec')],
  ['uv', uv],
  [
    'runuser',
    (args, depth, seen) =>
      has(args, '-c', '--command', '-s', '--shell', '--session-command') || !has(args, '-u', '--user')
        ? unreadable('runuser executa um shell')
        : merge(hit('executa com privilégio elevado (runuser)'), wrapped('runuser', args, depth, seen)),
  ],
  ['gh', gh],
  ['aws', cloud],
  ['az', cloud],
  ['gcloud', cloud],
  ['doctl', cloud],
  ...['vercel', 'heroku', 'netlify', 'firebase', 'fly', 'flyctl', 'wrangler', 'railway', 'supabase', 'prisma'].map((h) => [h, hosting(h)] as const),
  ['gsutil', cloud],
  ['s3cmd', cloud],
  ['azcopy', cloud],
  ['cryptsetup', anySub(['luksformat', 'erase', 'lukserase', 'luksremovekey', 'lukskillslot', 'reencrypt'], 'apaga ou recifra o disco')],
  ['zpool', anySub(['destroy', 'labelclear'], 'apaga dados do disco')],
  ['zfs', anySub(['destroy', 'rollback'], 'apaga dados do disco')],
  ['wbadmin', anySub(['delete', 'start'], 'apaga ou restaura backups')],
  ...[...DB_CLIENTS].map((c) => [c, dbClient] as const),
  ['pipx', (args) => (nonOptions(args)[0] === 'run' ? hit('pode baixar e executar um pacote (pipx run)') : removal(args, 0, []))],
  ['docker', container],
  ['podman', container],
  ['nerdctl', container],
  ['kubectl', kubectl],
  ['terraform', infra(['destroy', 'apply', 'taint', 'force-unlock'])],
  ['tofu', infra(['destroy', 'apply', 'taint', 'force-unlock'])],
  ['pulumi', anySub(['destroy', 'up'], 'altera ou destrói infraestrutura')],
  ['helm', anySub(['uninstall', 'delete'], 'remove releases do cluster')],
  ['systemctl', anySub(['stop', 'disable', 'mask', 'kill', 'poweroff', 'reboot', 'halt', 'isolate'], 'para ou desativa serviços')],
  ['service', anySub(['stop'], 'para serviços')],
  ['launchctl', anySub(['unload', 'remove', 'bootout', 'disable', 'kill'], 'para ou remove serviços')],
  ...['apt', 'apt-get', 'aptitude', 'dnf', 'yum', 'zypper', 'brew', 'choco', 'scoop', 'winget', 'pip', 'gem', 'snap', 'flatpak', 'port'].map(
    (pm) => [pm, removal] as const,
  ),
  ['pacman', (args) => when(cluster(args, 'R') || has(args, '--remove'), 'remove pacotes (pacman -R)')],
  ['crontab', (args) => when(!(has(args, '-l') && !cluster(args, 're')), 'substitui ou apaga o crontab')],
  ['tar', tar],
  ['bsdtar', tar],
  [
    'jar',
    (args) => {
      const first = args[0]?.bare ?? '';
      const oldStyle = first !== '' && !isOption(first) && [...'xcu'].some((l) => first.includes(l));
      return when(oldStyle || cluster(args, 'xcu') || has(args, '--extract', '--create', '--update'), 'jar grava ou extrai sobre arquivos');
    },
  ],
  [
    'rclone',
    (args) => {
      const sub = nonOptions(args)[0];
      if (sub === undefined) return NONE;
      if (RCLONE_DELETES.includes(sub)) return hit(`apaga arquivos remotos (rclone ${sub})`);
      return when(RCLONE_WRITES.includes(sub), 'copia sobrescrevendo arquivos (rclone)');
    },
  ],
  ['unzip', (args) => when(!has(args, '-l', '-t', '-v', '-Z'), 'extrai sobre arquivos existentes')],
  ...['7z', '7za', '7zr'].map(
    (z) => [z, (args: readonly Word[]) => when(!['l', 't', undefined].includes(nonOptions(args)[0]), 'extrai ou altera arquivos compactados')] as const,
  ),
  ['cpio', (args) => when(cluster(args, 'ip') || has(args, '--extract', '--pass-through'), 'cpio extrai ou copia sobre arquivos')],
  ...['gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz', 'zstd', 'unzstd', 'lz4', 'pigz', 'compress', 'uncompress'].map((c) => [c, compressor] as const),
  ['sort', (args) => when(cluster(args, 'o') || hasPrefix(args, '--output'), 'sort -o grava arquivo')],
  ['uniq', (args) => when(nonOptions(args).length >= 2, 'uniq grava no segundo arquivo')],
  [
    'curl',
    (args) =>
      merge(
        when(
          has(args, '-o', '-O', '-K', '--remote-name', '--remote-name-all') || hasPrefix(args, '--output', '--config') || cluster(args, 'oOK'),
          'curl grava arquivo',
        ),
        netWrite(args, true),
      ),
  ],
  ...[...HTTPIE_PROGRAMS].map((h) => [h, httpie] as const),
  [
    'wget',
    (args) => {
      const toStdout =
        has(args, '-O-', '--spider') ||
        hasPrefix(args, '--output-document=-') ||
        args.some((a, i) => a.bare === '-O' && args[i + 1]?.bare === '-') ||
        args.some((a) => a.bare.length > 2 && a.bare[0] === '-' && a.bare[1] !== '-' && a.bare.endsWith('O-'));
      return merge(when(!toStdout, 'wget grava arquivo'), netWrite(args));
    },
  ],
  ['invoke-webrequest', webOut],
  ['invoke-restmethod', webOut],
  ['ln', (args) => when(has(args, '--force') || cluster(args, 'f'), 'ln -f sobrescreve')],
  ['new-item', newItem],
]);

/** PowerShell verbs that change or delete (`Remove-*`, `Stop-*`, `Set-*`…) or run something (`Invoke-*`), with harmless exceptions. */
function psVerb(key: string): Outcome | undefined {
  const dash = key.indexOf('-');
  if (dash <= 0 || dash === key.length - 1) return undefined;
  const verb = key.slice(0, dash);
  if (!PS_VERBS.has(verb) || PS_SAFE_VERBS.has(verb) || PS_SAFE_CMDLETS.has(key)) return undefined;
  const name = KNOWN_CMDLETS.has(key) ? key : `verbo ${verb}`;
  if (verb === 'invoke' || verb === 'enter') return unreadable(`cmdlet que executa algo de forma indireta (${name})`);
  return hit(`cmdlet que altera ou apaga (${name})`);
}

function classifyProgram(key: string, args: readonly Word[], depth: number, seen: SimpleCommand[]): Outcome {
  const u = UNREADABLE.get(key);
  if (u !== undefined) return unreadable(`${u} (${key})`);
  const d = DESTRUCTIVE.get(key);
  if (d !== undefined) return hit(`${d} (${key})`);
  if (key.startsWith('mkfs')) return hit('formata disco (mkfs)');
  const inline = INLINE.get(key);
  if (inline && hasInline(args, inline)) return unreadable(`código inline (${key})`);
  if (SHELLS.has(key)) return classifyShell(args, depth, seen);
  if (key === 'cmd') return classifyCmd(args, depth, seen);
  if (PWSH.has(key)) return classifyPowershell(key, args, depth, seen);
  if (key === 'command' && has(args, '-v', '-V')) return NONE;
  if (WRAPPERS.has(key)) return wrapped(key, args, depth, seen);
  const rule = RULES.get(key);
  if (rule) return rule(args, depth, seen);
  return psVerb(key) ?? NONE;
}

const isDownloader = (cmd: SimpleCommand): boolean => {
  const p = cmd.words[0];
  return p !== undefined && programKeys(p).some((k) => DOWNLOADERS.has(k));
};
/** A key that reads a shell payload (or refuses it): the tokenizer's `subshellPayload` contract. */
const readsPayload = (k: string): boolean => SHELLS.has(k) || PWSH.has(k) || k === 'cmd' || UNREADABLE.has(k);

// ---- text slots (Task 17 review round 4) ----

/** git subcommands whose `-m`/`--message` takes a message. */
const GIT_MESSAGE_SUBS: ReadonlySet<string> = new Set(['commit', 'tag', 'merge', 'stash', 'notes', 'commit-tree']);
/** git long options whose value is free text, for any subcommand. */
const GIT_TEXT_LONG: readonly string[] = ['--format', '--pretty', '--grep', '--author', '--committer'];
const GREP_TEXT_PROGRAMS: ReadonlySet<string> = new Set(['grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'findstr', 'select-string']);
/** grep-family long options that take the next word as their value (short ones: grepShort). */
const GREP_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '--after-context', '--before-context', '--context',
  '--max-count', '--directories', '--devices', '--label', '--include', '--exclude', '--exclude-dir', '--glob', '--type', '--type-not',
  '--max-columns', '--threads', '--replace', '--sort', '--sortr', '--encoding',
]);
/** Select-String's full parameter names (lower case); anything else that starts with `-` voids its slots. */
const SLS_PARAMS: ReadonlySet<string> = new Set([
  '-pattern', '-path', '-literalpath', '-encoding', '-context', '-include', '-exclude', '-culture', '-inputobject', '-simplematch',
  '-casesensitive', '-quiet', '-list', '-notmatch', '-allmatches', '-raw', '-noemphasis',
]);
/** Select-String parameters (lower case) that take the next word as their value. */
const SLS_VALUE_PARAMS: ReadonlySet<string> = new Set(['-path', '-literalpath', '-encoding', '-context', '-include', '-exclude', '-culture', '-inputobject']);

/**
 * Short options of git subcommands that take a value, read left to right in a cluster: the first such letter takes the
 * rest of the word (glued) or the next word. `optional` letters take only a glued value (`-uno`, `-Skey`).
 * `slot`: the letters whose value is free text (a message, a pickaxe string).
 */
const GIT_SHORT: ReadonlyMap<string, { readonly values: string; readonly optional: string; readonly slot: string }> = new Map([
  ['commit', { values: 'mFtCc', optional: 'uS', slot: 'm' }],
  ['tag', { values: 'mFu', optional: '', slot: 'm' }],
  ['merge', { values: 'mFsX', optional: 'S', slot: 'm' }],
  ['notes', { values: 'mFcC', optional: '', slot: 'm' }],
  ['stash', { values: 'm', optional: '', slot: 'm' }],
  ['commit-tree', { values: 'mFp', optional: 'S', slot: 'm' }],
  ['log', { values: 'SGnLO', optional: '', slot: 'SG' }],
  ['show', { values: 'SGnLO', optional: '', slot: 'SG' }],
  ['diff', { values: 'SGO', optional: '', slot: 'SG' }],
  ['whatchanged', { values: 'SGnLO', optional: '', slot: 'SG' }],
  ['reflog', { values: 'SGn', optional: '', slot: 'SG' }],
]);
/** The first value letter of a single-dash cluster and whether its value is glued (the rest of the word). */
function clusterValue(t: string, values: string, optional: string): { letter: string; glued: boolean } | undefined {
  if (!t.startsWith('-') || t.startsWith('--') || t.length < 2) return undefined;
  for (let k = 1; k < t.length; k++) {
    const c = t[k]!;
    if (optional.includes(c)) return { letter: c, glued: true };
    if (values.includes(c)) return { letter: c, glued: k < t.length - 1 };
  }
  return undefined;
}

function gitTextSlots(words: readonly Word[], out: Set<Word>): void {
  let i = 1;
  while (i < words.length) {
    const a = words[i]!.bare;
    if (GIT_VALUE_OPTIONS.has(a)) {
      i += 2;
      continue;
    }
    if (!isOption(a)) break;
    i++;
  }
  const sub = words[i]?.bare;
  if (sub === undefined) return;
  for (let j = i + 1; j < words.length; j++) {
    const w = words[j]!;
    const t = w.bare;
    if (t === '--') return; // pathspecs follow
    const next = words[j + 1];
    const long = GIT_TEXT_LONG.find((o) => t === o || t.startsWith(`${o}=`)) ?? (GIT_MESSAGE_SUBS.has(sub) && (t === '--message' || t.startsWith('--message=')) ? '--message' : undefined);
    if (long !== undefined) {
      if (t !== long) out.add(w);
      else if (long !== '--format' && long !== '--pretty') {
        // `--pretty` alone means "medium": only the `=value` form is a slot for --format/--pretty
        if (next) out.add(next);
        j++;
      }
      continue;
    }
    const short = GIT_SHORT.get(sub);
    const v = short && clusterValue(t, short.values, short.optional);
    if (!short || !v) continue;
    // only the slot letter's value is free text; any other value (`-F file`, `-t template`) stays a path
    if (short.slot.includes(v.letter)) {
      if (v.glued) out.add(w);
      else if (next) out.add(next);
    }
    if (!v.glued) j++;
  }
}

/**
 * grep/rg short options that take a value (`-A 3`, `-e pat`, `-f file`, `-d recurse`…): in a cluster the first such
 * letter takes the rest of the word (glued) or, when it is last, the next word (`-id recurse`).
 */
const GREP_SHORT_VALUES = 'ABCmdDef';
/** rg's own (`-r` is --replace there, `-g` glob, `-t` type…). */
const RG_SHORT_VALUES = 'ABCmefgtTMjrE';
function grepShort(t: string, letters: string): { letter: string; glued: boolean } | undefined {
  if (!t.startsWith('-') || t.startsWith('--') || t.length < 2) return undefined;
  for (let k = 1; k < t.length; k++) if (letters.includes(t[k]!)) return { letter: t[k]!, glued: k < t.length - 1 };
  return undefined;
}

function grepTextSlots(key: string, words: readonly Word[], out: Set<Word>): void {
  const found = new Set<Word>();
  let explicit = false;
  let fromFile = false;
  const sls = key === 'select-string';
  // Select-String: any parameter that is not one of the full names (aliases -LP/-PSPath, abbreviations, -Name:value)
  // may hide where a path goes: no slots at all (fail closed)
  if (sls && words.slice(1).some((w) => w.bare.startsWith('-') && !SLS_PARAMS.has(w.bare.toLowerCase()))) return;
  const letters = key === 'rg' ? RG_SHORT_VALUES : GREP_SHORT_VALUES;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const t = w.bare;
    const l = t.toLowerCase();
    if (key === 'findstr') {
      if (l.startsWith('/c:')) {
        found.add(w);
        explicit = true;
      } else if (l.startsWith('/g:') || l.startsWith('/f:')) fromFile = true;
      continue;
    }
    if (sls) {
      if (l === '-pattern') {
        const next = words[++i];
        if (next) found.add(next);
        explicit = true;
      } else if (SLS_VALUE_PARAMS.has(l)) i++;
      continue;
    }
    if (t === '--file' || t.startsWith('--file=')) {
      fromFile = true;
      if (t === '--file') i++;
      continue;
    }
    if (t === '--regexp' || t.startsWith('--regexp=')) {
      explicit = true;
      if (t !== '--regexp') found.add(w);
      else if (words[++i]) found.add(words[i]!);
      continue;
    }
    const short = grepShort(t, letters);
    if (short) {
      if (short.letter === 'f') fromFile = true;
      else if (short.letter === 'e') {
        explicit = true;
        const value = short.glued ? w : words[i + 1];
        if (value) found.add(value);
      }
      if (!short.glued) i++;
      continue;
    }
    if (GREP_VALUE_OPTIONS.has(t)) i++;
  }
  // patterns read from a file: every plain word is a path (fail closed)
  if (fromFile) return;
  for (const w of found) out.add(w);
  if (explicit) return;
  // otherwise the first plain word (not an option nor a known option's value) is the pattern
  for (let i = 1; i < words.length; i++) {
    const t = words[i]!.bare;
    const l = t.toLowerCase();
    if (key === 'findstr' ? t.startsWith('/') : t.startsWith('-')) {
      const short = grepShort(t, letters);
      const takesNext = sls ? SLS_VALUE_PARAMS.has(l) : key !== 'findstr' && ((short !== undefined && !short.glued) || GREP_VALUE_OPTIONS.has(t) || t === '--file');
      if (takesNext) i++;
      continue;
    }
    out.add(words[i]!);
    return;
  }
}

/**
 * Task 17 review round 4: the words that are free text in their program's own syntax — git messages
 * (`-m`/`--message` of commit, tag, merge, stash, notes), formats and searches (`--format`, `--pretty`, `--grep`,
 * `--author`, `--committer`), pickaxe strings (`-S`/`-G`), and the pattern of grep, rg, findstr and Select-String.
 * They are not re-read as commands, not judged as program names and not path-checked by the gate; the tokenizer's own
 * refusals (`$(`, backticks, newlines) still apply to them. Only these explicit slots: everything else stays fail closed.
 */
export function textSlots(words: readonly Word[]): ReadonlySet<Word> {
  const out = new Set<Word>();
  const program = words[0];
  // a program named by a path (`./git`, `tools\grep`) is not the git or grep we know: no slots
  if (program === undefined || program.text.includes('/') || program.text.includes('\\') || program.bare.includes('/')) return out;
  for (const key of programKeys(program)) {
    if (key === 'git') gitTextSlots(words, out);
    else if (GREP_TEXT_PROGRAMS.has(key)) grepTextSlots(key, words, out);
  }
  return out;
}

/**
 * Defense in depth (Task 17 review round 2, item 2; round 3): a line judged safe whose arguments may carry a command
 * for a runner we do not know is unreadable. False positives (`echo rm`, `git commit -m "rm x"`) are accepted.
 * - a plain word naming a destructive program (the DESTRUCTIVE table, `mkfs*`, a PowerShell verb that changes
 *   things), as a word of its own or a path ending in it;
 * - an option's `=value` whose first token names one (`--cmd=rm x`);
 * - any word or `=value` holding whitespace (a quoted payload: `nodemon --exec "rm -rf src"`) is re-read as a command
 *   line one level deeper (bounded by MAX_DEPTH, the same check applying inside): anything but safe, or a payload the
 *   tokenizer refuses, is unreadable.
 * Values of a wrapper's known options are not judged as names (`timeout -s KILL`); for a program with its own rule,
 * the first plain word is its subcommand, already judged there.
 */
function destructiveArgument(words: readonly Word[], keys: readonly string[], depth: number, seen: SimpleCommand[]): Outcome | undefined {
  let subcommand = keys.some((k) => RULES.has(k));
  const values = keys.map((k) => WRAPPER_VALUES.get(k)).filter((v) => v !== undefined);
  const free = textSlots(words);
  const names = (t: string): boolean =>
    programKeys({ text: t, bare: t }).some((k) => DESTRUCTIVE.has(k) || k.startsWith('mkfs') || psVerb(k) !== undefined);
  const payload = (t: string): Outcome | undefined => {
    if (!hasWhitespace(t)) return undefined;
    const o = recurseText(t, depth, seen);
    return 'unparseable' in o || o.reasons.length > 0 ? unreadable(R_QUOTED_COMMAND) : undefined;
  };
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const t = w.bare;
    if (free.has(w)) continue; // free text in its program's own syntax (round 4)
    if (isOption(t)) {
      if (values.some((v) => v.has(t))) {
        const value = words[++i]?.bare;
        const p = value === undefined ? undefined : payload(value);
        if (p) return p;
        continue;
      }
      const eq = t.indexOf('=');
      if (eq < 0) continue;
      const value = t.slice(eq + 1);
      const first = firstToken(value);
      if (first !== '' && names(first)) return unreadable(R_DESTRUCTIVE_ARG);
      const p = payload(value);
      if (p) return p;
      continue;
    }
    const p = payload(t);
    if (p) return p;
    if (subcommand) {
      subcommand = false;
      continue;
    }
    if (programKeys(w).some((k) => DESTRUCTIVE.has(k) || k.startsWith('mkfs') || psVerb(k) !== undefined)) return unreadable(R_DESTRUCTIVE_ARG);
  }
  return undefined;
}

function classifySimple(cmd: SimpleCommand, depth: number, seen: SimpleCommand[], afterDownload: boolean): Outcome {
  const reasons: string[] = [];
  // a bare `>x` truncates too; `>>` appends to any file (a hook, a profile)
  if (cmd.redirects.some((r) => (r.op === '>' || r.op === '>>') && !isNullDevice(r.target))) reasons.push(R_WRITE_REDIRECT);
  if (hasDestructiveSql(cmd.words.slice(1))) reasons.push(R_SQL);
  const program = cmd.words[0];
  if (program === undefined) return { reasons };
  const odd = programProblem(program);
  if (odd) return unreadable(odd);
  const keys = programKeys(program);
  if (keys.length === 0) return unreadable('nome de programa vazio');
  if (afterDownload && keys.some(isSink)) return { reasons: [...reasons, R_DOWNLOAD_RUN] };
  const args = cmd.words.slice(1);
  if (cmd.joinedBy === 'pipe' && keys.some((k) => INLINE.has(k)) && readsProgramFromStdin(args)) {
    return unreadable('texto canalizado para um interpretador');
  }
  if (cmd.subshellPayload && !keys.some(readsPayload)) return unreadable('shell com script que o Jarbas não analisa');
  if (keys.some((k) => SHELLS.has(k) || PWSH.has(k) || INLINE.has(k)) && args.some(isDevicePath)) {
    return unreadable('script lido da entrada padrão ou de um dispositivo');
  }
  if (keys.some((k) => DB_CLIENTS.has(k)) && (cmd.joinedBy === 'pipe' || cmd.redirects.some((r) => r.op === '<'))) {
    return unreadable('cliente de banco de dados lendo um script');
  }
  for (const key of keys) {
    const o = classifyProgram(key, args, depth, seen);
    if ('unparseable' in o) return o;
    reasons.push(...o.reasons);
  }
  if (reasons.length === 0) {
    const hidden = destructiveArgument(cmd.words, keys, depth, seen);
    if (hidden) return hidden;
  }
  return { reasons };
}

function inspectLine(line: string, depth: number, seen: SimpleCommand[]): Verdict {
  const lexed = lexCommandLine(line);
  if (!lexed.ok) return { kind: 'unparseable', reason: lexed.reason };
  const reasons: string[] = [];
  let download = false;
  for (const c of lexed.commands) {
    if (c.joinedBy !== 'pipe') download = false;
    seen.push(c);
    const o = classifySimple(c, depth, seen, download);
    if ('unparseable' in o) return { kind: 'unparseable', reason: safeCut(o.unparseable, REASON_MAX) };
    for (const r of o.reasons) {
      const cut = safeCut(r, REASON_MAX);
      if (!reasons.includes(cut) && reasons.length < MAX_REASONS) reasons.push(cut);
    }
    if (isDownloader(c)) download = true;
  }
  return reasons.length > 0 ? { kind: 'destructive', reasons } : { kind: 'safe' };
}

/** The verdict on one command line, every simple command looked at (inner ones included) and their free-text words. */
export function inspectCommand(line: string): Inspection {
  const seen: SimpleCommand[] = [];
  const verdict = inspectLine(line, 0, seen);
  const textWords = new Set<Word>();
  for (const c of seen) for (const w of textSlots(c.words)) textWords.add(w);
  return { verdict, commands: seen, textWords };
}

/** spec 3M §5.2: `safe`, or `destructive` with reasons, or `unparseable` with the reason (both confirm). */
export function classifyCommand(line: string): Verdict {
  return inspectCommand(line).verdict;
}
