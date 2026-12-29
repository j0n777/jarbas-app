import { sanitize } from '@jarbas/client';
import type { BridgeId, BridgeWait } from '@jarbas/protocol';
import { useEffect, useRef, useState } from 'react';
import { useNow } from '../island/useNow';
import type { Rpc } from '../rpc';
import './bridge-wait.css';

const BRIDGE_NAME: Record<BridgeId, string> = { hermes: 'Hermes', grok: 'Grok Bot', muse: 'Muse' };

/** "Esperando o Hermes (perfil x)…": fixed words plus the sanitized profile id; nothing else is ever in a wait. */
export function waitLabel(w: Pick<BridgeWait, 'bridge' | 'target'>): string {
  const target = w.target ? sanitize(w.target, 80) : '';
  return `Esperando o ${BRIDGE_NAME[w.bridge]}${target ? ` (perfil ${target})` : ''}…`;
}

/** `bridge_cancel` over the request channel. */
export const bridgeCancel =
  (rpc: Rpc) =>
  (id: string): Promise<unknown> =>
    rpc.request({ type: 'bridge_cancel', id });

function Row({ wait, now, onCancel }: { wait: BridgeWait; now: number; onCancel?: (id: string) => Promise<unknown> }) {
  // 'sent' stays disabled until the daemon's `cancelled` push removes the row
  const [cancel, setCancel] = useState<'idle' | 'sent' | 'failed'>('idle');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const seconds = Math.max(0, Math.floor((now - wait.startedAt) / 1000));
  return (
    <div className="bw-row">
      <span className="bw-dot" aria-hidden="true" />
      <span className="bw-text">{waitLabel(wait)}</span>
      <span className="bw-secs">{seconds} s</span>
      {cancel === 'failed' && (
        <span className="bw-error" role="alert">
          Não consegui cancelar.
        </span>
      )}
      {onCancel && (
        <button
          type="button"
          className="bw-cancel"
          aria-label={`Cancelar a espera do ${BRIDGE_NAME[wait.bridge]}`}
          disabled={cancel === 'sent'}
          onClick={() => {
            setCancel('sent');
            onCancel(wait.id).catch(() => {
              if (alive.current) setCancel('failed');
            });
          }}
        >
          Cancelar
        </button>
      )}
    </div>
  );
}

type Props = { waits: readonly BridgeWait[]; onCancel?: (id: string) => Promise<unknown>; clock?: () => number };

/**
 * For screen readers: the labels alone, in a status region that is always there (an added region is often not announced)
 * and never holds the seconds, so nothing is read out every second.
 */
export function BridgeWaitAnnouncer({ waits }: Pick<Props, 'waits'>) {
  return (
    <span className="bw-sr" role="status" data-ui="bridge-wait-status">
      {waits.map(waitLabel).join(' ')}
    </span>
  );
}

/** The open bridge waits, one row each; nothing while there is none. Without `onCancel` it is read-only (the HUD). */
export function BridgeWaitRows({ waits, onCancel, clock = Date.now }: Props) {
  const now = useNow(() => waits.length > 0, clock);
  if (waits.length === 0) return null;
  return (
    <div className="bw" data-ui="bridge-wait">
      {waits.map((w) => (
        <Row key={w.id} wait={w} now={now} {...(onCancel ? { onCancel } : {})} />
      ))}
    </div>
  );
}

/** Both together. The dock places them apart: its bar, menu and cards are laid out as neighbours. */
export function BridgeWaitStatus(props: Props) {
  return (
    <>
      <BridgeWaitAnnouncer waits={props.waits} />
      <BridgeWaitRows {...props} />
    </>
  );
}
