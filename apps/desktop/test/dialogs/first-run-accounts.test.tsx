// @vitest-environment jsdom
import type { AccountProvider, AccountState, AccountsState } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FirstRunAccounts } from '../../src/renderer/dialogs/FirstRunAccounts';
import type { OnboardingActions } from '../../src/renderer/first-run/actions';
import { ACCOUNT_CODE_LABEL, ACCOUNT_FALLBACK_LABEL, ACCOUNT_STATE_LABEL, ACCOUNTS_INTRO, accountCode } from '../../src/renderer/first-run/model';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const state = (s: Partial<Record<AccountProvider, AccountState>>, version?: string): AccountsState => ({
  accounts: (['claude', 'codex', 'opencode'] as const).map((provider) => ({ provider, state: s[provider] ?? 'unknown', ...(version !== undefined ? { version } : {}) })),
  checkedAt: 1,
});
function mount(initial: Partial<Record<AccountProvider, AccountState>>, version?: string) {
  let current = state(initial, version);
  const onboarding: OnboardingActions = {
    accounts: vi.fn(async () => current),
    openLogin: vi.fn(async () => {}),
    firstRun: vi.fn(),
    getName: vi.fn(async () => ''),
    setName: vi.fn(async () => {}),
    getStyle: vi.fn(async () => 'balanced' as const),
    setStyle: vi.fn(async () => {}),
    autonomyLevel: vi.fn(async () => 'perguntar' as const),
    setLevel: vi.fn(async () => {}),
  };
  render(<FirstRunAccounts onboarding={onboarding} trustedOnly={false} />);
  return { onboarding, set: (s: Partial<Record<AccountProvider, AccountState>>) => (current = state(s, version)) };
}
const flush = () =>
  act(async () => {
    await Promise.resolve();
  });
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });

describe('accountCode', () => {
  it('the error text of the daemon is the code; anything else is not one', () => {
    expect(accountCode(new Error('launch_failed'))).toBe('launch_failed');
    expect(accountCode(new Error(' busy '))).toBe('busy');
    expect(accountCode(new Error('sem resposta do Jarbas (tempo esgotado)'))).toBeUndefined();
    expect(accountCode('unsupported_platform')).toBe('unsupported_platform');
    expect(accountCode(undefined)).toBeUndefined();
  });
});

describe('FirstRunAccounts (spec A step 2, item 0 §1)', () => {
  it('shows each tool with its state, the honest intro and the install hint; offers the login only where it makes sense', async () => {
    mount({ claude: 'logged_in', codex: 'logged_out', opencode: 'not_installed' });
    await flush();
    expect(screen.getByText(ACCOUNTS_INTRO)).toBeTruthy();
    expect(screen.getByText(ACCOUNT_STATE_LABEL.logged_in)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Abrir o terminal para conectar/ })).toHaveLength(1);
    expect(screen.getByText(/claude auth login|codex login/).textContent).toContain('codex login');
    expect(screen.getByText(/Instale o opencode/)).toBeTruthy();
  });

  it('an installed tool whose login the daemon cannot read (opencode) says so and still offers the terminal', async () => {
    mount({ claude: 'logged_in', codex: 'logged_in', opencode: 'unknown' });
    await flush();
    expect(screen.getByText(ACCOUNT_STATE_LABEL.unknown)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Abrir o terminal para conectar/ })).toHaveLength(1);
    expect(screen.getByText('opencode auth login')).toBeTruthy();
  });

  it('"Abrir o terminal" sends only the provider; then the step re-checks by itself until it is connected', async () => {
    vi.useFakeTimers();
    const t = mount({ claude: 'logged_in', codex: 'logged_out', opencode: 'not_installed' });
    await flush();
    click(screen.getByRole('button', { name: /Abrir o terminal para conectar/ }));
    await flush();
    expect(t.onboarding.openLogin).toHaveBeenCalledWith('codex');
    t.set({ claude: 'logged_in', codex: 'logged_in', opencode: 'not_installed' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100);
    });
    expect(t.onboarding.accounts).toHaveBeenLastCalledWith(true);
    expect(screen.queryByRole('button', { name: /Abrir o terminal para conectar/ })).toBeNull();
    const calls = (t.onboarding.accounts as ReturnType<typeof vi.fn>).mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect((t.onboarding.accounts as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls); // connected: it stopped polling
  });

  it('keeps checking (at most 40 times) while the login is not done, and stops after that', async () => {
    vi.useFakeTimers();
    const t = mount({ claude: 'logged_in', codex: 'logged_out', opencode: 'not_installed' });
    await flush();
    click(screen.getByRole('button', { name: /Abrir o terminal para conectar/ }));
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000 * 45);
    });
    const forced = (t.onboarding.accounts as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === true).length;
    expect(forced).toBe(40);
  });

  it('"Conferir de novo" forces a re-check; an error becomes the fixed label of its code, never the raw text', async () => {
    const t = mount({ codex: 'logged_out' });
    await flush();
    click(screen.getByRole('button', { name: 'Conferir de novo' }));
    await flush();
    expect(t.onboarding.accounts).toHaveBeenLastCalledWith(true);
    (t.onboarding.openLogin as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('launch_failed'));
    click(screen.getAllByRole('button', { name: /Abrir o terminal para conectar/ })[0]!);
    await flush();
    expect(screen.getByText(ACCOUNT_CODE_LABEL.launch_failed)).toBeTruthy();
    (t.onboarding.openLogin as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('C:\\Users\\segredo'));
    click(screen.getAllByRole('button', { name: /Abrir o terminal para conectar/ })[0]!);
    await flush();
    expect(screen.getByText(ACCOUNT_FALLBACK_LABEL)).toBeTruthy();
    expect(document.body.textContent).not.toContain('segredo');
  });

  it('a hostile version string is shown clean', async () => {
    mount({ claude: 'logged_in', codex: 'logged_in', opencode: 'logged_in' }, '1.2\u202E\u001b[2J.3');
    await flush();
    expect(document.body.textContent).not.toContain('\u202E');
    expect(document.body.textContent).not.toContain('\u001b');
  });

  it('a second click while one is in flight sends nothing more', async () => {
    const t = mount({ codex: 'logged_out' });
    await flush();
    let release: () => void = () => {};
    (t.onboarding.openLogin as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    const b = screen.getAllByRole('button', { name: /Abrir o terminal para conectar/ })[0]!;
    click(b);
    click(b);
    expect(t.onboarding.openLogin).toHaveBeenCalledTimes(1);
    release();
    await flush();
  });
});
