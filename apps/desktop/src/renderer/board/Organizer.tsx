import { sanitize } from '@jarbas/client';
import type { BoardItem, BoardProposal, BoardRef, SessionBoard } from '@jarbas/protocol';
import { type MouseEvent, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from '../dialogs/Modal';
import { DialogKindContext, DialogTabsContext } from '../dialogs/tabs';
import type { ExternalActions } from '../external/actions';
import { INDEX_ERROR_LABEL } from '../external/model';
import { isUserActivation } from '../real-click';
import { errMsg } from '../rpc';
import type { BoardActions } from './actions';
import { itemKey } from './model';
import './board.css';

/** The offer shows by itself only when there is something to organize. */
export const OFFER_MIN = 5;
export const AI_DISCLOSURE = 'Os títulos e o nome das pastas vão para o seu Claude. O conteúdo das conversas não.';
export const NOTE_MS = 10_000;
/** Longest the first offer waits for the count of the other tools' sessions. */
export const COUNT_PATIENCE_MS = 3000;
export const ALREADY_ORGANIZED = 'Já está tudo organizado.';
export const offerQuestion = (n: number) => `Encontrei ${n} sessões. Quer que eu organize tudo em grupos, com emoji e nome curto?`;

export interface OrganizerProps {
  board: SessionBoard;
  actions: BoardActions;
  external: ExternalActions;
  onBoard(board: SessionBoard): void;
  /** Opened by the "Organizar" button; without it only the first-use offer shows. */
  open: boolean;
  onClose(): void;
  /** The "Pronto… Desfazer" note came or went. */
  onNote?(showing: boolean): void;
  /** Only browser-generated (trusted) activations consent, propose and apply; tests turn it off. */
  trustedOnly?: boolean;
}

/**
 * "Quer que eu organize tudo?": the first-use offer (and the "Organizar" button): the index consent when it is off,
 * the choice between the model and the folders, a preview that changes nothing until "Aplicar", and "Desfazer".
 */
export function Organizer({ board, actions, external, onBoard, open, onClose, onNote, trustedOnly = true }: OrganizerProps) {
  /** How many sessions the other tools hold; undefined while counting (a long history takes a while) or when it failed. */
  const [known, setKnown] = useState<number>();
  const [waited, setWaited] = useState(false);
  const [skipIndex, setSkipIndex] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [working, setWorking] = useState<'ai' | 'folder' | 'apply' | 'index' | 'undo'>();
  const [proposal, setProposal] = useState<BoardProposal>();
  const [done, setDone] = useState<'applied' | 'undone' | 'nothing'>();
  const [error, setError] = useState<string>();
  const busy = useRef(false);
  /** Bumped by "Cancelar": an answer to an earlier request is ignored. */
  const asked = useRef(0);

  useEffect(() => {
    if (board.indexOn) return;
    let alive = true;
    // with the index off this is a preview: how many sessions the other tools hold
    external.indexStatus().then(
      (s) => alive && setKnown(s.total),
      () => {},
    );
    const timer = setTimeout(() => setWaited(true), COUNT_PATIENCE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [board.indexOn, external]);

  const noted = done === 'applied' && board.canUndo;
  useEffect(() => onNote?.(noted), [noted, onNote]);
  // the note leaves by itself; "Desfazer" stays in the Organizar menu
  useEffect(() => {
    if (done === undefined) return;
    const timer = setTimeout(() => {
      setDone(undefined);
      setDismissed(true);
      onClose();
    }, NOTE_MS);
    return () => clearTimeout(timer);
  }, [done]); // eslint-disable-line react-hooks/exhaustive-deps

  const total = board.total + (board.indexOn ? 0 : (known ?? 0));
  // the consent does not depend on the count: a history too long to count quickly is the one most worth organizing
  const uncounted = !board.indexOn && !skipIndex && known === undefined && waited;
  const offering = board.offer === 'new' && (total >= OFFER_MIN || uncounted) && !dismissed && !board.scanning;
  if (!open && !offering && working === undefined && proposal === undefined && done === undefined) return null;

  const run = async (kind: NonNullable<typeof working>, fn: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setWorking(kind);
    setError(undefined);
    const ticket = asked.current;
    try {
      await fn();
    } catch (e) {
      if (ticket === asked.current) setError(kind === 'index' ? INDEX_ERROR_LABEL : sanitize(errMsg(e), 300));
    } finally {
      if (ticket === asked.current) {
        busy.current = false;
        setWorking(undefined);
      }
    }
  };
  const cancel = () => {
    asked.current++;
    busy.current = false;
    setWorking(undefined);
  };
  const gated = (e: MouseEvent, kind: NonNullable<typeof working>, fn: () => Promise<void>) => {
    if (isUserActivation(e, trustedOnly)) void run(kind, fn);
  };
  const close = () => {
    setError(undefined);
    setDismissed(true);
    onClose();
  };
  const later = () => {
    if (board.offer === 'new') void actions.offerLater().then(onBoard, () => {});
    close();
  };
  const propose = (e: MouseEvent, mode: 'ai' | 'folder') =>
    gated(e, mode, async () => {
      setDone(undefined);
      const ticket = asked.current;
      const answer = await actions.propose(mode);
      if (ticket !== asked.current) return;
      // only what would change comes back: nothing means there is nothing to preview
      if (answer.items.length === 0) setDone('nothing');
      else setProposal(answer);
    });

  const consent = !board.indexOn && !skipIndex;
  // the dialog of the preview lives outside this box, so it survives the box changing
  if (done !== undefined && proposal === undefined)
    return (
      <div className="jbd-done" role="group" aria-label="Organizar sessões">
        <span role="status">{noted ? 'Pronto, tudo organizado.' : done === 'nothing' ? ALREADY_ORGANIZED : 'Desfeito: voltou como estava.'}</span>
        {noted && (
          <button type="button" disabled={working !== undefined} onClick={(e) => gated(e, 'undo', async () => (onBoard(await actions.undo()), setDone('undone')))}>
            Desfazer
          </button>
        )}
      </div>
    );
  return (
    <div className="jbd-offer" role="group" aria-label="Organizar sessões" data-ui="board-offer">
      {working === 'ai' || working === 'folder' ? (
        <>
          <p role="status">{working === 'ai' ? 'Pensando nos nomes, pode levar alguns minutos…' : 'Organizando por pasta…'}</p>
          <progress className="jbd-progress" aria-label="Organizando" />
          <div className="jbd-buttons">
            <button type="button" onClick={cancel}>
              Cancelar
            </button>
          </div>
        </>
      ) : consent ? (
        <>
          <p>
            Para juntar também as conversas do Claude Code, do Codex e do OpenCode, preciso conhecê-las: guardo só o título, a pasta e as datas.
          </p>
          <div className="jbd-buttons">
            <button
              type="button"
              className="primary"
              disabled={working !== undefined}
              onClick={(e) =>
                gated(e, 'index', async () => {
                  await external.setIndex('all');
                  onBoard(await actions.get());
                })
              }
            >
              Conhecer todas (recomendado)
            </button>
            <button type="button" onClick={() => setSkipIndex(true)}>
              Seguir sem elas
            </button>
            <button type="button" onClick={later}>
              Agora não
            </button>
          </div>
        </>
      ) : (
        <>
          <p>{offerQuestion(board.total)}</p>
          <div className="jbd-buttons">
            <button type="button" className="primary" disabled={working !== undefined} aria-describedby="jbd-ai-note" onClick={(e) => propose(e, 'ai')}>
              Organizar com IA
            </button>
            <p id="jbd-ai-note" className="jbd-note">
              {AI_DISCLOSURE}
            </p>
            <button type="button" disabled={working !== undefined} onClick={(e) => propose(e, 'folder')}>
              Só por pasta
            </button>
            <button type="button" onClick={later}>
              Agora não
            </button>
          </div>
        </>
      )}
      {error !== undefined && proposal === undefined && (
        <p role="alert" className="jbd-error">
          {error}
        </p>
      )}
      {proposal !== undefined && (
        <Preview
          proposal={proposal}
          items={board.items}
          busy={working === 'apply'}
          error={error}
          onCancel={() => (setProposal(undefined), setError(undefined))}
          onApply={(e, skip) =>
            gated(e, 'apply', async () => {
              onBoard(await actions.apply(proposal.id, skip));
              setProposal(undefined);
              setDone('applied');
            })
          }
        />
      )}
    </div>
  );
}

interface PreviewProps {
  proposal: BoardProposal;
  /** The board's sessions, for the emoji each one has today. */
  items: readonly BoardItem[];
  busy: boolean;
  error: string | undefined;
  onCancel(): void;
  onApply(e: MouseEvent, skip: BoardRef[]): void;
}

function Preview({ proposal, items, busy, error, onCancel, onApply }: PreviewProps) {
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const emojiOf = useMemo(() => new Map(items.map((i) => [itemKey(i.ref), i.emoji])), [items]);
  const groups = proposal.groups.map((g) => ({ ...g, items: proposal.items.filter((i) => i.group === g.key) })).filter((g) => g.items.length > 0);
  const toggle = (keys: readonly string[], on: boolean) =>
    setOff((prev) => {
      const next = new Set(prev);
      for (const key of keys) on ? next.delete(key) : next.add(key);
      return next;
    });
  // its own window over everything, without the host dialog's icon and tabs
  return createPortal(
    <DialogKindContext.Provider value={undefined}>
      <DialogTabsContext.Provider value={undefined}>
        <Modal title="Organizar sessões" onClose={onCancel} busy={busy} className="jbd-preview-dialog">
          <p className="jdlg-hint">
            {proposal.mode === 'ai' ? 'Sugestão do seu Claude. ' : 'Organizado por pasta, sem sair do computador. '}
            Desmarque o que não quiser mudar. Nada muda antes de “Aplicar”.
          </p>
          {groups.map((g) => {
            const keys = g.items.map((i) => itemKey(i.ref));
            const ticked = keys.filter((k) => !off.has(k)).length;
            const title = sanitize(g.name, 40);
            return (
              <section key={g.key} className="jbd-preview" aria-label={title}>
                <label className="jbd-preview-group">
                  <input
                    type="checkbox"
                    aria-label={`Marcar o grupo ${title}`}
                    checked={ticked === keys.length}
                    ref={(el) => {
                      if (el) el.indeterminate = ticked > 0 && ticked < keys.length;
                    }}
                    disabled={busy}
                    onChange={() => toggle(keys, ticked < keys.length)}
                  />
                  <h3>{`${g.emoji} ${title} (${g.items.length})`}</h3>
                </label>
                {g.items.map((i) => {
                  const key = itemKey(i.ref);
                  const from = sanitize(i.from, 200);
                  const to = sanitize(i.name, 60);
                  return (
                    <label key={key} className="jbd-preview-row">
                      <input type="checkbox" checked={!off.has(key)} disabled={busy} onChange={() => toggle([key], off.has(key))} />
                      <span className="jbd-before">{from}</span>
                      {from === to ? (
                        <span className="jbd-after">{`${emojiOf.get(key) ?? '#'} → ${i.emoji}`}</span>
                      ) : (
                        <>
                          <span aria-hidden="true">→</span>
                          <span className="jbd-after">{`${i.emoji} ${to}`}</span>
                        </>
                      )}
                    </label>
                  );
                })}
              </section>
            );
          })}
          {error !== undefined && (
            <div role="alert" className="jdlg-error">
              {error}
            </div>
          )}
          <div className="jdlg-buttons">
            <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onCancel}>
              Cancelar
            </button>
            <button
              type="button"
              className="jdlg-btn primary"
              disabled={busy || off.size >= proposal.items.length}
              onClick={(e) => onApply(e, proposal.items.filter((i) => off.has(itemKey(i.ref))).map((i) => i.ref))}
            >
              Aplicar
            </button>
          </div>
        </Modal>
      </DialogTabsContext.Provider>
    </DialogKindContext.Provider>,
    document.body,
  );
}
