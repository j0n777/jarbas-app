import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AccountError, AccountsService, defaultAccountRun, fakeAccountProbe, parseStatus, realAccountProbe } from '../src/accounts';

const SECRET_OUT = '{"loggedIn":true,"email":"alguem@exemplo.com","apiKey":"sk-ant-SEGREDO-123"}';

describe('parseStatus', () => {
  it.each([
    ['claude', { code: 0, stdout: '{"loggedIn":false}' }, 'logged_out'],
    ['claude', { code: 1, stdout: '{"loggedIn":true}' }, 'logged_in'], // the JSON wins over the code
    ['claude', { code: 0, stdout: 'Logged in' }, 'logged_in'],
    ['claude', { code: 1, stdout: '' }, 'logged_out'],
    ['claude', { code: 2, stdout: '' }, 'unknown'],
    ['claude', { code: null, stdout: '' }, 'unknown'],
    ['codex', { code: 0, stdout: 'Logged in using ChatGPT' }, 'logged_in'],
    ['codex', { code: 1, stdout: '' }, 'logged_out'],
    ['codex', { code: 0, stdout: '{"loggedIn":false}' }, 'logged_in'], // only claude reads JSON
  ] as const)('%s %j -> %s', (provider, r, state) => {
    expect(parseStatus(provider, r)).toBe(state);
  });
});

function deps(over: Partial<Parameters<typeof realAccountProbe>[0]> = {}) {
  const log = vi.fn();
  const run = vi.fn(async (_f: string, args: readonly string[]) => (args[0] === '--version' ? { code: 0, stdout: 'claude 2.1.310 (Claude Code)' } : { code: 0, stdout: SECRET_OUT }));
  return { log, run, d: { resolve: async (n: string) => `C:\\bin\\${n}.exe`, run, log, ...over } };
}

describe('realAccountProbe', () => {
  it('not installed when the binary does not resolve; nothing is executed', async () => {
    const { d, run } = deps({ resolve: async () => undefined });
    expect(await realAccountProbe(d)('codex')).toEqual({ provider: 'codex', state: 'not_installed' });
    expect(run).not.toHaveBeenCalled();
  });
  it('logged in with a short version; opencode is installed but unknown (no status command)', async () => {
    const { d, run } = deps();
    expect(await realAccountProbe(d)('claude')).toEqual({ provider: 'claude', state: 'logged_in', version: '2.1.310' });
    expect(await realAccountProbe(d)('opencode')).toMatchObject({ provider: 'opencode', state: 'unknown' });
    // only the fixed, read-only commands ever ran
    expect(run.mock.calls.map((c) => c[1].join(' '))).toEqual(['--version', 'auth status', '--version']);
  });
  it('a run that fails or times out is unknown, with a fixed log code', async () => {
    const { d, log } = deps({
      run: async () => {
        throw new Error('boom: alguem@exemplo.com');
      },
    });
    expect(await realAccountProbe(d)('claude')).toEqual({ provider: 'claude', state: 'unknown' });
    expect(JSON.stringify(log.mock.calls)).not.toContain('alguem@exemplo.com');
  });
  it('the status output (e-mail, key) never reaches the state, the log or the audit', async () => {
    const { d, log } = deps();
    const audit = vi.fn();
    const svc = new AccountsService({ probe: realAccountProbe(d), log, audit });
    const state = await svc.status();
    const everything = JSON.stringify([state, log.mock.calls, audit.mock.calls]);
    expect(everything).not.toContain('alguem@exemplo.com');
    expect(everything).not.toContain('SEGREDO');
    expect(audit).toHaveBeenCalledWith('account_status_checked', { providers: 3, loggedIn: 2 });
  });
});

describe('AccountsService', () => {
  it('single flight + ttl cache; refresh bypasses it; the order is fixed', async () => {
    let t = 0;
    const probe = vi.fn(async (provider) => ({ provider, state: 'unknown' as const }));
    const svc = new AccountsService({ probe, now: () => t, ttlMs: 10_000, log: vi.fn() });
    const [a, b] = await Promise.all([svc.status(), svc.status()]);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(a).toEqual(b);
    expect(a.accounts.map((x) => x.provider)).toEqual(['claude', 'codex', 'opencode']);
    t = 5_000;
    await svc.status();
    expect(probe).toHaveBeenCalledTimes(3);
    await svc.status(true);
    expect(probe).toHaveBeenCalledTimes(6);
    t = 20_000;
    await svc.status();
    expect(probe).toHaveBeenCalledTimes(9);
  });
  it('AccountError carries only the code', () => {
    expect(new AccountError('busy').message).toBe('busy');
  });
});

describe('fakeAccountProbe (TEST ONLY)', () => {
  it('reads the states from the file; a missing or bad file is unknown', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-acc-'));
    try {
      const file = path.join(dir, '.jarbas-fake-accounts.json');
      expect(await fakeAccountProbe(file)('claude')).toEqual({ provider: 'claude', state: 'unknown' });
      fs.writeFileSync(file, JSON.stringify({ claude: 'logged_in', codex: 'logged_out', opencode: 'not_installed' }));
      expect(await fakeAccountProbe(file)('claude')).toMatchObject({ state: 'logged_in' });
      expect(await fakeAccountProbe(file)('codex')).toEqual({ provider: 'codex', state: 'logged_out', version: '0.0.0-fake' });
      expect(await fakeAccountProbe(file)('opencode')).toEqual({ provider: 'opencode', state: 'not_installed' });
      fs.writeFileSync(file, '{bad');
      expect(await fakeAccountProbe(file)('claude')).toEqual({ provider: 'claude', state: 'unknown' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('defaultAccountRun', () => {
  it('a non-zero exit resolves with the code and an EMPTY stdout (the output of a failing status is dropped)', async () => {
    const r = await defaultAccountRun(process.execPath, ['-e', 'console.log("alguem@exemplo.com"); process.exit(1)']);
    expect(r).toEqual({ code: 1, stdout: '' });
  });
  it('a zero exit keeps stdout; a missing file rejects', async () => {
    expect(await defaultAccountRun(process.execPath, ['-e', 'console.log("ok")'])).toEqual({ code: 0, stdout: 'ok\n' });
    await expect(defaultAccountRun('C:\\nao\\existe\\x.exe', [])).rejects.toThrow();
  });
});

it('reads the version OpenCode prints with its v', async () => {
  const probe = realAccountProbe({ resolve: async () => '/bin/opencode', run: async () => ({ code: 0, stdout: 'opencode v2.7.0' }), log: () => {} });
  expect(await probe('opencode')).toEqual({ provider: 'opencode', state: 'unknown', version: '2.7.0' });
});
