import { BoardPanel, type BoardPanelProps } from '../board/BoardPanel';
import { Modal } from './Modal';

/** Menu → Trabalho → Sessões: the sidebar's list in a window (system mode and small windows). */
export function SessionsDialog({ onClose, ...panel }: Omit<BoardPanelProps, 'header'> & { onClose(): void }) {
  return (
    <Modal title="Sessões" onClose={onClose} className="jbd-dialog">
      <BoardPanel
        {...panel}
        onOpenSession={(id) => {
          onClose();
          setTimeout(() => panel.onOpenSession(id)); // after the closing dialog gave the focus back
        }}
      />
    </Modal>
  );
}
