import { sanitize } from '@jarbas/client';
import { type AutonomyLevel, type MissionCount, RESTART_LOST_MESSAGE, SESSION_NAME_MAX } from '@jarbas/protocol';
import { memo, useEffect, useRef, useState } from 'react';
import { AutonomyChip } from '../autonomy/AutonomyChip';
import { MissionChip } from '../autonomy/MissionChip';
import type { Rpc } from '../rpc';
import type { OutputListener } from '../state/output';
import type { SessionView } from '../state/types';
import { type WinState, resizeFrom, snap } from './layout';
import type { Rect } from './viewport';
import { isLive, originLabel, statusBadge } from './status';
import { StopConfirm } from './StopConfirm';
import { ChangesButton } from './ChangesPanel';
import { WorktreeBadge } from './WorktreeBadge';
import { Terminal } from './Terminal';

export interface WindowActions {
  focus(id: string): void;
  move(id: string, x: number, y: number): void;
  resize(id: string, w: number, h: number): void;
  minimize(id: string): void;
  toggleMaximize(id: string): void;
  /** Rejects when the daemon did not stop it: the window says so. */
  stop(id: string): unknown;
  /** Where a dragged / resized window may end (never under the bottom bar); absent: anywhere. */
  fit?(r: Rect, how: 'move' | 'resize'): Rect;
  close(id: string): void;
}

export interface SessionWindowProps {
  session: SessionView;
  win: WinState;
  focused: boolean;
  /** Current canvas zoom (screen px per world px), read at drag time. */
  zoom(): number;
  actions: WindowActions;
  rpc: Rpc;
  /** The autonomy level of the session's project (spec 3M §5.1), shown on the bar; absent until known. */
  autonomy?: AutonomyLevel;
  /** "Aprovação por missão" counts of this session; absent when there are none. */
  mission?: MissionCount;
  /** The session's folder is a git repository (an isolated branch, or a registered git project): the "Mudanças" button is offered. */
  git?: boolean;
  /** The commit message the brain proposed for this session (`propor_commit`): the Mudanças panel fills its box with it. Never committed by itself. */
  proposal?: string;
  /** The panel took the proposal: the store forgets it. */
  onProposalTaken?(sessionId: string): void;
  subscribeOutput(sessionId: string, cb: OutputListener): () => void;
}

/**
 * A macOS-style window: traffic lights (red = stop with confirmation / close a finished session, yellow = minimize,
 * green = maximize/restore), sanitized title (React text only), state badge, drag by the bar, resize by the corner.
 * Drag and resize mutate the element's style directly and commit once at the end (no React render per frame).
 */
function SessionWindowImpl({ session, win, focused, zoom, actions, rpc, subscribeOutput, autonomy, mission, git, proposal, onProposalTaken }: SessionWindowProps) {
  const el = useRef<HTMLDivElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [inputError, setInputError] = useState<string | undefined>();
  const [stopFailed, setStopFailed] = useState(false);
  // Item 0 (decision A9): the user renames the session here (the pencil next to the title)
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState('');
  const [renameError, setRenameError] = useState<string | undefined>();
  const renameBusy = useRef(false);
  // the terminal closed when the daemon restarted: one click opens the same preset again in the same folder
  const [reopening, setReopening] = useState(false);
  const [reopened, setReopened] = useState(false);
  const [reopenNote, setReopenNote] = useState<string | undefined>();
  const live = isLive(session.status);
  const badge = statusBadge(session.status);
  const origin = originLabel(session);
  const id = session.id;

  useEffect(() => {
    if (!live) {
      setConfirming(false);
      setStopFailed(false);
    }
  }, [live]);

  useEffect(() => {
    if (!inputError) return;
    const t = setTimeout(() => setInputError(undefined), 6000);
    return () => clearTimeout(t);
  }, [inputError]);

  useEffect(() => {
    if (!renameError) return;
    const t = setTimeout(() => setRenameError(undefined), 6000);
    return () => clearTimeout(t);
  }, [renameError]);

  const reopenable = session.status === 'stopped' && session.kind === 'pty' && session.lastError === RESTART_LOST_MESSAGE && !reopened;
  const reopen = () => {
    if (reopening) return;
    setReopening(true);
    // only the id travels: the daemon decides the folder (the session's worktree when it still checks out) and says where it opened
    rpc
      .request({ type: 'reopen_session', sessionId: id })
      .then((res) => {
        const where = (res as { worktree?: unknown } | null)?.worktree;
        setReopenNote(typeof where === 'string' && Object.hasOwn(REOPEN_NOTE, where) ? REOPEN_NOTE[where] : undefined);
        setReopened(true);
      })
      .catch(() => setRenameError(REOPEN_FAILED))
      .finally(() => setReopening(false));
  };

  const startRename = () => {
    setDraft(session.title.slice(0, SESSION_NAME_MAX));
    setRenameError(undefined);
    setRenaming(true);
  };
  /** Enter: whitespace collapsed; empty or unchanged cancels; a failure shows a fixed text (the daemon's is never shown). */
  const commitRename = () => {
    const title = draft.replace(/\s+/g, ' ').trim().slice(0, SESSION_NAME_MAX);
    setRenaming(false);
    if (title.length === 0 || title === session.title || renameBusy.current) return;
    renameBusy.current = true;
    rpc
      .request({ type: 'rename_session', sessionId: id, title })
      .catch(() => setRenameError(RENAME_FAILED))
      .finally(() => {
        renameBusy.current = false;
      });
  };

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0 || win.maximized || !el.current) return;
    if ((e.target as Element).closest('button, input')) return;
    e.preventDefault();
    const node = el.current;
    const start = { px: e.clientX, py: e.clientY, x: win.x, y: win.y };
    let last = { x: win.x, y: win.y };
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    node.classList.add('is-dragging');
    const move = (ev: PointerEvent) => {
      const z = zoom();
      last = { x: start.x + (ev.clientX - start.px) / z, y: start.y + (ev.clientY - start.py) / z };
      node.style.left = `${last.x}px`;
      node.style.top = `${last.y}px`;
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      node.classList.remove('is-dragging');
      if (last.x === start.x && last.y === start.y) return;
      const dropped = { x: snap(last.x), y: snap(last.y), w: win.w, h: win.h };
      const { x, y } = actions.fit?.(dropped, 'move') ?? dropped;
      // the element shows exactly what is committed, even if React has nothing to change
      node.style.left = `${x}px`;
      node.style.top = `${y}px`;
      actions.move(id, x, y);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  const startResize = (e: React.PointerEvent) => {
    if (e.button !== 0 || win.maximized || !el.current) return;
    e.preventDefault();
    e.stopPropagation();
    const node = el.current;
    const start = { px: e.clientX, py: e.clientY };
    let size = { w: win.w, h: win.h };
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const z = zoom();
      size = resizeFrom(win, (ev.clientX - start.px) / z, (ev.clientY - start.py) / z);
      node.style.width = `${size.w}px`;
      node.style.height = `${size.h}px`;
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      if (size.w === win.w && size.h === win.h) return;
      const sized = { x: win.x, y: win.y, w: Math.round(size.w), h: Math.round(size.h) };
      const { w, h } = actions.fit?.(sized, 'resize') ?? sized;
      node.style.width = `${w}px`;
      node.style.height = `${h}px`;
      actions.resize(id, w, h);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  // Maximized: geometry is set by the canvas (pinned to the screen); always above the normal windows.
  const style: React.CSSProperties = win.maximized ? { zIndex: MAX_Z_OFFSET + win.z } : { left: win.x, top: win.y, width: win.w, height: win.h, zIndex: win.z };

  return (
    <div
      ref={el}
      data-window={id}
      className={`jw${focused ? ' is-focused' : ''}${win.maximized ? ' is-max' : ''}`}
      style={style}
      onPointerDownCapture={(e) => {
        // Middle button and space+drag pan the canvas; they must not focus or raise the window under the pointer.
        if (e.button === 0 && !(e.currentTarget as Element).closest('.space-pan')) actions.focus(id);
      }}
      onFocus={() => !focused && actions.focus(id)}
    >
      <div className="jw-bar" onPointerDown={startDrag} onDoubleClick={(e) => !(e.target as Element).closest('button, input') && actions.toggleMaximize(id)}>
        <div className="jw-lights">
          <button
            type="button"
            className="jw-light jw-red"
            title={live ? 'Parar a sessão' : 'Fechar a janela'}
            aria-label={live ? 'Parar a sessão' : 'Fechar a janela'}
            onClick={() => (live ? setConfirming(true) : actions.close(id))}
          />
          <button type="button" className="jw-light jw-yellow" title="Minimizar" aria-label="Minimizar" onClick={() => actions.minimize(id)} />
          <button
            type="button"
            className="jw-light jw-green"
            title={win.maximized ? 'Restaurar' : 'Maximizar'}
            aria-label={win.maximized ? 'Restaurar' : 'Maximizar'}
            onClick={() => actions.toggleMaximize(id)}
          />
        </div>
        <div className="jw-title">
          {renaming ? (
            <input
              className="jw-rename-input"
              aria-label="Nome da sessão"
              value={draft}
              maxLength={SESSION_NAME_MAX}
              autoFocus
              spellCheck={false}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                // typed keys belong to the field: never the canvas shortcuts
                e.stopPropagation();
                if (e.key === 'Enter') commitRename();
                else if (e.key === 'Escape') setRenaming(false);
              }}
              onBlur={() => setRenaming(false)}
            />
          ) : (
            <>
              <span className="jw-title-text">{session.title}</span>
              <button type="button" className="jw-rename" aria-label="Renomear a sessão" title="Renomear a sessão" onClick={startRename}>
                ✎
              </button>
            </>
          )}
          <span className="jw-preset">{session.preset}</span>
          {origin && <span className="jw-origin">{origin}</span>}
          <WorktreeBadge session={session} live={live} rpc={rpc} />
          {git === true && <ChangesButton session={session} rpc={rpc} {...(proposal !== undefined ? { proposal } : {})} {...(onProposalTaken ? { onProposalTaken: () => onProposalTaken(id) } : {})} />}
          <span className={`jw-badge tone-${badge.tone}`}>{badge.label}</span>
          {autonomy && <AutonomyChip level={autonomy} className="jw-autonomy" />}
          {mission && <MissionChip count={mission} />}
        </div>
      </div>
      <div className="jw-body">
        <Terminal sessionId={id} live={live} focused={focused && !confirming} rpc={rpc} subscribeOutput={subscribeOutput} onInputError={(m) => setInputError(sanitize(m, 300))} />
        {reopenable && (
          <div className="jw-error jw-reopen" role="status" aria-live="polite">
            {RESTART_LOST_MESSAGE}{' '}
            <button type="button" className="jw-reopen-btn" disabled={reopening} onClick={reopen}>
              Reabrir
            </button>
          </div>
        )}
        {reopenNote && (
          <div className="jw-error jw-reopen-note" role="status" aria-live="polite">
            {reopenNote}
          </div>
        )}
        {renameError && (
          <div className="jw-error" role="status" aria-live="polite">
            {renameError}
          </div>
        )}
        {stopFailed && (
          <div className="jw-error" role="alert">
            Não consegui parar a sessão. Tente de novo pelo botão vermelho.
          </div>
        )}
        {inputError && (
          <div className="jw-error" role="status">
            Falha ao enviar o texto: {inputError}
          </div>
        )}
        {confirming && <StopConfirm title={session.title} onStop={() => {
              setConfirming(false);
              setStopFailed(false);
              void Promise.resolve(actions.stop(id)).catch(() => setStopFailed(true));
            }} onCancel={() => setConfirming(false)} />}
      </div>
      {!win.maximized && <div className="jw-resize" role="button" aria-label="Redimensionar janela" onPointerDown={startResize} title="Redimensionar" />}
    </div>
  );
}

/** The fixed text of a failed rename (the daemon's own text is never shown). */
const RENAME_FAILED = 'não consegui renomear';
/** The fixed text of a failed reopen (the daemon's own text is never shown). */
const REOPEN_FAILED = 'não consegui reabrir o terminal';
/** Where the daemon reopened the terminal, in words (nothing for a session that never had an isolated branch). */
const REOPEN_NOTE: Record<string, string | undefined> = {
  reused: 'Reaberto no ramo isolado desta sessão.',
  gone: 'O ramo isolado desta sessão não existe mais: abri o terminal na pasta do projeto.',
  invalid: 'O ramo isolado desta sessão não é mais válido: abri o terminal na pasta do projeto.',
};

/** Maximized windows stack above every normal window (normal z stays ≤ 1e6). */
const MAX_Z_OFFSET = 2_000_000;

export const SessionWindow = memo(SessionWindowImpl);
