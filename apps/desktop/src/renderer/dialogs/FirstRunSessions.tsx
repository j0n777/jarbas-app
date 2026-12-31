import { sanitize } from '@jarbas/client';
import type { ExternalIndexStatus, SessionBoard } from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useRef, useState } from 'react';
import type { BoardActions } from '../board/actions';
import { Organizer } from '../board/Organizer';
import type { ExternalActions } from '../external/actions';
import { INDEX_DECLINED, INDEX_ERROR_LABEL, INDEX_FOLDERS_SHOWN, INDEX_INTRO, INDEX_KNOWN, INDEX_TURNED_OFF, indexReady, indexSummary } from '../external/model';
import { isUserActivation } from '../real-click';

const FOLLOW_EVERY_MS = 2000;

type Phase = 'ask' | 'choosing' | 'working' | 'ready' | 'known' | 'declined' | 'off';

export interface FirstRunSessionsProps {
  external: ExternalActions;
  /** Offers to organize the sessions once they are known; absent: not offered. */
  board?: BoardActions;
  /** Only browser-generated (trusted) activations give the consent; tests turn it off. */
  trustedOnly?: boolean;
}

/**
 * Step "Sessões" (Item 0 §2): "Quer que eu passe a conhecer todas as suas sessões?" — the index persists only with this
 * consent. "Sim, conhecer todas (recomendado)" sets the scope to all; "Escolher pastas…" to the folders ticked; "Agora
 * não" changes nothing. Then the step follows the first scan. Folder names come from the daemon: they are shown
 * sanitized, and one whose clean form differs from the raw one cannot be picked (it is never sent).
 */
export function FirstRunSessions({ external, board: boardApi, trustedOnly = true }: FirstRunSessionsProps) {
  const [board, setBoard] = useState<SessionBoard | undefined>();
  const [status, setStatus] = useState<ExternalIndexStatus | undefined>();
  const [phase, setPhase] = useState<Phase>('ask');
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | undefined>();
  const busy = useRef(false);
  const alive = useRef(true);
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  const stopFollowing = useCallback(() => {
    clearInterval(timer.current);
    timer.current = undefined;
  }, []);

  useEffect(() => {
    alive.current = true;
    external.indexStatus().then(
      (s) => {
        if (!alive.current) return;
        setStatus(s);
        setPhase(s.mode === 'off' ? 'ask' : 'known');
      },
      () => {
        if (alive.current) setError(INDEX_ERROR_LABEL);
      },
    );
    return () => {
      alive.current = false;
      stopFollowing();
    };
  }, [external, stopFollowing]);

  // while the first scan runs the step asks again every 2 s and ends with "Pronto"
  const follow = useCallback(
    (first: ExternalIndexStatus) => {
      setStatus(first);
      if (!first.scanning) {
        setPhase('ready');
        return;
      }
      setPhase('working');
      stopFollowing();
      timer.current = setInterval(() => {
        external.indexStatus().then(
          (s) => {
            if (!alive.current) return;
            setStatus(s);
            if (!s.scanning) {
              stopFollowing();
              setPhase('ready');
            }
          },
          () => {
            if (alive.current) setError(INDEX_ERROR_LABEL);
          },
        );
      }, FOLLOW_EVERY_MS);
    },
    [external, stopFollowing],
  );

  const choose = async (run: () => Promise<ExternalIndexStatus>, e: MouseEvent<HTMLButtonElement>) => {
    if (!isUserActivation(e, trustedOnly) || busy.current) return;
    busy.current = true;
    setError(undefined);
    try {
      const s = await run();
      if (alive.current) follow(s);
    } catch {
      if (alive.current) setError(INDEX_ERROR_LABEL);
    } finally {
      busy.current = false;
    }
  };

  /** "Desligar o índice": the scope goes back to off, which forgets what was kept (the answer is the new status). */
  const turnOff = async (e: MouseEvent<HTMLButtonElement>) => {
    if (!isUserActivation(e, trustedOnly) || busy.current) return;
    busy.current = true;
    setError(undefined);
    try {
      const s = await external.setIndex('off');
      if (!alive.current) return;
      setStatus(s);
      setPhase('off');
    } catch {
      if (alive.current) setError(INDEX_ERROR_LABEL);
    } finally {
      busy.current = false;
    }
  };

  // once the sessions are known (now or before), the same offer as the "Sessões" list
  const organizable = phase === 'ready' || phase === 'known';
  useEffect(() => {
    if (!boardApi || !organizable) return;
    boardApi.get().then(
      (b) => alive.current && setBoard(b),
      () => {},
    );
  }, [boardApi, organizable]);

  const folders = (status?.folders ?? []).slice(0, INDEX_FOLDERS_SHOWN);
  const pickable = (cwd: string) => sanitize(cwd, 120) === cwd;
  const startChoosing = () => {
    setTicked(new Set(folders.filter((f) => pickable(f.cwd)).map((f) => f.cwd)));
    setPhase('choosing');
  };
  const toggle = (cwd: string) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(cwd)) next.delete(cwd);
      else next.add(cwd);
      return next;
    });

  return (
    <div className="jfr-body" data-step="sessions">
      {status === undefined ? (
        <p className="jfr-note">{error ?? 'Procurando as suas sessões…'}</p>
      ) : (
        <>
          {phase !== 'working' && phase !== 'ready' && <p className="jfr-sessions-summary">{indexSummary(status)}</p>}
          {phase === 'ask' && (
            <>
              <p>{INDEX_INTRO}</p>
              <div className="jdlg-buttons jfr-choices">
                <button type="button" className="jdlg-btn primary" onClick={(e) => void choose(() => external.setIndex('all'), e)}>
                  Sim, conhecer todas (recomendado)
                </button>
                <button type="button" className="jdlg-btn" onClick={startChoosing}>
                  Escolher pastas…
                </button>
                {status.mode === 'off' ? (
                  <button type="button" className="jdlg-btn ghost" onClick={() => setPhase('declined')}>
                    Agora não
                  </button>
                ) : (
                  <button type="button" className="jdlg-btn ghost" onClick={(e) => void turnOff(e)}>
                    Desligar o índice
                  </button>
                )}
              </div>
            </>
          )}
          {phase === 'choosing' && (
            <>
              <p className="jfr-note">Marque as pastas que o Jarbas deve conhecer. Ele guarda só o título, a pasta e as datas.</p>
              <ul className="jfr-folders">
                {folders.map((f) => (
                  <li key={f.cwd}>
                    <label className="jdlg-check jfr-folder-name">
                      <input type="checkbox" checked={ticked.has(f.cwd)} disabled={!pickable(f.cwd)} onChange={() => toggle(f.cwd)} />
                      <span className="jfr-folder-name">{sanitize(f.cwd, 120)}</span>
                    </label>
                    <span className="jfr-folder-count">{f.count}</span>
                  </li>
                ))}
              </ul>
              <div className="jdlg-buttons">
                <button type="button" className="jdlg-btn ghost" onClick={() => setPhase('ask')}>
                  Voltar
                </button>
                <button type="button" className="jdlg-btn primary" disabled={ticked.size === 0} onClick={(e) => void choose(() => external.setIndex('folders', [...ticked]), e)}>
                  Conhecer só as marcadas
                </button>
              </div>
            </>
          )}
          {phase === 'working' && (
            <div className="jfr-scan" role="status">
              <span>{`Conhecendo… ${status.total} ${status.total === 1 ? 'sessão' : 'sessões'}`}</span>
              <progress />
            </div>
          )}
          {phase === 'ready' && (
            <p className="jfr-sessions-summary" role="status">
              {indexReady(status)}
            </p>
          )}
          {phase === 'known' && (
            <>
              <p>{INDEX_KNOWN}</p>
              <div className="jdlg-buttons">
                <button type="button" className="jdlg-btn ghost" onClick={() => setPhase('ask')}>
                  Mudar escolha
                </button>
              </div>
            </>
          )}
          {phase === 'off' && (
            <>
              <p>{INDEX_TURNED_OFF}</p>
              <div className="jdlg-buttons">
                <button type="button" className="jdlg-btn ghost" onClick={() => setPhase('ask')}>
                  Mudar escolha
                </button>
              </div>
            </>
          )}
          {phase === 'declined' && (
            <>
              <p>{INDEX_DECLINED}</p>
              <div className="jdlg-buttons">
                <button type="button" className="jdlg-btn ghost" onClick={() => setPhase('ask')}>
                  Mudar escolha
                </button>
              </div>
            </>
          )}
          {boardApi && board && organizable && board.indexOn && (
            <div className="jbd">
              <Organizer board={board} actions={boardApi} external={external} onBoard={setBoard} open={false} onClose={() => {}} trustedOnly={trustedOnly} />
            </div>
          )}
        </>
      )}
      {error !== undefined && status !== undefined && (
        <div role="alert" className="jdlg-error">
          {error}
        </div>
      )}
    </div>
  );
}
