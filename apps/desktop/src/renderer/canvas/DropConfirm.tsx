import { useEffect, useRef, useState } from 'react';
import { isRealClick } from '../real-click';
import { errMsg } from '../rpc';

/** A drop that would link/unlink a window, with everything captured at drop time (ids, where it came from). */
export interface DropAsk {
  kind: 'link' | 'unlink';
  taskId: number;
  sessionId: string;
  /** Where the window was before the drag (restored on cancel). */
  from: { x: number; y: number };
  /** Where to show the question (world coordinates). */
  at: { x: number; y: number };
}

export interface DropConfirmProps {
  ask: DropAsk;
  /** The task's title now (undefined: it was deleted or archived meanwhile). */
  taskTitle: string | undefined;
  onConfirm(): Promise<unknown>;
  onCancel(): void;
}

/**
 * The simple menu of spec §3.3 ("ligar à tarefa X?" / "desligar?"). Only a real single mouse click confirms: a
 * keyboard "click" (Enter/Space, `detail` 0) and the second click of a double-click (`detail` 2) do nothing.
 */
export function DropConfirm({ ask, taskTitle, onConfirm, onCancel }: DropConfirmProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const cancel = useRef<HTMLButtonElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    cancel.current?.focus({ preventScroll: true });
    return () => {
      alive.current = false;
    };
  }, []);
  const gone = taskTitle === undefined;
  const question = gone ? 'Essa tarefa não existe mais.' : ask.kind === 'link' ? `Ligar à tarefa “${taskTitle}”?` : `Desligar da tarefa “${taskTitle}”?`;
  return (
    <div
      className="jt-drop"
      data-ui="drop-confirm"
      role="alertdialog"
      aria-label={ask.kind === 'link' ? 'Confirmar ligação à tarefa' : 'Confirmar desligamento da tarefa'}
      style={{ left: ask.at.x, top: ask.at.y }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) onCancel();
      }}
    >
      <span className="jt-drop-text">{question}</span>
      {!gone && (
        <button
          type="button"
          className="jt-btn jt-primary"
          disabled={busy}
          onClick={(e) => {
            if (!isRealClick(e, false) || busy) return;
            setBusy(true);
            setError(undefined);
            onConfirm().catch((err: unknown) => {
              if (!alive.current) return;
              setBusy(false);
              setError(errMsg(err));
            });
          }}
        >
          {ask.kind === 'link' ? 'Ligar' : 'Desligar'}
        </button>
      )}
      <button ref={cancel} type="button" className="jt-btn" disabled={busy} onClick={onCancel}>
        Cancelar
      </button>
      {error && (
        <span className="jt-error" role="alert">
          Falhou: {error}
        </span>
      )}
    </div>
  );
}
