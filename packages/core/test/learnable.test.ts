import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyLearnable, classifyTool, type PathScope, prefixTailOk, SAFE_PREFIXES } from '../src/index';

let base: string;
let scope: PathScope;

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-learnable-'));
  const root = path.join(base, 'proj');
  fs.mkdirSync(root);
  scope = { projectRoot: root, protectedPaths: [] };
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const never = (command: string) => {
  const r = classifyLearnable(command, scope);
  return r.kind === 'never' ? r.code : `exact:${r.value}`;
};

describe('classifyLearnable', () => {
  it('offers the exact command and the safe prefix', () => {
    expect(classifyLearnable('pnpm test --filter api', scope)).toEqual({ kind: 'exact', value: 'pnpm test --filter api', prefix: 'pnpm test' });
  });

  it('offers the exact command only when there is no safe prefix', () => {
    expect(classifyLearnable('pnpm run build:web', scope)).toEqual({ kind: 'exact', value: 'pnpm run build:web' });
    // the inspector reads these as the runner plus a possible binary; they are still one learnable command
    for (const c of ['pnpm lint', 'pnpm build', 'pnpm typecheck', 'yarn lint', 'bun build']) {
      expect(classifyLearnable(c, scope)).toEqual({ kind: 'exact', value: c, prefix: c });
    }
    expect(classifyLearnable('pnpm lint --filter api', scope)).toEqual({ kind: 'exact', value: 'pnpm lint --filter api', prefix: 'pnpm lint' });
    expect(classifyLearnable('pnpm lint; rm -rf x', scope).kind).toBe('never');
    expect(classifyLearnable('pnpm lint .env', scope).kind).toBe('never');
    expect(classifyLearnable('git add src/a.ts', scope)).toEqual({ kind: 'exact', value: 'git add src/a.ts' });
  });

  it('offers no prefix when the tail is not safe, but keeps the exact command', () => {
    expect(classifyLearnable('pnpm test --silent', scope)).toEqual({ kind: 'exact', value: 'pnpm test --silent', prefix: 'pnpm test' });
    const r = classifyLearnable('vitest --reporter verbose', scope);
    expect(r).toEqual({ kind: 'exact', value: 'vitest --reporter verbose' });
  });

  it.each(['pnpm test; rm -rf x', 'pnpm test > out.txt', 'pnpm test | cat', 'pnpm "test"'])('shell metacharacters never: %s', (c) => {
    expect(never(c)).toBe('meta');
  });

  it.each(['pnpm\ttest', 'pnpm test\u200b', 'pnpm  test', ' pnpm test', 'pnpm test ', 'pnpm t\u0435st'])('odd characters never: %j', (c) => {
    expect(never(c)).toBe('chars');
  });

  it.each(['node x.js', 'python -m pytest', 'npx vitest', 'pnpm dlx x', 'pnpm exec x', 'bun x foo', 'sh run.sh'])('interpreters and runners never: %s', (c) => {
    expect(never(c)).toBe('interpreter');
  });

  it.each(['git push', 'npm publish', 'npm install left-pad', 'curl https://x.com', 'git pull'])('network never: %s', (c) => {
    expect(never(c)).toBe('network');
  });

  it('destructive never', () => {
    expect(never('rm -rf build')).toBe('destructive');
  });

  it.each(['pnpm test ../outro', 'cat .env'])('paths or tool never: %s', (c) => {
    expect(['paths', 'tool']).toContain(never(c));
  });

  it('programs outside the closed list never', () => {
    expect(never('ls')).toBe('tool');
    expect(never('pnpm publishx')).toBe('tool');
    expect(never('git commit')).toBe('tool');
    expect(never('git reset')).toBe('tool');
    expect(never('pnpm install')).toBe('network');
  });

  it('directory change never; length never', () => {
    expect(never('cd sub')).toBe('cwd');
    expect(never('a'.repeat(201))).toBe('too_long');
  });
});

describe('prefixTailOk', () => {
  it.each([
    ['pnpm test', ['--filter', 'api']],
    ['pnpm test', ['src/a.test.ts', '--run', '--coverage']],
    ['git diff', ['--cached', 'src/a.ts']],
    ['git status', []],
  ])('accepts %s %j', (p, t) => expect(prefixTailOk(p, t)).toBe(true));

  it.each([
    ['pnpm test', ['--reporter=./x.js']],
    ['pnpm test', ['--config', 'x']],
    ['pnpm test', ['--']],
    ['pnpm test', ['-c', 'x']],
    ['pnpm test', ['../x']],
    ['pnpm test', ['/etc/passwd']],
    ['pnpm test', ['C:/Windows']],
    ['pnpm test', ['src/.env']],
    ['pnpm test', ['--filter']],
    ['pnpm test', ['--filter', '--config']],
    ['git diff', ['--ext-diff']],
  ])('rejects %s %j', (p, t) => expect(prefixTailOk(p, t)).toBe(false));

  it('only closed-list headers have prefixes', () => {
    expect(SAFE_PREFIXES).toContain('pnpm test');
    expect(SAFE_PREFIXES).not.toContain('git push');
    expect(prefixTailOk('git push', [])).toBe(false);
  });
});

describe('classifyTool', () => {
  it('learns a WebFetch host and an MCP tool name', () => {
    expect(classifyTool('WebFetch', { url: 'https://docs.python.org/3/x' })).toEqual({ kind: 'exact', value: 'docs.python.org' });
    expect(classifyTool('mcp__srv__lookup', {})).toEqual({ kind: 'exact', value: 'mcp__srv__lookup' });
  });

  it.each([
    'http://docs.python.org/a',
    'https://docs.python.org:8080/',
    'https://user:p@docs.python.org/',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://localhost/',
    'https://printer.local/',
    'https://db.internal/',
    'https://intranet/',
    'file:///etc/passwd',
    'https://docs.python.org\@evil.com/',
    'https://dócs.python.org/',
    'https://xn--pypal-4ve.com/',
    `https://${'a'.repeat(100)}.com/`,
    'not a url',
  ])('never learns the host of %s', (url) => {
    expect(classifyTool('WebFetch', { url }).kind).toBe('never');
  });

  it('never learns a missing or non-string url', () => {
    expect(classifyTool('WebFetch', {}).kind).toBe('never');
    expect(classifyTool('WebFetch', { url: 5 }).kind).toBe('never');
  });

  it.each(['mcp__srv__delete_row', 'mcp__srv__Send_mail', 'mcp__srv__run', 'mcp__srv__create_issue', 'mcp__srv__x y', 'mcp__srv', 'mcp____x'])(
    'never learns the MCP tool %s',
    (name) => {
      expect(classifyTool(name, {})).toEqual({ kind: 'never', code: 'tool' });
    },
  );

  it.each(['WebSearch', 'Bash', 'Task', 'Edit'])('never learns %s', (t) => {
    expect(classifyTool(t, { url: 'https://docs.python.org/', command: 'ls' })).toEqual({ kind: 'never', code: 'tool' });
  });
});
