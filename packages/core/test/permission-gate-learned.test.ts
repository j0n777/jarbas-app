import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluatePermission, type LearnedRule, type ProjectRules } from '../src/index';

let base: string;
let root: string;

beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-learned-'));
  root = path.join(base, 'proj');
  fs.mkdirSync(root);
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

let n = 0;
const rule = (kind: LearnedRule['kind'], value: string): LearnedRule => ({
  id: (++n).toString(16).padStart(16, '0'), kind, value, createdAt: 1, origin: 'card',
});
const rulesWith = (...learned: LearnedRule[]): ProjectRules => ({ allowCommands: [], learned });
const bash = (command: string, rules: ProjectRules, autonomy?: 'perguntar' | 'autonomo_total') =>
  evaluatePermission({ tool: 'Bash', input: { command } }, { projectRoot: root, rules, autonomy });

describe('learned exact command rule', () => {
  const rules = rulesWith(rule('command_exact', 'pnpm test --filter api'));

  it('allows only the identical text', () => {
    expect(bash('pnpm test --filter api', rules)).toEqual({ decision: 'allow', rule: 'learned:exact' });
    expect(bash('pnpm test --filter api2', rules).decision).toBe('ask');
    expect(bash('pnpm test', rules).decision).toBe('ask');
    expect(bash('pnpm test --filter api --run', rules).decision).toBe('ask');
  });
});

describe('learned prefix command rule', () => {
  const rules = rulesWith(rule('command_prefix', 'pnpm test'));

  it.each(['pnpm test', 'pnpm test --filter api src/a.test.ts'])('allows %s', (c) => {
    expect(bash(c, rules)).toEqual({ decision: 'allow', rule: 'learned:prefix' });
  });

  it.each([
    'pnpm test --reporter=./x.js',
    'pnpm test; rm -rf x',
    'pnpm test > f',
    'pnpm testing',
    'pnpm\ttest',
    'pnpm test ​',
    'pnpm test ../x',
    'pnpm test --config x',
  ])('asks for %j', (c) => {
    expect(bash(c, rules).decision).toBe('ask');
  });
});

describe('learned rules are re-validated on every use', () => {
  it('ignores a hand-written rule for a network or interpreter command', () => {
    const rules = rulesWith(rule('command_prefix', 'git push'), rule('command_exact', 'node x.js'), rule('command_exact', 'git push'), rule('command_exact', 'rm -rf build'));
    expect(bash('git push', rules).decision).toBe('ask');
    expect(bash('git push origin main', rules).decision).toBe('ask');
    expect(bash('node x.js', rules).decision).toBe('ask');
    expect(bash('rm -rf build', rules).decision).toBe('ask');
  });

  it('ignores an exact rule on a path outside the project', () => {
    expect(bash('git add ../x.ts', rulesWith(rule('command_exact', 'git add ../x.ts'))).decision).toBe('ask');
  });

  it('ignores a prefix that is not in the closed list', () => {
    expect(bash('pnpm install', rulesWith(rule('command_prefix', 'pnpm'))).decision).toBe('ask');
    expect(bash('pnpm run build', rulesWith(rule('command_prefix', 'pnpm run'))).decision).toBe('ask');
  });
});

describe('legacy allowCommands and old rows', () => {
  it('keeps the manual list working, with a code that does not carry the command', () => {
    expect(bash('pnpm test --filter core', { allowCommands: ['pnpm test'], learned: [] })).toEqual({ decision: 'allow', rule: 'allowlisted-command' });
    expect(bash('pnpm test', { allowCommands: ['pnpm test'] })).toEqual({ decision: 'allow', rule: 'allowlisted-command' });
    expect(bash('pnpm testx', { allowCommands: ['pnpm test'] }).decision).toBe('ask');
  });
});

describe('autonomo_total keeps asking for the dangerous', () => {
  it('a learned rule never frees a destructive line', () => {
    const rules = rulesWith(rule('command_exact', 'rm -rf build'), rule('command_prefix', 'pnpm test'));
    expect(bash('rm -rf build', rules, 'autonomo_total').decision).toBe('ask');
    expect(bash('pnpm test; rm -rf build', rules, 'autonomo_total').decision).toBe('ask');
    expect(bash('pnpm test', rules, 'autonomo_total')).toEqual({ decision: 'allow', rule: 'learned:prefix' });
  });
});

describe('learned tool rules', () => {
  const tool = (name: string, input: Record<string, unknown>, rules: ProjectRules) =>
    evaluatePermission({ tool: name, input }, { projectRoot: root, rules });

  it('a tool_domain rule frees WebFetch of that exact host only', () => {
    const rules = rulesWith(rule('tool_domain', 'docs.python.org'));
    expect(tool('WebFetch', { url: 'https://docs.python.org/a' }, rules)).toEqual({ decision: 'allow', rule: 'learned:tool' });
    for (const url of [
      'https://evil.docs.python.org/',
      'https://docs.python.org.evil.com/',
      'http://docs.python.org/',
      'https://docs.python.org:8080/',
      'https://user:p@docs.python.org/',
      'https://127.0.0.1/',
      'file:///etc/passwd',
    ]) {
      expect(tool('WebFetch', { url }, rules).decision).toBe('ask');
    }
    expect(tool('WebSearch', { query: 'x', url: 'https://docs.python.org/' }, rules).decision).toBe('ask');
    expect(tool('Bash', { command: 'curl https://docs.python.org/' }, rules).decision).toBe('ask');
  });

  it('a hand-written domain rule for an IP, localhost or a wildcard is ignored', () => {
    const rules = rulesWith(rule('tool_domain', '127.0.0.1'), rule('tool_domain', 'localhost'), rule('tool_domain', '*.python.org'), rule('tool_domain', 'docs.python.org/a'));
    expect(tool('WebFetch', { url: 'https://127.0.0.1/' }, rules).decision).toBe('ask');
    expect(tool('WebFetch', { url: 'https://localhost/' }, rules).decision).toBe('ask');
    expect(tool('WebFetch', { url: 'https://docs.python.org/a' }, rules).decision).toBe('ask');
  });

  it('an mcp_tool rule frees only the exact name', () => {
    const rules = rulesWith(rule('mcp_tool', 'mcp__srv__lookup'));
    expect(tool('mcp__srv__lookup', {}, rules)).toEqual({ decision: 'allow', rule: 'learned:tool' });
    expect(tool('mcp__srv__lookup2', {}, rules).decision).toBe('ask');
    expect(tool('mcp__other__lookup', {}, rules).decision).toBe('ask');
  });

  it('an mcp_tool rule on a dangerous name is ignored', () => {
    const rules = rulesWith(rule('mcp_tool', 'mcp__srv__delete_row'));
    expect(tool('mcp__srv__delete_row', {}, rules).decision).toBe('ask');
  });

  it('a rule of the wrong kind does not free the tool', () => {
    expect(tool('mcp__srv__lookup', {}, rulesWith(rule('tool_domain', 'mcp__srv__lookup'))).decision).toBe('ask');
    expect(tool('WebFetch', { url: 'https://docs.python.org/' }, rulesWith(rule('mcp_tool', 'docs.python.org'))).decision).toBe('ask');
  });
});
