import { sanitize } from '@jarbas/client';
import { BRIDGE_TEXT_MAX, type BridgeId, type BridgeWait } from '@jarbas/protocol';
import { type ReactNode, type RefObject, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { BridgeActions } from '../bridges/actions';
import { useNow } from '../island/useNow';
import { errMsg } from '../rpc';
import './mind.css';

/* The pieces the "Outros agentes" sections share: the wait, the text with its counter and the answer from outside. */

export const ERROR_MAX = 300;
export const fail = (e: unknown) => sanitize(errMsg(e), ERROR_MAX);

/**
 * The daemon's wait for the user's own question to one bridge: ours, or one left from an earlier opening of the dialog
 * (`onLeftoverEnd` tells how that one finished: its answer did not come here).
 */
export function useBridgeWait(actions: BridgeActions, bridge: BridgeId, inFlight: RefObject<boolean>, onLeftoverEnd: (state: BridgeWait['state']) => void) {
  const [wait, setWait] = useState<BridgeWait | undefined>();
  const waitRef = useRef<BridgeWait | undefined>(undefined);
  /** The user asked to cancel the question in flight: its rejection is not an error. */
  const cancelled = useRef(false);
  const ended = useRef(onLeftoverEnd);
  ended.current = onLeftoverEnd;

  const keep = useCallback((w: BridgeWait | undefined) => {
    waitRef.current = w;
    setWait(w);
  }, []);
  const isMine = useCallback((w: BridgeWait) => w.bridge === bridge && w.origin === 'user', [bridge]);

  useEffect(() => {
    const off = actions.onWait((w) => {
      if (!isMine(w)) return;
      if (w.state === 'waiting') return keep(w);
      if (waitRef.current?.id !== w.id) return;
      keep(undefined);
      if (!inFlight.current) ended.current(w.state);
    });
    actions.waits().then(
      (list) => {
        const open = list.find((w) => isMine(w) && w.state === 'waiting');
        if (open && !waitRef.current) keep(open);
      },
      () => {
        /* the pushes still arrive */
      },
    );
    return off;
  }, [actions, inFlight, isMine, keep]);

  /** Returns what to tell the user when it could not cancel. */
  const cancel = async (): Promise<string | undefined> => {
    try {
      // the push that names the wait may not be here yet: ask for it
      const id = waitRef.current?.id ?? (await actions.waits()).find((w) => isMine(w) && w.state === 'waiting')?.id;
      if (id === undefined) return 'Ainda não há o que cancelar. Tente de novo em um instante.';
      cancelled.current = true;
      await actions.cancel(id);
      return undefined;
    } catch (e) {
      cancelled.current = false;
      return fail(e);
    }
  };

  return { wait, keep, cancel, cancelled };
}

export function PendingWait({ message, wait, sentAt, onCancel }: { message: string; wait: BridgeWait | undefined; sentAt: number | undefined; onCancel(): void }) {
  const now = useNow(() => true, Date.now);
  const seconds = Math.max(0, Math.floor((now - (sentAt ?? wait?.startedAt ?? now)) / 1000));
  return (
    <div className="jdlg-pending">
      <span>
        <span role="status">{message}</span> {seconds} s{wait ? ` (limite de ${Math.round(wait.limitMs / 1000)} s)` : ''}
        {sentAt !== undefined ? '. A janela fica aberta até a resposta chegar; para fechar antes, cancele.' : ''}
      </span>
      <button type="button" className="jdlg-btn" data-autofocus onClick={onCancel}>
        Cancelar
      </button>
    </div>
  );
}

/** A bridge that cannot be used: what is wrong, what to do, and the way to check again. */
export function BridgeProblem({ title, cause, next, onRetry }: { title: string; cause?: string | undefined; next: string; onRetry(): void }) {
  const text = cause?.trim();
  return (
    <div className="jdlg-card">
      <strong>{title}</strong>
      {text && (
        <p className="jdlg-error" role="alert">
          {text.charAt(0).toUpperCase() + text.slice(1)}
          {/[.!?]$/.test(text) ? '' : '.'}
        </p>
      )}
      <p>{next}</p>
      <div>
        <button type="button" className="jdlg-btn primary" onClick={onRetry}>
          Verificar de novo
        </button>
      </div>
    </div>
  );
}

export const textFits = (text: string) => text.trim() !== '' && text.length <= BRIDGE_TEXT_MAX;

export function TextField({ label, value, readOnly, describedBy, onChange }: { label: string; value: string; readOnly: boolean; describedBy?: string; onChange(value: string): void }) {
  const id = useId();
  const count = useId();
  const tooLong = value.length > BRIDGE_TEXT_MAX;
  return (
    <div className="jdlg-field">
      <label htmlFor={id}>{label}</label>
      <textarea id={id} rows={6} value={value} readOnly={readOnly} aria-describedby={describedBy ? `${count} ${describedBy}` : count} aria-invalid={tooLong || undefined} onChange={(e) => onChange(e.target.value)} />
      <span id={count} className={tooLong ? 'jdlg-error' : 'jdlg-hint'}>
        {value.length} de {BRIDGE_TEXT_MAX} caracteres{tooLong ? ': texto longo demais' : ''}
      </span>
    </div>
  );
}

/** Another program's answer (already sanitized by the caller): plain text in a read-only box, never markup or links. */
export function ReplyBox({ label, reply, children }: { label: string; reply: string; children?: ReactNode }) {
  const id = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const [notice, setNotice] = useState<string | undefined>();
  const root = useRef<HTMLDivElement>(null);
  /** Filled after the box is on screen, so a screen reader hears it. */
  const [arrived, setArrived] = useState('');
  useEffect(() => {
    setNotice(undefined);
    setArrived('Resposta chegou.');
    root.current?.scrollIntoView?.({ block: 'nearest' });
  }, [reply]);

  const copy = () => {
    // selecting inside the dialog keeps the focus trap out of the way (the app grants no clipboard permission)
    box.current?.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    setNotice(ok ? 'Resposta copiada.' : 'Não consegui copiar o texto.');
  };

  return (
    <div ref={root} className="jdlg-field mind-reply">
      <p className="mind-note" role="status">
        {arrived}
      </p>
      <label htmlFor={id}>{label}</label>
      <textarea id={id} ref={box} rows={8} readOnly value={reply} />
      {children}
      {notice && (
        <p className="jdlg-hint" role="status">
          {notice}
        </p>
      )}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn" onClick={copy}>
          Copiar resposta
        </button>
      </div>
    </div>
  );
}
