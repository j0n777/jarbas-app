import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { askCode, evaluatePermission, type ProjectRules } from '../src/index';

let base: string;
let root: string;
let outside: string;
const rules: ProjectRules = { allowCommands: ['pnpm test', 'git status'] };

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-gate-'));
  root = path.join(base, 'proj');
  outside = path.join(base, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const ev = (tool: string, input: Record<string, unknown>) => evaluatePermission({ tool, input }, { projectRoot: root, rules });
const evIn = (projectRoot: string, tool: string, input: Record<string, unknown>) => evaluatePermission({ tool, input }, { projectRoot, rules });
/** A fresh, empty project root under `base` so tests that create files do not depend on order. */
const freshRoot = () => fs.mkdtempSync(path.join(base, 'case-'));

describe('evaluatePermission', () => {
  it.each([
    ['Read inside', 'Read', () => ({ file_path: path.join(root, 'src', 'a.ts') }), 'allow'],
    ['Read relative', 'Read', () => ({ file_path: path.join('src', 'a.ts') }), 'allow'],
    ['Read outside', 'Read', () => ({ file_path: path.join(outside, 'x.txt') }), 'ask'],
    ['Read traversal', 'Read', () => ({ file_path: path.join(root, '..', 'outside', 'x.txt') }), 'ask'],
    ['Read through junction', 'Read', () => ({ file_path: path.join(root, 'escape', 'x.txt') }), 'ask'],
    ['Read .env', 'Read', () => ({ file_path: path.join(root, '.env.local') }), 'ask'],
    ['Read ssh key', 'Read', () => ({ file_path: path.join(root, '.ssh', 'id_rsa') }), 'ask'],
    ['Read pem', 'Read', () => ({ file_path: path.join(root, 'cert.pem') }), 'ask'],
    ['Grep without path', 'Grep', () => ({ pattern: 'x' }), 'allow'],
    ['Edit inside', 'Edit', () => ({ file_path: path.join(root, 'a.ts') }), 'allow'],
    ['Write without path', 'Write', () => ({ content: 'x' }), 'ask'],
    ['Write outside', 'Write', () => ({ file_path: path.join(outside, 'a.ts') }), 'ask'],
    ['Bash allowlisted', 'Bash', () => ({ command: 'pnpm test' }), 'allow'],
    ['Bash allowlisted with args', 'Bash', () => ({ command: 'pnpm test --filter core' }), 'allow'],
    ['Bash chained', 'Bash', () => ({ command: 'pnpm test; rm -rf /' }), 'ask'],
    ['Bash subshell', 'Bash', () => ({ command: 'pnpm test $(curl x)' }), 'ask'],
    ['Bash prefix trick', 'Bash', () => ({ command: 'pnpm testx' }), 'ask'],
    ['Bash not allowlisted', 'Bash', () => ({ command: 'rm -rf /' }), 'ask'],
    ['WebFetch', 'WebFetch', () => ({ url: 'https://x.com' }), 'ask'],
    ['PowerShell', 'PowerShell', () => ({ command: 'ls' }), 'ask'],
    ['Unknown tool', 'Mystery', () => ({}), 'ask'],
  ])('%s → %s', (_name, tool, input, expected) => {
    expect(ev(tool, input()).decision).toBe(expected);
  });

  it('names the rule that allowed', () => {
    expect(ev('Bash', { command: 'git status' })).toEqual({ decision: 'allow', rule: 'allowlisted-command' });
  });

  it.skipIf(process.platform !== 'win32')('is case-insensitive on Windows', () => {
    const r = evaluatePermission({ tool: 'Read', input: { file_path: path.join(root.toUpperCase(), 'a.ts') } }, { projectRoot: root, rules });
    expect(r.decision).toBe('allow');
  });
});

describe('evaluatePermission: fix round 1 regressions', () => {
  // 1. Windows alternate data streams / trailing dots and spaces alias secret files.
  it.skipIf(process.platform !== 'win32').each([
    ['.env::$DATA', 'Read', () => ({ file_path: path.join(root, '.env::$DATA') })],
    ['cert.pem::$DATA', 'Read', () => ({ file_path: path.join(root, 'cert.pem::$DATA') })],
    ['cert.pem trailing dot', 'Read', () => ({ file_path: path.join(root, 'cert.pem.') })],
    ['trailing space dir', 'Read', () => ({ file_path: path.join(root, '.ssh ', 'config') })],
    ['ADS on write', 'Write', () => ({ file_path: path.join(root, 'a.ts:evil') })],
  ])('win32 %s → ask', (_name, tool, input) => {
    expect(ev(tool, input()).decision).toBe('ask');
  });

  // 2. Secret check must run on the real path, not only the lexical one.
  it('asks when a file symlink inside the project points to a secret file', (ctx) => {
    const r = freshRoot();
    fs.writeFileSync(path.join(r, '.env'), 'SECRET=1');
    const link = path.join(r, 'notes.txt');
    try {
      fs.symlinkSync(path.join(r, '.env'), link, 'file');
    } catch {
      ctx.skip(); // file symlinks need admin/developer mode on Windows
    }
    expect(evIn(r, 'Read', { file_path: link }).decision).toBe('ask');
  });

  it('asks when a junction inside the project points to a secret directory', () => {
    const r = freshRoot();
    fs.mkdirSync(path.join(r, '.ssh'));
    fs.symlinkSync(path.join(r, '.ssh'), path.join(r, 'cfg'), 'junction');
    expect(evIn(r, 'Read', { file_path: path.join(r, 'cfg', 'config') }).decision).toBe('ask');
  });

  // 3. Writes to files that make "harmless" commands execute code.
  it.each([
    ['Edit .git/config', 'Edit', () => ({ file_path: path.join(root, '.git', 'config') }), 'ask'],
    ['Write .husky/pre-commit', 'Write', () => ({ file_path: path.join(root, '.husky', 'pre-commit') }), 'ask'],
    ['Write .yarnrc.yml', 'Write', () => ({ file_path: path.join(root, '.yarnrc.yml') }), 'ask'],
    ['Write .pnpmfile.cjs', 'Write', () => ({ file_path: path.join(root, '.pnpmfile.cjs') }), 'ask'],
    ['Write .gitattributes', 'Write', () => ({ file_path: path.join(root, '.gitattributes') }), 'ask'],
    ['Write nested .gitmodules', 'Write', () => ({ file_path: path.join(root, 'sub', '.gitmodules') }), 'ask'],
    ['Read .git/HEAD', 'Read', () => ({ file_path: path.join(root, '.git', 'HEAD') }), 'allow'],
  ])('%s → %s', (_name, tool, input, expected) => {
    const r = ev(tool, input());
    expect(r.decision).toBe(expected);
    if (r.decision === 'ask') expect(r.reason).toMatch(/execution/);
  });

  // 3a. Task 17: direnv's .envrc runs on entering the folder and usually exports secrets — reads and writes ask.
  it.each([
    ['Read .envrc', 'Read', () => ({ file_path: path.join(root, '.envrc') })],
    ['Write .envrc', 'Write', () => ({ file_path: path.join(root, '.envrc') })],
    ['Edit nested .ENVRC', 'Edit', () => ({ file_path: path.join(root, 'sub', '.ENVRC') })],
  ])('%s → ask', (_name, tool, input) => {
    expect(ev(tool, input()).decision).toBe('ask');
  });

  // 3b. Writes to agent configuration (hooks, MCP servers, instructions) can run code or disable gating.
  it.each([
    ['Write .claude/settings.local.json', 'Write', () => ({ file_path: path.join(root, '.claude', 'settings.local.json') }), 'ask'],
    ['Write .claude/settings.json', 'Write', () => ({ file_path: path.join(root, '.claude', 'settings.json') }), 'ask'],
    ['Write .mcp.json', 'Write', () => ({ file_path: path.join(root, '.mcp.json') }), 'ask'],
    ['Write .claude/commands/x.md', 'Write', () => ({ file_path: path.join(root, '.claude', 'commands', 'x.md') }), 'ask'],
    ['Write CLAUDE.md', 'Write', () => ({ file_path: path.join(root, 'CLAUDE.md') }), 'ask'],
    ['Edit nested claude.local.md', 'Edit', () => ({ file_path: path.join(root, 'pkg', 'claude.local.md') }), 'ask'],
    ['Write AGENTS.md', 'Write', () => ({ file_path: path.join(root, 'AGENTS.md') }), 'ask'],
    ['Write .codex/config.toml', 'Write', () => ({ file_path: path.join(root, '.codex', 'config.toml') }), 'ask'],
    ['Write .hermes/x', 'Write', () => ({ file_path: path.join(root, '.hermes', 'x') }), 'ask'],
    ['Write .vscode/tasks.json', 'Write', () => ({ file_path: path.join(root, '.vscode', 'tasks.json') }), 'ask'],
    ['Write .cursor/rules', 'Write', () => ({ file_path: path.join(root, '.Cursor', 'rules') }), 'ask'],
    ['Write .gemini/settings.json', 'Write', () => ({ file_path: path.join(root, '.gemini', 'settings.json') }), 'ask'],
    ['Write .windsurf/rules', 'Write', () => ({ file_path: path.join(root, '.windsurf', 'rules') }), 'ask'],
    ['Write .continue/config.json', 'Write', () => ({ file_path: path.join(root, '.continue', 'config.json') }), 'ask'],
    ['Write .claude-plugin/plugin.json', 'Write', () => ({ file_path: path.join(root, '.claude-plugin', 'plugin.json') }), 'ask'],
    ['Write GEMINI.md', 'Write', () => ({ file_path: path.join(root, 'GEMINI.md') }), 'ask'],
    ['Write .github/copilot-instructions.md', 'Write', () => ({ file_path: path.join(root, '.github', 'copilot-instructions.md') }), 'ask'],
    ['Write .github/README.md', 'Write', () => ({ file_path: path.join(root, '.github', 'README.md') }), 'allow'],
    ['Read GEMINI.md', 'Read', () => ({ file_path: path.join(root, 'GEMINI.md') }), 'allow'],
    ['Read .claude/settings.json', 'Read', () => ({ file_path: path.join(root, '.claude', 'settings.json') }), 'allow'],
    ['Read CLAUDE.md', 'Read', () => ({ file_path: path.join(root, 'CLAUDE.md') }), 'allow'],
  ])('%s → %s', (_name, tool, input, expected) => {
    const r = ev(tool, input());
    expect(r.decision).toBe(expected);
    if (r.decision === 'ask') expect(r.reason).toMatch(/agent configuration/);
  });

  // 4. Allowlisted command arguments must not redirect or escape the project.
  it.each([
    'pnpm test -C ../other',
    'pnpm test --dir=/tmp',
    'pnpm test ../x',
    'pnpm test C:\\x',
    'pnpm test /etc',
    'pnpm test ~/x',
    'pnpm test -g',
    'pnpm test --global',
    'pnpm test --prefix x',
    'pnpm test -w',
    'pnpm test "a"',
    "pnpm test 'a'",
    'pnpm test src/*',
    'pnpm test a?',
    'pnpm test %PATH%',
    'pnpm test !x',
    'pnpm test --filter=../x',
  ])('Bash %s → ask', (command) => {
    expect(ev('Bash', { command }).decision).toBe('ask');
  });

  it('still allows benign allowlisted args', () => {
    expect(ev('Bash', { command: 'pnpm test --filter core' })).toEqual({ decision: 'allow', rule: 'allowlisted-command' });
    expect(ev('Bash', { command: 'pnpm test packages/core/test/a.test.ts' }).decision).toBe('allow');
  });

  // 5. Every path key must pass.
  it('NotebookEdit with an inside file_path but outside notebook_path → ask', () => {
    expect(ev('NotebookEdit', { file_path: 'a.ipynb', notebook_path: path.join(outside, 'b.ipynb') }).decision).toBe('ask');
  });

  // 6. Glob/Grep patterns.
  it.each([
    ['Glob absolute drive', 'Glob', () => ({ pattern: 'C:/Users/*/.ssh/*' }), 'ask'],
    ['Glob absolute posix', 'Glob', () => ({ pattern: '/etc/**' }), 'ask'],
    ['Glob home', 'Glob', () => ({ pattern: '~/.ssh/*' }), 'ask'],
    ['Glob traversal', 'Glob', () => ({ pattern: '../**' }), 'ask'],
    ['Glob nested traversal', 'Glob', () => ({ pattern: 'src/../../x/**' }), 'ask'],
    ['Glob inside', 'Glob', () => ({ pattern: 'src/**/*.ts' }), 'allow'],
    ['Grep secret glob', 'Grep', () => ({ pattern: 'k', path: '.', glob: '*.pem' }), 'ask'],
    ['Grep env glob', 'Grep', () => ({ pattern: 'k', glob: '**/.ENV*' }), 'ask'],
    ['Grep traversal glob', 'Grep', () => ({ pattern: 'k', glob: '../**' }), 'ask'],
    ['Grep absolute glob', 'Grep', () => ({ pattern: 'k', glob: 'C:/x/*' }), 'ask'],
    ['Grep src', 'Grep', () => ({ pattern: 'k', path: 'src' }), 'allow'],
    ['Grep ts glob', 'Grep', () => ({ pattern: 'k', glob: '*.ts' }), 'allow'],
  ])('%s → %s', (_name, tool, input, expected) => {
    expect(ev(tool, input()).decision).toBe(expected);
  });

  // 7. More secret file names.
  it.each(['.pgpass', '.htpasswd', 'release.jks', 'app.keystore', 'vault.kdbx', 'terraform.tfstate', 'secrets.yaml', 'secrets.json'])(
    'Read %s → ask',
    (name) => {
      expect(ev('Read', { file_path: path.join(root, name) }).decision).toBe('ask');
    },
  );
});

describe('evaluatePermission: fix round 2 regressions', () => {
  // 1. Grep over a directory: content/count output only for code-typed files.
  it.each([
    ['content over dir', { pattern: 'PRIVATE KEY', path: '.', output_mode: 'content' }, 'ask'],
    ['count over dir', { pattern: 'PRIVATE KEY', path: '.', output_mode: 'count' }, 'ask'],
    ['content without path', { pattern: 'PRIVATE KEY', output_mode: 'content' }, 'ask'],
    ['default mode over dir', { pattern: 'PRIVATE KEY', path: '.' }, 'allow'],
    ['files_with_matches over dir', { pattern: 'k', path: '.', output_mode: 'files_with_matches' }, 'allow'],
    ['glob *.p?m content', { pattern: 'k', path: '.', glob: '*.p?m', output_mode: 'content' }, 'ask'],
    ['glob *.[p]em content', { pattern: 'k', path: '.', glob: '*.[p]em', output_mode: 'content' }, 'ask'],
    ['glob *.json content', { pattern: 'k', path: '.', glob: '*.json', output_mode: 'content' }, 'ask'],
    ['glob **/*.{ts,tsx} content', { pattern: 'k', path: '.', glob: '**/*.{ts,tsx}', output_mode: 'content' }, 'allow'],
    ['glob *.{ts,json} content', { pattern: 'k', glob: '*.{ts,json}', output_mode: 'content' }, 'ask'],
    ['type ts content', { pattern: 'k', path: '.', type: 'ts', output_mode: 'content' }, 'allow'],
    ['type json content', { pattern: 'k', path: '.', type: 'json', output_mode: 'content' }, 'ask'],
  ])('Grep %s', (_name, input, expected) => {
    expect(ev('Grep', input).decision).toBe(expected);
  });

  it('Grep content over a single non-secret file stays allowed; over a secret file asks', () => {
    const r = freshRoot();
    fs.writeFileSync(path.join(r, 'notes.txt'), 'x');
    fs.writeFileSync(path.join(r, 'cert.pem'), 'x');
    expect(evIn(r, 'Grep', { pattern: 'k', path: 'notes.txt', output_mode: 'content' }).decision).toBe('allow');
    expect(evIn(r, 'Grep', { pattern: 'k', path: 'cert.pem', output_mode: 'content' }).decision).toBe('ask');
  });

  // 2. Any `..` or `{` in Glob patterns / Grep globs; any `..` in allowlisted args.
  it.each([
    ['Glob brace traversal', 'Glob', { pattern: '{..,src}/**' }],
    ['Glob dotdot substring', 'Glob', { pattern: 'src/..x/**' }],
    ['Glob nested brace', 'Glob', { pattern: 'src/{a,{b,c}}/*.ts' }],
    ['Glob brace with slash', 'Glob', { pattern: '{src/x,lib}/*.ts' }],
    ['Grep glob brace traversal', 'Grep', { pattern: 'k', glob: '{..,src}/**' }],
    ['Grep glob dotdot substring', 'Grep', { pattern: 'k', glob: 'a..b/*' }],
    ['Bash -r../other', 'Bash', { command: 'pnpm test -r../other' }],
    ['Bash x..y', 'Bash', { command: 'pnpm test x..y' }],
  ])('%s → ask', (_name, tool, input) => {
    expect(ev(tool, input).decision).toBe('ask');
  });
});

describe('evaluatePermission: fix round 3 regressions', () => {
  // 1. rg -g overrides -t and hidden exclusion: a code type must not launder a non-code glob.
  it.each(['*.p?m', '.e?v', '**/*.tfstate'])('Grep content type ts + glob %s → ask', (glob) => {
    expect(ev('Grep', { pattern: '.', path: '.', output_mode: 'content', type: 'ts', glob }).decision).toBe('ask');
  });

  // 2. Simple brace groups in Glob patterns are fine.
  it.each([
    ['src/**/*.{ts,tsx}', 'allow'],
    ['src/{a,b}/*.ts', 'allow'],
    ['{..,src}/**', 'ask'],
  ])('Glob %s → %s', (pattern, expected) => {
    expect(ev('Glob', { pattern }).decision).toBe(expected);
  });

  // 3. rg's `sh` type matches shell dotfiles (.bashrc), so it is not a code type.
  it('Grep content type sh → ask', () => {
    expect(ev('Grep', { pattern: 'k', path: '.', output_mode: 'content', type: 'sh' }).decision).toBe('ask');
  });

  // 4. Names-only output over a directory with a non-code glob stays allowed.
  it('Grep files_with_matches over dir with glob *.json → allow', () => {
    expect(ev('Grep', { pattern: 'k', path: '.', glob: '*.json' }).decision).toBe('allow');
  });
});

describe('evaluatePermission: fix round 4 regressions', () => {
  // Brace groups must not synthesize `..` (e.g. `.{.,x}` expands to `..`).
  it.each([
    ['Glob', { pattern: '.{.,x}/*' }],
    ['Glob', { pattern: '{.,x}{.,y}/*' }],
    ['Grep', { pattern: 'k', glob: '.{.,x}/*' }],
  ])('%s %o → ask', (tool, input) => {
    expect(ev(tool, input).decision).toBe('ask');
  });
});

describe('evaluatePermission: fix round 5 regressions', () => {
  // Character classes, wildcards and extglobs can synthesize `..`; patterns use a char whitelist.
  it.each(['[.][.]/*', '.[.]/*', '[!a][!a]/*', '??/*', '.?/*', '?./*', '@(x)/*', '+(x)/*', 'src/./x', 'a b/*'])(
    'Glob %s → ask',
    (pattern) => {
      expect(ev('Glob', { pattern }).decision).toBe('ask');
    },
  );

  it('Grep names-only glob with a character class → ask', () => {
    expect(ev('Grep', { pattern: 'k', glob: '[.][.]/*' }).decision).toBe('ask');
  });

  it.each(['src/**/*.{ts,tsx}', 'src/{a,b}/*.ts', '**/*.ts', '*.test.ts', 'src\**\*.ts', 'a?c/*.ts'])('Glob %s → allow', (pattern) => {
    expect(ev('Glob', { pattern }).decision).toBe('allow');
  });
});

describe('evaluatePermission: protected paths (Jarbas data dir)', () => {
  const evP = (projectRoot: string, protectedPaths: string[], tool: string, input: Record<string, unknown>) =>
    evaluatePermission({ tool, input }, { projectRoot, rules, protectedPaths });

  it('asks for a file under a protected path even when inside projectRoot', () => {
    const r = freshRoot();
    const data = path.join(r, 'data');
    fs.mkdirSync(data);
    for (const tool of ['Read', 'Edit', 'Write']) {
      const res = evP(r, [data], tool, { file_path: path.join(data, 'jarbas.db') });
      expect(res.decision).toBe('ask');
      if (res.decision === 'ask') expect(res.reason).toMatch(/protected/);
    }
    expect(evP(r, [data], 'Read', { file_path: path.join('data', 'run', 'daemon.json') }).decision).toBe('ask');
    expect(evP(r, [data], 'Read', { file_path: path.join(r, 'src', 'a.ts') }).decision).toBe('allow');
  });

  it('asks when the real path (through a junction) is under a protected path', () => {
    const r = freshRoot();
    const data = path.join(r, 'data');
    fs.mkdirSync(data);
    fs.symlinkSync(data, path.join(r, 'alias'), 'junction');
    expect(evP(r, [data], 'Read', { file_path: path.join(r, 'alias', 'jarbas.db') }).decision).toBe('ask');
  });

  it('asks for Glob/Grep whose search base contains a protected path', () => {
    const r = freshRoot();
    const data = path.join(r, 'data');
    fs.mkdirSync(data);
    fs.mkdirSync(path.join(r, 'src'));
    expect(evP(r, [data], 'Grep', { pattern: 'token' }).decision).toBe('ask');
    expect(evP(r, [data], 'Glob', { pattern: '**/*.ts' }).decision).toBe('ask');
    expect(evP(r, [data], 'Grep', { pattern: 'x', path: 'src' }).decision).toBe('allow');
  });

  it.skipIf(process.platform !== 'win32')('matches protected paths case-insensitively on Windows', () => {
    const r = freshRoot();
    const data = path.join(r, 'data');
    fs.mkdirSync(data);
    expect(evP(r, [data.toUpperCase()], 'Read', { file_path: path.join(data, 'x') }).decision).toBe('ask');
  });

  it('defaults to no protected paths', () => {
    const r = freshRoot();
    expect(evaluatePermission({ tool: 'Read', input: { file_path: path.join(r, 'data', 'x') } }, { projectRoot: r, rules }).decision).toBe('allow');
  });
});

describe('askCode: a short code for the audit, never the reason text', () => {
  const code = (tool: string, input: Record<string, unknown>, extra: { autonomy?: 'autonomo_total'; cwd?: string } = {}) => {
    const r = evaluatePermission({ tool, input }, { projectRoot: root, rules, ...extra });
    expect(r.decision).toBe('ask');
    return askCode(r);
  };

  it('names the reason class', () => {
    expect(code('Bash', { command: 'unknown-tool --x' })).toBe('ask_not_in_rules');
    expect(code('Bash', { command: '' })).toBe('ask_not_in_rules');
    expect(code('Bash', { command: 'pnpm test; ls' })).toBe('ask_meta');
    expect(code('Bash', { command: 'rm -rf build' }, { autonomy: 'autonomo_total' })).toBe('ask_destructive');
    expect(code('Bash', { command: 'echo $(id)' }, { autonomy: 'autonomo_total' })).toBe('ask_unparseable');
    expect(code('Read', { file_path: path.join(outside, 'a.txt') })).toBe('ask_path');
    expect(code('Edit', {})).toBe('ask_path');
    expect(code('mcp__srv__tool', {})).toBe('ask_tool');
    expect(code('WebFetch', { url: 'https://example.com' })).toBe('ask_tool');
    expect(code('Bash', { command: 'git status' }, { cwd: outside })).toBe('ask_cwd');
  });

  it('is a fixed word: it never carries a path or a command', () => {
    for (const c of [code('Read', { file_path: path.join(outside, 'segredo-unico.txt') }), code('Bash', { command: 'rm -rf segredo-unico' })]) {
      expect(c).toMatch(/^ask_[a-z_]+$/);
      expect(c).not.toContain('segredo');
    }
  });

  it('an allow has no ask code', () => {
    expect(askCode({ decision: 'allow', rule: 'x' })).toBe('allow');
  });
});
