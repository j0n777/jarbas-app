import { sanitize } from '@jarbas/client';
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { errMsg, type Rpc } from '../rpc';
import type { SessionView } from '../state/types';
import { worktreeLabel } from './status';

/** The daemon's refusal (what is pending in the isolated branch) is shown cut here: it is text built from git output. */
const MESSAGE_MAX = 400;

/**
 * "ramo isolado: <ramo>" on a session that runs in its own git worktree, plus — only once the session is stopped — the
 * "Remover ramo isolado" action. Removal is never automatic: it asks first, and the daemon refuses while the worktree has
 * uncommitted changes or commits not merged into the project's branch (the answer says what is pending). Text only.
 */
export function WorktreeBadge({ session, live, rpc }: { session: SessionView; live: boolean; rpc: Rpc }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>();
  // the daemon refused only because of git-ignored files: a second, explicit click may delete them too
  const [offerForce, setOfferForce] = useState(false);
  const badge = useRef<HTMLSpanElement>(null);
  const label = worktreeLabel(session);
  if (!label) return null;
  const remove = (ignored = false) => {
    if (busy) return;
    setBusy(true);
    setMessage(undefined);
    setOfferForce(false);
    rpc
      .request({ type: 'remove_worktree', sessionId: session.id, ...(ignored ? { apagarIgnorados: true as const } : {}) })
      .then(() => setAsking(false))
      .catch((e) => {
        const text = sanitize(errMsg(e), MESSAGE_MAX);
        setMessage(text);
        setOfferForce(/Remover mesmo assim/.test(text));
      })
      .finally(() => setBusy(false));
  };
  const close = () => {
    setAsking(false);
    setOfferForce(false);
    setMessage(undefined);
  };
  // The question, the refusal and the second click live in a box under the title bar (the title strip is one clipped line).
  const box = !live && (asking || offerForce || message) && (
    // the box is drawn outside the bar, but React events still bubble to it: keep the bar from dragging or maximizing
    <div className="jw-pop" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <button type="button" className="jw-pop-close" aria-label="Fechar" title="Fechar" disabled={busy} onClick={close}>
        ✕
      </button>
      {asking && (
        <div className="jw-worktree-ask" role="group" aria-label="Confirmar a remoção do ramo isolado">
          Remover o ramo isolado e a pasta dele?{' '}
          <button type="button" className="jw-btn jw-btn-danger" disabled={busy} onClick={(e) => e.detail > 0 && remove()}>
            Remover
          </button>{' '}
          <button type="button" className="jw-btn" disabled={busy} onClick={close}>
            Cancelar
          </button>
        </div>
      )}
      {message && (
        <div className="jw-worktree-error" role="status">
          {message}
        </div>
      )}
      {offerForce && (
        <button type="button" className="jw-btn jw-btn-danger" data-ui="remove-worktree-ignored" disabled={busy} onClick={(e) => e.detail > 0 && remove(true)}>
          Remover mesmo assim (apaga os arquivos ignorados)
        </button>
      )}
    </div>
  );
  const host = badge.current?.closest('[data-window], .jsp-root');
  return (
    <>
      <span ref={badge} className="jw-worktree" title={session.worktree?.path}>
        {label}
      </span>
      {!live && !asking && (
        <button type="button" className="jw-btn" data-ui="remove-worktree" onClick={() => setAsking(true)}>
          Remover ramo isolado
        </button>
      )}
      {box && (host ? createPortal(box, host) : box)}
    </>
  );
}
