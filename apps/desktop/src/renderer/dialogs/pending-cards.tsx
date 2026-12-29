import { createContext, useContext } from 'react';

/** The island listens to this window event: "Ver" in a dialog's banner un-dismisses it so the waiting card is shown. */
export const SHOW_PENDING_EVENT = 'jarbas:show-pending';

export interface PendingCardsInfo {
  /** Requests waiting for the user (Jarbas requests and Claude permission cards that have not expired). */
  count: number;
  /** The island is lifted above the dialog right now. */
  raised: boolean;
  /** "Ver": lifts the island (with its waiting card) above the dialog, or puts it back. The dialog is never closed. */
  toggle(): void;
}

export const PendingCardsContext = createContext<PendingCardsInfo | undefined>(undefined);

/**
 * Inside every dialog: a card that arrives while a dialog is open must not stay hidden behind it. One line, no
 * interruption of what the user is doing; "Ver" brings the card forward.
 */
export function PendingBanner() {
  const info = useContext(PendingCardsContext);
  if (!info || info.count === 0) return null;
  const text = info.count === 1 ? '1 pedido esperando você' : `${info.count} pedidos esperando você`;
  return (
    <div className="jdlg-pending" role="status">
      <span>{text}</span>
      <button type="button" className="jdlg-btn primary" onClick={info.toggle} aria-pressed={info.raised}>
        {info.raised ? 'Voltar ao diálogo' : 'Ver'}
      </button>
    </div>
  );
}
