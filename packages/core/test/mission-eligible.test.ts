import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { evaluatePermission, missionEligible, RulesRepo, Store } from '../src/index';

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
