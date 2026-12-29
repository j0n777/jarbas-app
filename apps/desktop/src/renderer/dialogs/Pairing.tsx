import { PAIR_DISABLED, PAIR_LOCKED } from '@jarbas/protocol';
import { sanitize } from '@jarbas/client';
import { useEffect, useId, useReducer, useRef, useState } from 'react';
import type { PairingState } from '../../shared/ipc';
import { type Rpc, errMsg } from '../rpc';
import { Modal } from './Modal';

export interface PairingInfo {
  state: PairingState;
  detail?: string;
  expiresAt?: number;
}

export interface PairingDialogProps {
  pairing: PairingInfo;
  rpc: Rpc;
  /** Asks main for a code (`pairing:start`): the daemon shows it in an OS notification. */
  startPairing(): void;
  /** Clock (tests). */
  now?: () => number;
}

/** The same message for a wrong code, an expired one and any other refusal (the daemon does not tell them apart). */
export const PAIR_REFUSED = 'Código inválido ou expirado. Confira a notificação ou gere um novo código.';
/** The answer never reached the daemon (or never came back): not a verdict on the code. */
export const PAIR_TRANSPORT = 'Não foi possível falar com o Jarbas. Verifique se ele ainda está rodando e tente de novo.';
const isTransportError = (m: string) => /^sem conexão com o Jarbas|^sem resposta do Jarbas|^cancelado$/.test(m);
export const FOCUS_ASSIST_HINT = 'Se a notificação não aparecer, verifique as notificações do Windows (Assistente de Foco).';
const WHERE = 'Digite o código de 6 números que apareceu na notificação.';

const countdown = (ms: number) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * Pairing with a daemon this app did not start (read credential): a 6-digit code shown only in an OS notification is
 * typed here and sent with "Parear" or Enter (never automatically on the 6th digit); main exchanges it
 * for a control credential that never reaches the renderer (we only get `{ paired: true }`). Cannot be dismissed:
 * nothing behind it is usable until paired.
 */
export function PairingDialog({ pairing, rpc, startPairing, now = Date.now }: PairingDialogProps) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const asked = useRef(false);
  const inputId = useId();
  const { state, detail, expiresAt } = pairing;

  // A new pairing state from main ends any "asking" and, unless still waiting for the same code, clears the input.
  useEffect(() => {
    setAsking(false);
    if (state !== 'waiting') {
      setCode('');
      setError(undefined);
    }
  }, [state, detail, expiresAt]);

  // First time we see "needed" without a reason: ask for a code right away (the user only has to read the toast).
  useEffect(() => {
    if (state !== 'needed' || detail !== undefined || asked.current) return;
    asked.current = true;
    setAsking(true);
    startPairing();
  }, [state, detail, startPairing]);

  // Countdown.
  useEffect(() => {
    if (state !== 'waiting' || expiresAt === undefined) return;
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [state, expiresAt]);

  if (state === 'done') return null;

  const remaining = expiresAt === undefined ? undefined : expiresAt - now();
  const expired = remaining !== undefined && remaining <= 0;
  const disabledForGood = state === 'locked' && detail === PAIR_DISABLED;

  const regenerate = () => {
    if (busy || asking || disabledForGood) return;
    setError(undefined);
    setCode('');
    setAsking(true);
    startPairing();
  };

  const confirm = () => {
    if (busy || !/^\d{6}$/.test(code) || expired) return;
    setBusy(true);
    setError(undefined);
    rpc.request({ type: 'pair_confirm', code }).then(
      () => setBusy(false), // main reconnects with control; the `pairing: done` message closes this dialog
      (e) => {
        setBusy(false);
        if (isTransportError(errMsg(e))) return setError(PAIR_TRANSPORT);
        setCode('');
        setError(PAIR_REFUSED);
      },
    );
  };

  const regenButton = (
    <button type="button" className="jdlg-btn" disabled={busy || asking || disabledForGood} onClick={regenerate}>
      {asking ? 'Pedindo código…' : 'Gerar novo código'}
    </button>
  );

  return (
    <Modal title="Parear com o Jarbas" busy={busy}>
      {state === 'needed' && (
        <>
          <p>O Jarbas já está rodando. Para controlá-lo daqui, peça um código de 6 números: ele aparece numa notificação.</p>
          {detail !== undefined && (
            <p className="jdlg-error" role="alert">
              {sanitize(detail, 300)}
            </p>
          )}
          <p className="jdlg-hint">{FOCUS_ASSIST_HINT}</p>
          <div className="jdlg-buttons">{regenButton}</div>
        </>
      )}

      {state === 'waiting' && (
        <>
          <p>{WHERE}</p>
          <div className="jdlg-field">
            <label htmlFor={inputId}>Código de pareamento</label>
            <input
              id={inputId}
              className="jdlg-code"
              value={code}
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              data-autofocus
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              // Enter submits like the button (only with exactly 6 digits and a live code); typing never does.
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                confirm();
              }}
            />
            <span className={`jdlg-hint${expired ? ' is-warn' : ''}`}>
              {remaining === undefined ? 'O código vale por 2 minutos.' : expired ? 'O código expirou. Gere um novo código.' : `expira em ${countdown(remaining)}`}
            </span>
          </div>
          {error && (
            <p className="jdlg-error" role="alert">
              {error}
            </p>
          )}
          {/* Parear right after the field in tab order; the row is laid out reversed so it still sits on the right. */}
          <div className="jdlg-buttons jdlg-buttons-rev">
            <button type="button" className="jdlg-btn primary" disabled={busy || code.length !== 6 || expired} onClick={confirm}>
              Parear
            </button>
            {regenButton}
          </div>
          <details className="jdlg-more">
            <summary>Não apareceu?</summary>
            <div className="jdlg-more-body">
              <span className="jdlg-hint">{FOCUS_ASSIST_HINT}</span>
              <span className="jdlg-hint">Depois, clique em “Gerar novo código”.</span>
            </div>
          </details>
        </>
      )}

      {state === 'locked' && (
        <>
          {disabledForGood ? (
            <p className="jdlg-error">
              O pareamento foi desativado até o Jarbas reiniciar, por excesso de tentativas erradas. Feche o Jarbas que está rodando (console ou outro
              app) e abra de novo.
            </p>
          ) : (
            <p className="jdlg-error">
              {detail === undefined || detail === PAIR_LOCKED
                ? 'Muitas tentativas erradas: o pareamento ficou bloqueado por alguns minutos. Espere e gere um novo código.'
                : `Pareamento bloqueado: ${sanitize(detail, 300)}`}
            </p>
          )}
          <div className="jdlg-buttons">{regenButton}</div>
        </>
      )}
    </Modal>
  );
}
