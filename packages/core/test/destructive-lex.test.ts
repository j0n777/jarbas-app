import { describe, expect, it } from 'vitest';
import { COMMAND_LINE_MAX, isNullDevice, type Lexed, lexCommandLine } from '../src/index';

const bare = (l: Lexed) => (l.ok ? l.commands.map((c) => c.words.map((w) => w.bare)) : l.reason);
const ok = (line: string) => {
  const l = lexCommandLine(line);
  if (!l.ok) throw new Error(`unexpected failure: ${l.code}`);
  return l.commands;
};
const code = (line: string) => {
  const l = lexCommandLine(line);
  return l.ok ? 'ok' : l.code;
};

describe('lexCommandLine — simple commands', () => {
  it('splits on ; && || | &, marking what a pipe joins', () => {
    const l = lexCommandLine('a 1; b && c || d | e & f ; g');
    expect(bare(l)).toEqual([['a', '1'], ['b'], ['c'], ['d'], ['e'], ['f'], ['g']]);
    expect(ok('a 1; b && c || d | e & f ; g').map((c) => c.joinedBy)).toEqual(['start', 'seq', 'seq', 'seq', 'pipe', 'seq', 'seq']);
  });

  it('removes quotes; keeps backslashes and carets in text, drops them in bare', () => {
    const [cmd] = ok(`echo 'a b' "c d" e\\f "C:\\Program Files\\x" de^l r''m \\rm`);
    expect(cmd!.words.map((w) => w.text)).toEqual(['echo', 'a b', 'c d', 'e\\f', 'C:\\Program Files\\x', 'de^l', 'rm', '\\rm']);
    expect(cmd!.words.map((w) => w.bare)).toEqual(['echo', 'a b', 'c d', 'ef', 'C:Program Filesx', 'del', 'rm', 'rm']);
  });

  it('refuses an unquoted backslash before a blank (bash joins the words, cmd and PowerShell do not)', () => {
    for (const line of ['git -C C:\\ push --force', 'icacls C:\\ /reset', 'echo a\\ b', 'echo a\\\tb']) expect(code(line), line).toBe('escaped_space');
    expect(code('echo "a\\ b"')).toBe('ok');
  });

  it('keeps the find placeholder {} and an escaped ; that ends the command as words', () => {
    expect(bare(lexCommandLine('find . -exec rm {} \\;'))).toEqual([['find', '.', '-exec', 'rm', '{}', ';']]);
    expect(bare(lexCommandLine('find . -exec rm {} \\;  ; ls'))).toEqual([['find', '.', '-exec', 'rm', '{}', ';'], ['ls']]);
  });

  it('keeps words that begin with / verbatim (switch or path is decided per program)', () => {
    const [cmd] = ok('del /s /q /F:x C:\\tmp\\y');
    expect(cmd!.words.map((w) => w.text)).toEqual(['del', '/s', '/q', '/F:x', 'C:\\tmp\\y']);
    expect(ok('rm -rf /')[0]!.words.map((w) => w.text)).toEqual(['rm', '-rf', '/']);
  });

  it('an empty line has no commands', () => {
    expect(ok('')).toEqual([]);
    expect(ok('  ;  ; ')).toEqual([]);
  });

  it('a reserved word that is only an argument is fine', () => {
    expect(bare(lexCommandLine('echo if then fi ; git log --source'))).toEqual([['echo', 'if', 'then', 'fi'], ['git', 'log', '--source']]);
    expect(bare(lexCommandLine('a & b'))).toEqual([['a'], ['b']]);
  });
});

describe('lexCommandLine — redirections', () => {
  it('reads file descriptors, PowerShell streams and duplications', () => {
    const [cmd] = ok('ls > out.txt 2>&1 >> log 2> err < in &> all *> ps >| forced');
    // `*` stays a word too: bash reads `*>` as a glob followed by `>`
    expect(cmd!.words.map((w) => w.bare)).toEqual(['ls', '*']);
    expect(cmd!.redirects).toEqual([
      { op: '>', target: 'out.txt' },
      { op: 'dup', target: '1' },
      { op: '>>', target: 'log' },
      { op: '>', target: 'err' },
      { op: '<', target: 'in' },
      { op: '>', target: 'all' },
      { op: '>', target: 'ps' },
      { op: '>', target: 'forced' },
    ]);
  });

  it('a word that only looks like a descriptor is still a word', () => {
    const [cmd] = ok('echo x2>y');
    expect(cmd!.words.map((w) => w.bare)).toEqual(['echo', 'x2']);
    expect(cmd!.redirects).toEqual([{ op: '>', target: 'y' }]);
  });

  it('knows the null devices of every shell', () => {
    for (const t of ['/dev/null', '$null', 'NUL', 'nul', 'nul:', '$NULL']) expect(isNullDevice(t), t).toBe(true);
    for (const t of ['null', 'out.txt', '/dev/sda']) expect(isNullDevice(t), t).toBe(false);
  });
});

describe('lexCommandLine — unreadable on purpose', () => {
  it.each([
    ['echo $(rm -rf x)', 'substituição de comando'],
    ['echo `rm x`', 'crase'],
    ['echo "a $(id)"', 'substituição de comando'],
    ['echo "a `id`"', 'crase'],
    ["echo 'aberto", 'aspas sem fechar'],
    ['echo "aberto', 'aspas sem fechar'],
    ['(rm x)', 'parênteses'],
    ['{ rm x; }', 'chaves'],
    ['ls ${HOME}', 'chaves'],
    ['cat <<EOF', 'here-doc'],
    ['cat <(ls)', 'substituição de processo'],
    ['tee >(cat)', 'substituição de processo'],
    ['@"rm x"@', 'here-string'],
    ['echo x \\', 'continuação de linha'],
    ['echo x >', 'sem destino'],
    ['ls > ; rm x', 'sem destino'],
    ['rm\u00a0-rf x', 'Unicode'],
    ['echo \u201crm\u201d', 'Unicode'],
    ['rm\u200b -rf x', 'Unicode'],
    ['Remove-Item \u2013Recurse x', 'Unicode'],
    ['printf "\u202e"', 'Unicode'],
    ['ls\u0007', 'controle'],
  ])('%j → %s', (line, fragment) => {
    const l = lexCommandLine(line);
    expect(l.ok).toBe(false);
    expect(l.ok ? '' : l.reason).toContain(fragment);
  });

  it('reasons are fixed codes and fixed texts, never the command', () => {
    const l = lexCommandLine('echo $(rm -rf /very/secret/path)');
    expect(l).toEqual({ ok: false, code: 'command_substitution', reason: 'substituição de comando' });
  });

  it.each([
    // shell reserved words / cmd keywords in command position (controller ruling 1)
    ['if true; then rm -rf x; fi', 'reserved_word'],
    ['for f in *; do rm $f; done', 'reserved_word'],
    ['then rm x', 'reserved_word'],
    ['while true; do rm x; done', 'reserved_word'],
    ['! rm x', 'reserved_word'],
    ['time rm -rf x', 'reserved_word'],
    ['function f', 'reserved_word'],
    ['ls | IF exist x del x', 'reserved_word'],
    ['cmd /c if exist x del x', 'reserved_word'],
    ['C:\\Windows\\System32\\CMD.EXE /s /c for %f in (x) do del %f', 'parentheses'],
    ['cmd.exe /c FOR %f IN x DO del %f', 'reserved_word'],
    ['cmd /cif exist x del x', 'reserved_word'],
    // dot-sourcing and the PowerShell call operator (ruling 2)
    ['. ./script.sh', 'source'],
    ['source ~/.bashrc', 'source'],
    ['ls ; source x', 'source'],
    ["& 'rm' x", 'call_operator'],
    ['ls | & $cmd', 'call_operator'],
    ['a ;&b', 'call_operator'],
    [".'C:\\x.ps1'", 'call_operator'],
    ['.$script', 'call_operator'],
    // escapes that bash, PowerShell and cmd read differently
    ['echo "a\\" ; rm -rf y ; #"', 'ambiguous_escape'],
    ['echo "\\$(rm -rf y)"', 'ambiguous_escape'],
    ['echo "\\`"', 'ambiguous_escape'],
    ['echo \\; rm -rf y', 'ambiguous_escape'],
    ['echo \\| rm -rf y', 'ambiguous_escape'],
    ['echo \\& rm -rf y', 'ambiguous_escape'],
    ['echo \\(rm -rf y\\)', 'ambiguous_escape'],
    ["echo \\'x' ; rm -rf y ; '\\'", 'ambiguous_escape'],
    ['echo \\` rm', 'ambiguous_escape'],
    ['echo ^" & rm -rf y & "', 'ambiguous_escape'],
    ["$'\\x72m' -rf /", 'ansi_c_quote'],
  ])('%j → %s', (line, expected) => {
    expect(code(line)).toBe(expected);
  });

  it(`refuses lines over ${COMMAND_LINE_MAX} characters`, () => {
    const l = lexCommandLine('a'.repeat(COMMAND_LINE_MAX + 1));
    expect(l.ok ? '' : l.reason).toContain('longo demais');
    expect(lexCommandLine('a'.repeat(COMMAND_LINE_MAX)).ok).toBe(true);
  });

  it('stays linear on hostile input', () => {
    const inputs = ['"'.repeat(8000), "'a".repeat(4000), '\\x'.repeat(4000), 'a;'.repeat(4000), '2>&1 '.repeat(1600), 'a '.repeat(4000), '^'.repeat(8000)];
    const t = performance.now();
    for (const s of inputs) lexCommandLine(s);
    expect(performance.now() - t).toBeLessThan(250);
  });

  it('stays linear on hostile input of 100k+ characters (length cap lifted)', () => {
    const size = 120_000;
    const fill = (unit: string, tail = '') => unit.repeat(Math.ceil(size / unit.length)) + tail;
    const inputs = [
      fill(`'a'"b"`),
      fill(`"'"'"'`),
      fill(`"'`, '"'),
      fill('\\\\'),
      fill('\\'),
      fill(';'),
      fill('a ;'),
      fill('a|'),
      fill('2>&1 '),
      fill('> x '),
      fill('a '),
      fill('^'),
      fill('{}'),
      fill('x', '$('),
      fill('"', "'"),
    ];
    for (const s of inputs) expect(s.length).toBeGreaterThanOrEqual(100_000);
    const t = performance.now();
    for (const s of inputs) lexCommandLine(s, Number.POSITIVE_INFINITY);
    expect(performance.now() - t).toBeLessThan(1500);
  });
});

describe('lexCommandLine — review round 1 bypasses', () => {
  it.each([
    // 1. cmd caret continuation
    ['echo x ^', 'line_continuation'],
    ['echo ^\nrm -rf y', 'multiline'],
    ['echo ^\r\nrm -rf y', 'multiline'],
    // 2. bash backslash-newline inside double quotes
    ['echo "a\\\nb"', 'multiline'],
    ['echo "a\\\r\nb"', 'multiline'],
    // 3. PowerShell block comments, anywhere
    ['echo <# x #> ; ls', 'block_comment'],
    ['ls #> x', 'block_comment'],
    ['echo "<#"', 'block_comment'],
    // 4. cmd does not quote with single quotes
    ["echo 'a & rm -rf y'", 'ambiguous_quote'],
    ["echo 'a | b'", 'ambiguous_quote'],
    ["echo '<x'", 'ambiguous_quote'],
    ["echo '>x'", 'ambiguous_quote'],
    ["echo '^x'", 'ambiguous_quote'],
    // 5. cmd delimiters glued to the program, assignment-only commands
    ['rd/s/q x', 'glued_program'],
    ['del,/q x', 'glued_program'],
    ['rd=/s x', 'glued_program'],
    ['del=C:\\x', 'glued_program'],
    ['cmd/c del x', 'glued_program'],
    ['@cmd/c del x', 'glued_program'],
    ['C:\\x\\cmd.exe/c del x', 'glued_program'],
    ['"rd,/s" x', 'glued_program'],
    ['FOO=1', 'assignment_only'],
    ['ls ; FOO=1 > x', 'assignment_only'],
    ['@', 'empty_program'],
    // 7. locale quotes and variables as programs
    ['$"x" a', 'locale_quote'],
    ['$X -rf /', 'variable_program'],
    ['a$b x', 'variable_program'],
    ['$X x', 'variable_program'],
    // 8. ${ in double quotes, $[ anywhere
    ['echo "${HOME}"', 'braces'],
    ['echo $[1+1]', 'arithmetic'],
    ['echo "$[1]"', 'arithmetic'],
    // 9. command-position checks see bare and text; quoted cmd payloads
    ['c^md /c if exist x del x', 'reserved_word'],
    ['i^f exist x del x', 'reserved_word'],
    ['cmd /c "if exist x del x"', 'reserved_word'],
    ['cmd /c "IF exist x del x"', 'reserved_word'],
    // history expansion, empty and glob programs
    ['!rm x', 'history_expansion'],
    ['"" x', 'empty_program'],
    ['* x', 'glob_program'],
    ['/bin/r? x', 'glob_program'],
    ['/bin/r[m] x', 'glob_program'],
  ])('%j → %s', (line, expected) => {
    expect(code(line)).toBe(expected);
  });

  it('strips a leading @ from the program', () => {
    expect(bare(lexCommandLine('@rd /s /q x'))).toEqual([['rd', '/s', '/q', 'x']]);
    expect(ok('@@echo off')[0]!.words.map((w) => w.text)).toEqual(['echo', 'off']);
  });

  it('still reads ordinary programs, paths and assignments', () => {
    expect(bare(lexCommandLine('./run.sh a; /usr/bin/git status; .\\x.ps1 ; ~/bin/y ; [ -f x ]'))).toEqual([
      ['./run.sh', 'a'],
      ['/usr/bin/git', 'status'],
      ['.x.ps1'],
      ['~/bin/y'],
      ['[', '-f', 'x', ']'],
    ]);
    expect(code("echo 'a b' \"$HOME\" $HOME")).toBe('ok');
  });

  it('drops multi-digit descriptors, but not quoted digits', () => {
    const [cmd] = ok('echo 10>x 12<y');
    expect(cmd!.words.map((w) => w.bare)).toEqual(['echo']);
    expect(cmd!.redirects).toEqual([
      { op: '>', target: 'x' },
      { op: '<', target: 'y' },
    ]);
    expect(ok('echo "10">x')[0]!.words.map((w) => w.bare)).toEqual(['echo', '10']);
  });

  it('marks commands whose arguments are a script for another shell', () => {
    const payload = (line: string) => ok(line).map((c) => c.subshellPayload);
    expect(payload("bash -c 'rm -rf x'; ls")).toEqual([true, false]);
    expect(payload('sh -c x | pwsh -c y | powershell -Command z | C:\\Windows\\System32\\cmd.exe /c dir')).toEqual([true, true, true, true]);
    expect(payload('PowerShell.EXE -c x; zsh -c y; c^md /c dir')).toEqual([true, true, true]);
  });
});

describe('lexCommandLine — review round 2 bypasses', () => {
  it.each([
    // A. new lines anywhere; `#` starting an unquoted word
    ['a\nb', 'multiline'],
    ['a\rb', 'multiline'],
    ["echo 'x\ny'", 'multiline'],
    ['echo "x\ny"', 'multiline'],
    ['echo #; rm -rf y', 'comment'],
    ["ls #'", 'comment'],
    ['#x', 'comment'],
    // B. a double quote inside single quotes
    ['echo \'a"\' & rm -rf y & \'"\'', 'ambiguous_quote'],
    // C. cmd built-ins glued to . + [ ] : , = / \
    ['del.', 'glued_program'],
    ['del.txt x', 'glued_program'],
    ['rd.. x', 'glued_program'],
    ['del+x', 'glued_program'],
    ['DEL:x', 'glued_program'],
    ['echo.', 'glued_program'],
    ['cd..', 'glued_program'],
    ['de^l.x', 'glued_program'],
    // D. % in the program word
    ['%ComSpec% /c del x', 'variable_program'],
    ['%x%', 'variable_program'],
    ['ls | % Delete', 'variable_program'],
    // E. cmd built-ins with , = or a glued ;
    ['del a,b', 'cmd_delimiter'],
    ['del /q x=y', 'cmd_delimiter'],
    ['echo a=b', 'cmd_delimiter'],
    ['del x; ls', 'cmd_delimiter'],
    ['rd /s x;', 'cmd_delimiter'],
    // F. keywords anywhere in a cmd payload
    ['cmd /c "echo x & if exist y del y"', 'reserved_word'],
    ['cmd /c "dir|for %f in x do del %f"', 'reserved_word'],
    ['cmd /c "  i^f exist y del y"', 'reserved_word'],
    ['cmd /c "echo;if exist y del y"', 'reserved_word'],
  ])('%j → %s', (line, expected) => {
    expect(code(line)).toBe(expected);
  });

  it('still reads what those rules leave alone', () => {
    expect(bare(lexCommandLine('echo a#b "#x" \'#y\' ; del x ; cmd.exe /c dir ; md5sum x; git log --format=%H a,b; ls x;'))).toEqual([
      ['echo', 'a#b', '#x', '#y'],
      ['del', 'x'],
      ['cmd.exe', '/c', 'dir'],
      ['md5sum', 'x'],
      ['git', 'log', '--format=%H', 'a,b'],
      ['ls', 'x'],
    ]);
  });
});

describe('lexCommandLine — review round 3: cmd ends any program name at = and a glued ;', () => {
  it.each([
    ['pwsh=x -c Remove-Item x', 'assignment_prefix'],
    ['robocopy=x a b /mir', 'assignment_prefix'],
    ['reg=x delete HKCU/x /f', 'assignment_prefix'],
    ['wsl=x rm -rf ~', 'assignment_prefix'],
    ["IFS=';' rm x", 'assignment_prefix'],
    ['FOO=1 npm test', 'assignment_prefix'],
    ['CI=1 pnpm test', 'assignment_prefix'],
    ['powershell;-c Remove-Item x', 'cmd_delimiter'],
    ['reg;delete HKCU/x /f', 'cmd_delimiter'],
    ['ls; rm x', 'cmd_delimiter'],
  ])('%j → %s', (line, expected) => {
    expect(code(line)).toBe(expected);
  });

  it('a ; after a blank, or after an argument of an external program, still separates', () => {
    expect(bare(lexCommandLine('ls ; git status; npm test'))).toEqual([['ls'], ['git', 'status'], ['npm', 'test']]);
  });
});
