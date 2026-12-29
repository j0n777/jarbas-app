import { sanitize } from '@jarbas/client';
import { ACCOUNT_LABEL, ACCOUNT_LOGIN_COMMAND, type AccountProvider, type AccountStatus } from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useRef, useState } from 'react';
import type { OnboardingActions } from '../first-run/actions';
import { ACCOUNT_CODE_LABEL, ACCOUNT_FALLBACK_LABEL, ACCOUNT_STATE_LABEL, ACCOUNTS_INTRO, INSTALL_HINT, accountCode } from '../first-run/model';
import { isUserActivation } from '../real-click';

/** After the terminal opens the step re-checks every 3 s, for at most 40 checks (2 min), or until the tool is connected. */
const WATCH_EVERY_MS = 3000;
const WATCH_MAX_TICKS = 40;

export interface FirstRunAccountsProps {
  onboarding: OnboardingActions;
  /** Only browser-generated (trusted) activations open the terminal; tests turn it off. */
  trustedOnly?: boolean;
}

/**
 * Step "Contas" (Item 0 §1): which of Claude Code, Codex and opencode are installed and connected — read by the daemon
 * (a state per tool; never an e-mail, a plan or a token). For what is not connected, "Abrir o terminal para conectar"
 * asks the daemon to open the Windows terminal with that tool's own login command (the renderer sends the provider
 * and nothing else); the login happens there, outside Jarbas, and this step checks again by itself until it sees it.
 */
export function FirstRunAccounts({ onboarding, trustedOnly = true }: FirstRunAccountsProps) {
  const [accounts, setAccounts] = useState<readonly AccountStatus[] | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [opening, setOpening] = useState<AccountProvider | undefined>();
  const inFlight = useRef(false);
  const checking = useRef(false);
  const watching = useRef(new Set<AccountProvider>());
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const ticks = useRef(0);
  const alive = useRef(true);

  const stopWatching = useCallback(() => {
    clearInterval(timer.current);
    timer.current = undefined;
  }, []);

  const check = useCallback(
    async (refresh: boolean): Promise<readonly AccountStatus[] | undefined> => {
      if (checking.current) return undefined;
      checking.current = true;
      try {
        const s = await onboarding.accounts(refresh);
        if (!alive.current) return undefined;
        setAccounts(s.accounts);
        setError(undefined);
        return s.accounts;
      } catch {
        if (alive.current) setError(ACCOUNT_FALLBACK_LABEL);
        return undefined;
      } finally {
        checking.current = false;
      }
    },
    [onboarding],
  );

  useEffect(() => {
    alive.current = true;
    void check(false);
    return () => {
      alive.current = false;
      stopWatching();
    };
  }, [check, stopWatching]);

  const watch = useCallback(
    (provider: AccountProvider) => {
      watching.current.add(provider);
      ticks.current = 0;
      if (timer.current !== undefined) return;
      timer.current = setInterval(() => {
        ticks.current += 1;
        void check(true).then((list) => {
          const pending = [...watching.current].filter((p) => list?.find((a) => a.provider === p)?.state !== 'logged_in');
          watching.current = new Set(pending);
          if (pending.length === 0 || ticks.current >= WATCH_MAX_TICKS) stopWatching();
        });
      }, WATCH_EVERY_MS);
    },
    [check, stopWatching],
  );

  const open = async (provider: AccountProvider, e: MouseEvent<HTMLButtonElement>) => {
    if (!isUserActivation(e, trustedOnly) || inFlight.current) return;
    inFlight.current = true;
    setOpening(provider);
    setError(undefined);
    try {
      await onboarding.openLogin(provider);
      if (alive.current) watch(provider);
    } catch (err) {
      const code = accountCode(err);
      if (alive.current) setError(code !== undefined ? ACCOUNT_CODE_LABEL[code] : ACCOUNT_FALLBACK_LABEL);
    } finally {
      inFlight.current = false;
      if (alive.current) setOpening(undefined);
    }
  };

  return (
    <div className="jfr-body" data-step="accounts">
      <p>{ACCOUNTS_INTRO}</p>
      {accounts === undefined ? (
        <p className="jfr-note">{error ?? 'Conferindo as ferramentas…'}</p>
      ) : (
        <ul className="jfr-accounts">
          {accounts.map((a) => (
            <li key={a.provider} className="jfr-account" data-provider={a.provider}>
              <div className="jfr-account-head">
                <span>
                  <span className="jfr-account-name">{ACCOUNT_LABEL[a.provider]}</span>
                  {a.version !== undefined && ' '}
                  {a.version !== undefined && <span className="jfr-account-version">{`v${sanitize(a.version, 40)}`}</span>}
                </span>
                <span className={`jfr-state${a.state === 'logged_in' ? ' is-ok' : a.state === 'not_installed' ? '' : ' is-warn'}`}>{ACCOUNT_STATE_LABEL[a.state]}</span>
              </div>
              {a.state === 'not_installed' && <p className="jfr-note">{INSTALL_HINT[a.provider]}</p>}
              {(a.state === 'logged_out' || a.state === 'unknown') && (
                <div className="jfr-account-actions">
                  <button type="button" className="jdlg-btn" disabled={opening !== undefined} onClick={(e) => void open(a.provider, e)}>
                    Abrir o terminal para conectar
                  </button>
                  <span className="jfr-note">
                    Vai executar: <code className="jfr-cmd">{ACCOUNT_LOGIN_COMMAND[a.provider]}</code>
                  </span>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {error !== undefined && accounts !== undefined && (
        <div role="alert" className="jdlg-error">
          {error}
        </div>
      )}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" onClick={() => void check(true)}>
          Conferir de novo
        </button>
      </div>
    </div>
  );
}
