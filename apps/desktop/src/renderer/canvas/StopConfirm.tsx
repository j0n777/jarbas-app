import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

/**
 * The "parar a sessão?" question of a canvas window. It is rendered through a portal to the app root as a centred fixed
 * dialog: inside the window it was hidden under the island (a window near the top of the canvas) and scaled by the
 * canvas zoom. Only a real mouse click stops (a keyboard "click" has `detail` 0); the focus starts on Cancelar, Esc
 * cancels, and no key typed here reaches the canvas shortcuts (the Terminal is also unfocused while this is open).
 */
export function StopConfirm({ title, onStop, onCancel }: { title: string; onStop(): void; onCancel(): void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  const host = document.getElementById('root') ?? document.body;
  return createPortal(
    <div
      className="jw-confirm jw-confirm-fixed"
      data-ui="stop-confirm"
      role="alertdialog"
      aria-label="Confirmar parada"
      onKeyDown={(e) => {
        // keys typed in the dialog belong to it: never the canvas shortcuts
        e.stopPropagation();
        if (e.key === 'Escape') onCancel();
      }}
    >
      <div className="jw-confirm-text">
        Parar a sessão <b>{title}</b>?
      </div>
      <div className="jw-confirm-actions">
        {/* Only a real click stops the session: a keyboard "click" (detail 0) is ignored. */}
        <button type="button" className="jw-btn jw-btn-danger" onClick={(e) => e.detail > 0 && onStop()}>
          Parar
        </button>
        <button type="button" ref={cancel} className="jw-btn" onClick={onCancel}>
          Cancelar
        </button>
      </div>
    </div>,
    host,
  );
}
