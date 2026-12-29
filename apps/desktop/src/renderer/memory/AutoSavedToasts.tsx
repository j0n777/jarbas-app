import { type MouseEvent, useState } from 'react';
import { useNow } from '../island/useNow';
import { isRealClick } from '../real-click';
import { errMsg } from '../rpc';
import { AUTO_UNDO_VISIBLE_MS, type AutoSavedView } from '../state/types';
import './memory.css';

export interface AutoSavedToastsProps {
  items: readonly AutoSavedView[];
  /** The user's click on "Desfazer": the whole automatic proposal goes back (the daemon refuses if it was changed since). */
  onUndo(proposalId: number, skill?: string): Promise<unknown>;
  /** The toast is over (undone, or its 30 seconds passed and the user closed it). */
  onDone(proposalId: number): void;
  clock?: () => number;
  /** Only browser-generated (trusted) clicks undo; tests turn it off. */
  trustedOnly?: boolean;
}

/** The items still inside their visible window. */
export const visibleAutoSaved = (items: readonly AutoSavedView[], now: number): AutoSavedView[] => items.filter((a) => now - a.at < AUTO_UNDO_VISIBLE_MS);

/**
 * "Guardei: … — Desfazer" for 30 s after the Jarbas saved a memory on its own. The text of the memory is the brain's own:
 * shown as React text, nothing else. The undo needs a real mouse click.
 */
export function AutoSavedToasts({ items, onUndo, onDone, clock = Date.now, trustedOnly = true }: AutoSavedToastsProps) {
  const now = useNow((n) => visibleAutoSaved(items, n).length > 0, clock);
  const [busy, setBusy] = useState<ReadonlySet<number>>(() => new Set());
  const [errors, setErrors] = useState<Readonly<Record<number, string>>>({});
  const shown = visibleAutoSaved(items, now);
  if (shown.length === 0) return null;
  const undo = (id: number, skill?: string) => (e: MouseEvent<HTMLButtonElement>) => {
    if (busy.has(id) || !isRealClick(e, trustedOnly)) return;
    setBusy((b) => new Set(b).add(id));
    setErrors(({ [id]: _drop, ...rest }) => rest);
    (skill !== undefined ? onUndo(id, skill) : onUndo(id)).then(
      () => onDone(id),
      (err: unknown) => {
        setBusy((b) => {
          const n = new Set(b);
          n.delete(id);
          return n;
        });
        setErrors((x) => ({ ...x, [id]: errMsg(err) }));
      },
    );
  };
  return (
    <section className="jm-toasts" aria-label="Memórias e skills guardadas sozinhas">
      {shown.map((a) => (
        <div key={a.proposalId} className="jm-toast" role="status" data-proposal={a.proposalId}>
          <span>{a.skill !== undefined ? a.texts.join(' · ') : `Guardei: ${a.texts.join(' · ')}`}</span>
          <button type="button" className="ji-btn" disabled={busy.has(a.proposalId)} onClick={undo(a.proposalId, a.skill)}>
            Desfazer
          </button>
          {errors[a.proposalId] && <span className="ji-error">Não deu para desfazer: {errors[a.proposalId]}</span>}
        </div>
      ))}
    </section>
  );
}
