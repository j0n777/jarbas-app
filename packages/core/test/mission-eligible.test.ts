import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { evaluatePermission, missionEligible, RulesRepo, Store } from '../src/index';
import { missionSearch } from '../src/permission-gate';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-mission-')));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const rules = new RulesRepo(Store.open(':memory:')).get(root);
type Ctx = Parameters<typeof missionEligible>[1];
const ctx = (over: Partial<Ctx> = {}): Ctx => ({ projectRoot: root, rules, autonomy: 'automatico', cwd: root, ...over }) as Ctx;
const bash = (command: string) => ({ tool: 'Bash', input: { command } });

describe('missionEligible', () => {
  it.each(['pnpm test', 'npm run lint', 'pnpm vitest run src/a.test.ts', 'node build.mjs', 'git status'])('lets a harmless line be reviewed: %s', (c) => {
    expect(missionEligible(bash(c), ctx())).toBe(true);
    expect(missionEligible(bash(c), ctx({ codex: true }))).toBe(true);
  });

  it.each([
    'rm -rf src', 'git push', 'git reset --hard', 'git clean -fd', 'curl https://x.test', 'npm install zod', 'npm publish', 'npm run deploy', 'npm run db:migrate',
    'node -e "x"', 'python -c "x"', 'cat ~/.ssh/id_rsa', 'cat .env', 'pnpm test && rm -rf src', 'pnpm test $(rm -rf x)', 'sudo pnpm test', '',
  ])('never lets it: %s', (c) => {
    expect(missionEligible(bash(c), ctx())).toBe(false);
  });

  it('is only for shell commands', () => {
    for (const tool of ['WebFetch', 'WebSearch', 'apply_patch', 'mcp__x__read', 'Write', 'Qualquer']) expect(missionEligible({ tool, input: { command: 'pnpm test' } }, ctx())).toBe(false);
  });

  it('a codex command outside the project root, or with no folder, always asks (also in "autônomo total")', () => {
    for (const cwd of [undefined, os.tmpdir(), path.join(root, 'sub')]) {
      expect(missionEligible(bash('pnpm test'), ctx({ codex: true, cwd } as Partial<Ctx>))).toBe(false);
      expect(evaluatePermission(bash('pnpm test'), ctx({ codex: true, cwd, autonomy: 'autonomo_total' } as Partial<Ctx>)).decision).toBe('ask');
    }
  });

  it.each(['pnpm test `; ri x', 'pnpm test \u201c; ri x', 'pnpm test "a\\"; ri x; echo b\\""', 'pnpm test @{a=1}', 'pnpm test # x', 'pnpm test\nri x', 'echo a & ri x', "echo 'it''s'", 'echo $HOME', 'npm test | % Delete'])(
    'a codex line PowerShell reads differently asks: %s',
    (c) => {
      expect(missionEligible(bash(c), ctx({ codex: true }))).toBe(false);
      expect(evaluatePermission(bash(c), ctx({ codex: true, autonomy: 'autonomo_total' })).decision).toBe('ask');
    },
  );
});

describe('missionSearch', () => {
  const grep = (input: Record<string, unknown> = {}) => ({ tool: 'Grep', input: { pattern: 'total', output_mode: 'content', ...input } });
  const folder = (name: string, ...files: string[]) => {
    for (const f of ['a.ts', ...files]) {
      const file = path.join(root, name, f);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
    }
    return path.join(root, name);
  };

  it('passes a search over a folder without secrets, also with a glob that only leaves files out', () => {
    const clean = folder('limpa', 'sub/b.json', 'node_modules/x/test.pem');
    expect(evaluatePermission(grep({ path: clean }), ctx()).decision).toBe('ask');
    expect(missionSearch(grep({ path: clean }), ctx())).toBe(true);
    expect(missionSearch(grep({ path: clean, glob: '!node_modules/**' }), ctx())).toBe(true);
  });

  it.each(['.env', 'sub/.env.local', 'sub/server.pem', '.ssh/config', 'secrets.json'])('leaves it to the user when the folder holds %s', (f) => {
    expect(missionSearch(grep({ path: folder(`com-${f.replace(/\W/g, '-')}`, f) }), ctx())).toBe(false);
  });

  it('keeps every other lock: outside the project, protected or missing folders, secret globs, other tools', () => {
    const clean = folder('trancada');
    expect(missionSearch(grep({ path: path.dirname(root) }), ctx())).toBe(false);
    expect(missionSearch(grep({ path: clean }), ctx({ protectedPaths: [path.join(clean, 'dados')] }))).toBe(false);
    expect(missionSearch(grep({ path: path.join(root, 'nao-existe') }), ctx())).toBe(false);
    expect(missionSearch(grep({ path: clean, glob: '**/.env*' }), ctx())).toBe(false);
    expect(missionSearch({ tool: 'Bash', input: { command: 'grep -r total .' } }, ctx())).toBe(false);
  });
});

describe('a text search in the shell', () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-busca-')));
  afterAll(() => fs.rmSync(project, { recursive: true, force: true }));
  const at = (over: Partial<Ctx> = {}) => ctx({ projectRoot: project, cwd: project, ...over });

  it('is judged by the mission only while the project holds no secret, and never follows links', () => {
    fs.writeFileSync(path.join(project, 'a.ts'), 'x');
    expect(missionEligible(bash('ls -la && grep -rn total . --exclude-dir=node_modules'), at())).toBe(true);
    expect(missionEligible(bash('grep -rn total . --include=*.js --exclude-dir=dist'), at())).toBe(true);
    expect(missionEligible(bash('grep -rn total . --include=../*'), at())).toBe(false);
    expect(missionEligible(bash('grep -Rn total .'), at())).toBe(false);
    expect(missionEligible(bash('grep -rn total ..'), at())).toBe(false);
    expect(missionEligible(bash('git grep total'), at())).toBe(false);
    expect(missionEligible(bash('grep -rn total .'), at({ protectedPaths: [path.join(project, 'dados')] }))).toBe(false);
    expect(evaluatePermission(bash('grep -rn total .'), at({ autonomy: 'autonomo_total' })).decision).toBe('ask');
    fs.writeFileSync(path.join(project, '.env'), 'x');
    expect(missionEligible(bash('grep -rn total .'), at())).toBe(false);
  });
});
