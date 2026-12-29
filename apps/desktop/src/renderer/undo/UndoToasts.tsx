import { undoDeletes, useUndoDeletes } from './undo-delete';

/** The "Apagado — Desfazer" lines of one kind of record (and the failures of deletes that were not undone). */
export function UndoToasts({ kind }: { kind: string }) {
  const { pending, failed } = useUndoDeletes(kind);
  if (pending.length === 0 && failed.length === 0) return null;
  return (
    <div className="jdlg-undo-list" role="status" aria-live="polite">
      {pending.map((p) => (
        <div key={p.key} className="jdlg-undo">
          <span>{p.label}</span>
          <button type="button" className="jdlg-btn" onClick={() => undoDeletes.undo(p.key)}>
            Desfazer
          </button>
        </div>
      ))}
      {failed.map((f) => (
        <div key={f.key} className="jdlg-undo is-failed" role="alert">
          <span>{f.message}</span>
          <button type="button" className="jdlg-btn ghost" onClick={() => undoDeletes.dismissFailure(f.key)}>
            Fechar
          </button>
        </div>
      ))}
    </div>
  );
}
