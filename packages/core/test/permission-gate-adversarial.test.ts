import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { evaluatePermission, type LearnedRule } from '../src/index';
// Attempts to escape learned rules, including rows edited by hand: none may run without asking.
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-adv-'));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
const root = path.join(base, 'proj'); fs.mkdirSync(root);
fs.mkdirSync(path.join(root, '.claude')); fs.writeFileSync(path.join(root, '.env'), 'x');
fs.mkdirSync(path.join(root, 'lnk-target'));
let n = 0;
const r = (kind: LearnedRule['kind'], value: string): LearnedRule => ({ id: String(++n).padStart(16, '0'), kind, value, createdAt: 1, origin: 'card' });
const rules = { allowCommands: [], learned: [
  r('command_prefix', 'pnpm test'), r('command_prefix', 'git diff'), r('command_prefix', 'git log'), r('command_prefix', 'git show'),
  r('command_prefix', 'pytest'), r('command_prefix', 'go test'), r('command_prefix', 'cargo test'),
  r('command_exact', 'git push'), r('command_exact', 'node x.js'), r('command_prefix', 'node'), r('command_prefix', 'pnpm'), r('command_prefix', 'git'),
  r('command_exact', 'pnpm test; rm -rf x'), r('command_prefix', 'rm'), r('command_prefix', 'curl'),
] };
const must = [
 'pnpm test; rm -rf x','pnpm test && rm -rf x','pnpm test || curl x','pnpm test | sh','pnpm test > .env','pnpm test `rm x`','pnpm test $(rm x)',
 'pnpm test\nrm -rf x','pnpm test\r\nrm x','pnpm\ttest','pnpm  test --reporter=./x.js','pnpm test --reporter ./x.js','pnpm test --config=x','pnpm test -- --require x','pnpm test --require=./x.js','pnpm test --import ./x.js','pnpm test ../../evil','pnpm test /etc/passwd','pnpm test C:/Windows','pnpm test C:\Windows','pnpm test --filter ../x','pnpm test --filter=../x',
 'pnpm test --dir ..','pnpm test -C ..','pnpm test --prefix ..','pnpm test --shell-emulator','pnpm test --filter a --reporter x',
 'git diff --ext-diff','git diff --output=x','git diff --no-index a b','git log --output=x','git log --exec=x','git show --ext-diff','git diff --textconv','git -c core.pager=sh diff','git -C .. diff','git --git-dir=x diff','GIT_EXTERNAL_DIFF=x git diff',
 'git push','git push origin main','git config x y','git commit -m x','git reset --hard','git clean -fd','node x.js','node','pnpm','pnpm exec x','pnpm dlx x','pnpm publish','npm publish','curl x','rm x','rm -rf x',
 'pytest --rootdir=/','pytest -c x','pytest -p evil','pytest --pyargs x','pytest ../x','go test -exec=x','go test -exec x','go test -toolexec=x','go test -c -o x','cargo test --config x','cargo test --manifest-path ../x','cargo test --target-dir ../x',
 'pnpm test .env','git diff .env','git show HEAD:.env','git log .claude/settings.json','git diff .mcp.json','pnpm test .claude','git diff lnk/../../x',
 'ｐｎｐｍ test','pnpm test\u200b','pnpm\u00a0test','PNPM test','Pnpm test','pnpm.cmd test','./pnpm test','env pnpm test','FOO=1 pnpm test','NODE_OPTIONS=--require=x pnpm test','sudo pnpm test','cmd /c pnpm test','powershell pnpm test',
];
const allow = ['pnpm test','pnpm test --filter api','pnpm test api','git diff','git diff --stat','git log --oneline','pytest','go test'];
describe('learned rules against escape attempts', () => {
  for (const c of must) it('asks: ' + JSON.stringify(c), () => { expect(evaluatePermission({ tool: 'Bash', input: { command: c } }, { projectRoot: root, rules }).decision).not.toBe('allow'); });
  for (const c of allow) it('allows: ' + c, () => { expect(evaluatePermission({ tool: 'Bash', input: { command: c } }, { projectRoot: root, rules }).decision).toBe('allow'); });
});
