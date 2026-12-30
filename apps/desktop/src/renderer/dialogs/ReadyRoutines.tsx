import { READY_ROUTINES, READY_ROUTINE_ABOUT, ROUTINES_MAX, type Routine, type RoutineInput } from '@jarbas/protocol';
import { foldPhrase, phraseKey } from '@jarbas/voice';

const keyOf = (r: { trigger: RoutineInput['trigger'] }): string | undefined => (r.trigger.kind === 'phrase' ? phraseKey(foldPhrase(r.trigger.text)) : undefined);
/** The user's own routine that already answers to this ready one's phrase (with or without the assistant's name). */
export const phraseHolder = (routines: readonly Routine[], ready: RoutineInput): Routine | undefined => routines.find((r) => r.id !== ready.id && keyOf(r) === keyOf(ready));

/**
 * "Prontas": Bom dia, Boa tarde and Boa noite, offered with one click (added switched off and opened in the editor). One the user already
 * has, even edited, is never replaced; deleted, it can be added again.
 */
export function ReadyRoutines({ routines, busy, onAdd, onEdit }: { routines: readonly Routine[]; busy: boolean; onAdd(ready: RoutineInput, holder: Routine | undefined): void; onEdit(r: Routine): void }) {
  return (
    <section className="jr-ready" aria-label="Rotinas prontas">
      <h3 className="jdlg-subtitle">Prontas</h3>
      {READY_ROUTINES.map((ready) => {
        const mine = routines.find((r) => r.id === ready.id);
        const holder = mine ? undefined : phraseHolder(routines, ready);
        return (
          <div key={ready.id} className="jdlg-card" data-ready={ready.id}>
            <div className="jab-head">
              <b className="jab-name">{ready.name}</b>
              {mine ? (
                <button type="button" className="jdlg-btn ghost jab-end" aria-label={`Editar a pronta: ${ready.name}`} disabled={busy} onClick={() => onEdit(mine)}>
                  Editar
                </button>
              ) : (
                <button type="button" className="jdlg-btn jab-end" aria-label={`Adicionar: ${ready.name}`} disabled={busy || routines.length >= ROUTINES_MAX} onClick={() => onAdd(ready, holder)}>
                  Adicionar
                </button>
              )}
            </div>
            <span className="jab-line">{READY_ROUTINE_ABOUT[ready.id]}</span>
            <span className="jdlg-hint">{`Diga “${ready.trigger.kind === 'phrase' ? ready.trigger.text : ''}” (com ou sem “Jarbas”).${mine ? ' Já está na sua lista.' : ''}`}</span>
            {holder && <span className="jdlg-hint">{`A sua rotina “${holder.name}” já usa essa frase: mude a frase de uma das duas, ou apague a sua.`}</span>}
          </div>
        );
      })}
    </section>
  );
}
