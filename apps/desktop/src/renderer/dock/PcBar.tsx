import { isRealClick } from '../real-click';

export interface PcBarState {
  busy: boolean;
  confirm?: { id: string; text: string } | undefined;
}

/**
 * The "Computador" bar: shows that Jarbas is using the computer and holds a desktop action until the USER confirms
 * it. Clicar acts only on a real, trusted single mouse click (never Enter/Space); Cancelar and Parar on any activation.
 * UX only: main validates every decision again.
 */
export function PcBar({ pc, onDecision, onStop }: { pc: PcBarState; onDecision(id: string, click: boolean): void; onStop(): void }) {
  if (pc.confirm) {
    const { id, text } = pc.confirm;
    return (
      <div className="jk-pc jk-pc-confirm" data-ui="pc-confirm" role="alertdialog" aria-label="Confirmar ação do Jarbas no computador">
        <span className="jk-pc-text">O Jarbas quer {text}.</span>
        <button type="button" className="jk-action jk-pc-danger" onClick={(e) => isRealClick(e, true) && onDecision(id, true)}>
          Clicar
        </button>
        <button type="button" className="jk-action" onClick={() => onDecision(id, false)}>
          Cancelar
        </button>
      </div>
    );
  }
  if (!pc.busy) return null;
  return (
    <div className="jk-pc" data-ui="pc-busy" role="status">
      <span className="jk-pc-text">Jarbas está usando o computador</span>
      <button type="button" className="jk-action" onClick={onStop}>
        Parar
      </button>
    </div>
  );
}
