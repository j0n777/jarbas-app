import { sanitize } from '@jarbas/client';
import { type ComponentType, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AutonomyChip } from '../../autonomy/AutonomyChip';
import { MissionChip } from '../../autonomy/MissionChip';
import { originLabel } from '../../canvas/status';
import { Terminal, type TerminalProps } from '../../canvas/Terminal';
import { ChangesButton, sessionHasGit } from '../../canvas/ChangesPanel';
import { StopConfirm } from '../../canvas/StopConfirm';
import { WorktreeBadge } from '../../canvas/WorktreeBadge';
import { errMsg } from '../../rpc';
import { CONN_LABEL, type ConnInfo, type PageHost } from '../page-host';
import { sessionPageView } from './model';
import '../../canvas/canvas.css';
import './session-page.css';

/**
 * A session window's page (spec §2): the terminal of ONE session (main tells which through session_id, after the
 * page's session:whoami; the query string is never read) and a minimal strip (title, preset, status, autonomy, Parar).
 * Closing the window is main's business (the native question); here "Parar" only stops the session.
 */
export function SessionApp({ host, terminal: Term = Terminal }: { host: PageHost; terminal?: ComponentType<TerminalProps> }) {
  const state = useSyncExternalStore(host.store.subscribe, host.store.getState);
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [conn, setConn] = useState<ConnInfo>(host.conn());
  const [confirming, setConfirming] = useState(false);
  /** The page's one error line (a refused piece of input, a failed stop), already sanitized. */
  const [error, setError] = useState<string | undefined>();
  const asked = useRef(false);

  useEffect(() => {
    setConn(host.conn());
    const offConn = host.onConn(setConn);
    const off = host.api.on((msg) => {
      if (msg.type === 'session_id') setSessionId(msg.sessionId);
    });
    if (!asked.current) {
      asked.current = true;
      host.api.send({ type: 'session:whoami' });
    }
    return () => {
      off();
      offConn();
    };
  }, [host]);

  const view = useMemo(() => sessionPageView(state, sessionId), [state, sessionId]);
  useEffect(() => {
    document.title = view.kind === 'ready' ? view.session.title : 'Jarbas — sessão';
  }, [view]);
  useEffect(() => {
    if (view.kind === 'ready' && !view.live) setConfirming(false);
  }, [view]);
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(undefined), 6000);
    return () => clearTimeout(t);
  }, [error]);
  // Escape closes the confirmation wherever the key lands (xterm's textarea is not inside the dialog); captured first.
  useEffect(() => {
    if (!confirming) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setConfirming(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [confirming]);

  const stop = (id: string) =>
    host.rpc.request({ type: 'stop_session', sessionId: id }).catch((e) => setError(`Falha ao parar a sessão: ${sanitize(errMsg(e), 300)}`));
  const overlay = conn.state !== 'open';

  if (view.kind !== 'ready') {
    return (
      <div className="jsp-root">
        <div className="jsp-note" role="status">
          {view.kind === 'gone' ? 'Esta sessão não existe mais no Jarbas.' : 'Carregando a sessão…'}
        </div>
        {overlay && <ConnOverlay conn={conn} />}
      </div>
    );
  }
  const { session, live, badge, autonomy, mission } = view;
  const origin = originLabel(session);
  return (
    <div className="jsp-root" data-session={session.id}>
      <div className="jsp-bar">
        <span className="jw-title-text">{session.title}</span>
        <span className="jw-preset">{session.preset}</span>
        {origin && <span className="jw-origin">{origin}</span>}
        <WorktreeBadge session={session} live={live} rpc={host.rpc} />
        {sessionHasGit(session, state.projects) && <ChangesButton session={session} rpc={host.rpc} readOnly />}
        <span className={`jw-badge tone-${badge.tone}`}>{badge.label}</span>
        {autonomy && <AutonomyChip level={autonomy} className="jw-autonomy" />}
        {mission && <MissionChip count={mission} />}
        <span className="jsp-spacer" />
        {live && (
          <button type="button" className="jw-btn jw-btn-danger" aria-label="Parar a sessão" onClick={() => setConfirming(true)}>
            Parar
          </button>
        )}
      </div>
      <div className="jsp-body">
        {/* While confirming, the terminal neither has the keyboard nor sends input. No app shortcuts here: Ctrl+J/N go to the pty. */}
        <Term
          sessionId={session.id}
          live={live}
          focused={!confirming}
          inputEnabled={!confirming}
          reservedShortcuts={false}
          rpc={host.rpc}
          subscribeOutput={host.store.subscribeOutput}
          onInputError={(m) => setError(`Falha ao enviar o texto: ${sanitize(m, 300)}`)}
        />
        {error && (
          <div className="jw-error" role="status">
            {error}
          </div>
        )}
        {/* the same question as the canvas window: centred, "Parar" only by a real click */}
        {confirming && <StopConfirm title={session.title} onStop={() => (setConfirming(false), void stop(session.id))} onCancel={() => setConfirming(false)} />}
        {overlay && <ConnOverlay conn={conn} />}
      </div>
    </div>
  );
}

function ConnOverlay({ conn }: { conn: ConnInfo }) {
  return (
    <div className="jsp-conn" data-ui="conn" role="status">
      <span className="jsp-conn-dot" data-state={conn.state} aria-hidden="true" />
      <span>{CONN_LABEL[conn.state]}</span>
      {conn.detail && <span className="jsp-conn-detail">{conn.detail}</span>}
    </div>
  );
}
