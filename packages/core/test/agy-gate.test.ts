import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { evaluatePermission, isGuardedPath, missionEligible, RulesRepo, Store } from '../src/index';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-agy-gate-')));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const rules = new RulesRepo(Store.open(':memory:')).get(root);
type Ctx = Parameters<typeof missionEligible>[1];
const ctx = (over: Partial<Ctx> = {}): Ctx => ({ projectRoot: root, rules, autonomy: 'autonomo_total', cwd: root, agy: true, ...over }) as Ctx;
const bash = (command: string) => ({ tool: 'Bash', input: { command } });

describe('an agy shell line (PowerShell)', () => {
  it('a plain line in the project root is judged by the usual rules', () => {
    expect(evaluatePermission(bash('pnpm test'), ctx()).decision).toBe('allow');
    expect(missionEligible(bash('pnpm test'), ctx())).toBe(true);
  });

  it.each(['pnpm test %VAR%', 'pnpm test %', 'git diff HEAD^', 'pnpm te^st', 'pnpm test `; ri x', 'echo $env:OS', 'pnpm test @{a=1}', 'pnpm test # x', 'pnpm test\nri x', 'echo a & ri x', 'pnpm test (x)'])(
    'what PowerShell or cmd would read differently asks: %s',
    (c) => {
      expect(evaluatePermission(bash(c), ctx()).decision).toBe('ask');
      expect(missionEligible(bash(c), ctx())).toBe(false);
    },
  );

  it('with no folder, or another one, always asks', () => {
    for (const cwd of [undefined, os.tmpdir(), path.join(root, 'sub')]) {
      expect(evaluatePermission(bash('pnpm test'), ctx({ cwd } as Partial<Ctx>)).decision).toBe('ask');
      expect(missionEligible(bash('pnpm test'), ctx({ cwd } as Partial<Ctx>))).toBe(false);
    }
  });
});

describe('.agents and the Jarbas hook folder', () => {
  const file = path.join(root, '.agents', 'hooks.json');
  it('an edit is never allowed by a rule, the mission or a level, and counts as guarded for the voice', () => {
    for (const tool of ['Write', 'Edit']) expect(evaluatePermission({ tool, input: { file_path: file } }, ctx()).decision).toBe('ask');
    for (const c of ['rm .agents/hooks.json', 'cp x .agents/hooks.json', 'echo x > .AGENTS/hooks.json']) {
      expect(evaluatePermission(bash(c), ctx()).decision).toBe('ask');
      expect(missionEligible(bash(c), ctx())).toBe(false);
    }
    expect(isGuardedPath('.agents/hooks.json')).toBe(true);
    const data = path.join(root, '..', 'jarbas-data');
    expect(evaluatePermission({ tool: 'Write', input: { file_path: path.join(data, 'agy-hook', '.agents', 'hooks.json') } }, ctx({ protectedPaths: [data] })).decision).toBe('ask');
  });
});
