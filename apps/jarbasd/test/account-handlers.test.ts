import type { AccountProvider, AccountState } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountError, type AccountProbe } from '../src/accounts';
import type { LoginLauncher } from '../src/login-launcher';
import { bootDaemon, cleanup } from './helpers/external-world';

afterEach(cleanup);

function fakes(states: Partial<Record<AccountProvider, AccountState>> = {}, launch?: LoginLauncher['launch']) {
  const live = { claude: 'logged_in', codex: 'logged_out', opencode: 'not_installed', ...states } as Record<AccountProvider, AccountState>;
  const probe: AccountProbe = vi.fn(async (provider: AccountProvider) => ({ provider, state: live[provider] }));
  const launched: AccountProvider[] = [];
  const launcher: LoginLauncher = {
    launch:
      launch ??
      (async (p) => {
        launched.push(p);
        live[p] = 'logged_in'; // the user finished the login in the console window
      }),
  };
  return { probe, launcher, launched };
}
type Accounts = { accounts: { provider: string; state: string }[] };

describe('get_accounts / open_account_login (Item 0 §1)', () => {
  it('returns the three accounts in order; the ttl cache holds; refresh re-checks', async () => {
    const f = fakes();
    const t = await bootDaemon({ accounts: { probe: f.probe, launcher: f.launcher } });
    const s = (await t.ctl.request({ type: 'get_accounts' })) as Accounts;
    expect(s.accounts.map((x) => [x.provider, x.state])).toEqual([['claude', 'logged_in'], ['codex', 'logged_out'], ['opencode', 'not_installed']]);
    await t.ctl.request({ type: 'get_accounts' });
    expect(f.probe).toHaveBeenCalledTimes(3);
    await t.ctl.request({ type: 'get_accounts', refresh: true });
    expect(f.probe).toHaveBeenCalledTimes(6);
  });

  it('opens the login with the provider only; the re-check then shows it logged in; the audit has the provider and nothing else', async () => {
    const f = fakes();
    const t = await bootDaemon({ accounts: { probe: f.probe, launcher: f.launcher } });
    expect(await t.ctl.request({ type: 'open_account_login', provider: 'codex' })).toEqual({ opened: true });
    expect(f.launched).toEqual(['codex']);
    const s = (await t.ctl.request({ type: 'get_accounts', refresh: true })) as Accounts;
    expect(s.accounts.find((a) => a.provider === 'codex')?.state).toBe('logged_in');
    expect(t.auditOf('account_login_opened')).toEqual([{ provider: 'codex' }]);
  });

  it('a provider that is not installed is refused by code, without launching anything', async () => {
    const f = fakes();
    const t = await bootDaemon({ accounts: { probe: f.probe, launcher: f.launcher } });
    await expect(t.ctl.request({ type: 'open_account_login', provider: 'opencode' })).rejects.toThrow('not_installed');
    expect(f.launched).toEqual([]);
    expect(t.auditOf('account_refused')).toEqual([{ code: 'not_installed' }]);
  });

  it('a second login for the same provider within 10 s is busy; a failing launcher maps to its code', async () => {
    const f = fakes();
    const t = await bootDaemon({ accounts: { probe: f.probe, launcher: f.launcher } });
    await t.ctl.request({ type: 'open_account_login', provider: 'codex' });
    await expect(t.ctl.request({ type: 'open_account_login', provider: 'codex' })).rejects.toThrow('busy');
    const g = fakes({}, async () => {
      throw new AccountError('launch_failed');
    });
    const u = await bootDaemon({ accounts: { probe: g.probe, launcher: g.launcher } });
    await expect(u.ctl.request({ type: 'open_account_login', provider: 'codex' })).rejects.toThrow('launch_failed');
    expect(u.auditOf('account_refused')).toEqual([{ code: 'launch_failed' }]);
  });

  it('a read client cannot use them; without accounts the daemon says so', async () => {
    const f = fakes();
    const t = await bootDaemon({ accounts: { probe: f.probe, launcher: f.launcher } });
    const r = await t.read();
    await expect(r.request({ type: 'get_accounts' })).rejects.toThrow();
    await expect(r.request({ type: 'open_account_login', provider: 'codex' })).rejects.toThrow();
    expect(f.launched).toEqual([]);
    const bare = await bootDaemon();
    await expect(bare.ctl.request({ type: 'get_accounts' })).rejects.toThrow('contas indisponíveis');
  });
});
