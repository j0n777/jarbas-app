import { useCallback, useEffect, useState } from 'react';
import type { ConnState, MainToRenderer } from '../shared/ipc';
import { showSession } from './canvas/focus-task';
import { Canvas } from './canvas/Canvas';
import { TitleBar } from './canvas/TitleBar';
import { createWindowGeometry } from './canvas/geometry';
import { Dialogs } from './dialogs/Dialogs';
import { PairingDialog, type PairingInfo } from './dialogs/Pairing';
import { createRpc } from './rpc';
import { Store } from './state/store';
import { voiceActions } from './voice/actions';
import { routineActions } from './routines/actions';
import { backupActions } from './backup/actions';
import { externalActions } from './external/actions';
import { bridgeActions } from './bridges/actions';
import { boardActions } from './board/actions';
import { onboardingActions } from './first-run/actions';
import { createAppearance } from './appearance/appearance';
import { createHudPrefs } from './appearance/hud-prefs';
import { createRemotePrefs } from './remote/prefs';
import { createLocalModelPrefs } from './local-model/prefs';
import { forwardOpenMenu } from './quick-menu/open-menu';

const CONN_LABEL: Record<ConnState, string> = {
  starting: 'Iniciando o Jarbas…',
  connecting: 'Conectando…',
  open: 'Conectado',
  reconnecting: 'Reconectando…',
  pairing: 'Pareamento necessário',
  error: 'Erro',
  stopped: 'Encerrado',
};

const CONN_COLOR: Record<ConnState, string> = {
  starting: '#8aa0b8',
  connecting: '#8aa0b8',
  open: '#3ddc97',
  reconnecting: '#f5b942',
  pairing: '#f5b942',
  error: '#ff5f57',
  stopped: '#8aa0b8',
};

/** One store and one request channel for the page's lifetime. */
const store = new Store((msg) => window.jarbas.send(msg));
const rpc = createRpc(window.jarbas);
/** The canvas's window geometry, read by the Tarefas dialog for the exported Jarbas.canvas. */
const geometry = createWindowGeometry();
const voice = voiceActions(window.jarbas);
const routines = routineActions(window.jarbas);
const backup = backupActions(window.jarbas);
const external = externalActions(rpc, window.jarbas);
const bridges = bridgeActions(rpc, window.jarbas);
const board = boardActions(rpc, window.jarbas);
const onboarding = onboardingActions(rpc, window.jarbas);
/** Plan 3E: the saved mode (main's `appearance` message), for the Voz dialog's radios. */
const appearance = createAppearance(window.jarbas);
/** The Painel (HUD) dialog's saved choice (main's `hud_state`). */
const hudPrefs = createHudPrefs(window.jarbas);
const remotePrefs = createRemotePrefs(window.jarbas);
/** "Modelo local" (Cérebro dialog): main's `local_model_state`. */
const localModelPrefs = createLocalModelPrefs(window.jarbas);
/** Last connection/pairing state seen, so a message that arrives before App subscribes (e.g. right after a reload) is not lost. */
let lastConn: { state: ConnState; detail?: string } = { state: 'starting' };
let lastPairing: PairingInfo | undefined;
window.jarbas.on((msg) => {
  if (msg.type === 'conn') lastConn = { state: msg.state, detail: msg.detail };
  else if (msg.type === 'pairing') lastPairing = { state: msg.state, detail: msg.detail, expiresAt: msg.expiresAt };
  store.handle(msg);
});
// Ask main for the recent output of every session first: on a reload the terminals get their history back (the
// snapshots arrive before the layout answer, so before any terminal mounts).
window.jarbas.send({ type: 'output:sync' });
// the Menu's global shortcut (main's `open_menu`) → the island opens its Menu
forwardOpenMenu(window.jarbas);

/** The canvas with the session windows, the connection state, the dialogs and the pairing flow. */
export function App() {
  const [conn, setConn] = useState<{ state: ConnState; detail?: string }>(lastConn);
  const [pairing, setPairing] = useState<PairingInfo | undefined>(lastPairing);
  const startPairing = useCallback(() => window.jarbas.send({ type: 'pairing:start' }), []);

  useEffect(() => {
    // Catch up with anything that arrived between the first render and this subscription.
    setConn(lastConn);
    setPairing(lastPairing);
    return window.jarbas.on((msg: MainToRenderer) => {
      if (msg.type === 'conn') setConn({ state: msg.state, detail: msg.detail });
      else if (msg.type === 'pairing') setPairing({ state: msg.state, detail: msg.detail, expiresAt: msg.expiresAt });
    });
  }, []);

  const showPairing = pairing !== undefined && pairing.state !== 'done' && conn.state === 'pairing';
  const overlay = conn.state !== 'open' && !showPairing;

  return (
    <div style={{ position: 'relative', height: '100%' }}>
      <Canvas store={store} rpc={rpc} api={window.jarbas} geometry={geometry} board={board} external={external} />
      <TitleBar api={window.jarbas} />
      {overlay && (
        <div
          data-ui="conn"
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            // While reconnecting the windows stay usable: the notice sits at the top instead of over them.
            justifyContent: conn.state === 'reconnecting' ? 'flex-start' : 'center',
            paddingTop: conn.state === 'reconnecting' ? 56 : 0, // below the notification island
            gap: 16,
          }}
        >
          <div
            style={{
              pointerEvents: 'auto',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              fontSize: 15,
              padding: '8px 16px',
              borderRadius: 18,
              background: 'rgba(13,21,33,.92)',
              border: '1px solid #23384f',
            }}
          >
            <span style={{ width: 10, height: 10, borderRadius: '50%', background: CONN_COLOR[conn.state], boxShadow: `0 0 8px ${CONN_COLOR[conn.state]}` }} />
            <span>{CONN_LABEL[conn.state]}</span>
          </div>
          {conn.detail && <div style={{ fontSize: 13, color: '#8aa0b8', maxWidth: 520, textAlign: 'center' }}>{conn.detail}</div>}
          {conn.state === 'error' && (
            <button type="button" onClick={() => window.jarbas.send({ type: 'daemon:retry' })} style={{ ...buttonStyle, pointerEvents: 'auto' }}>
              Tentar novamente
            </button>
          )}
        </div>
      )}
      <Dialogs store={store} rpc={rpc} geometry={geometry} voice={voice} routines={routines} backup={backup} external={external} board={board} bridges={bridges} onboarding={onboarding} appearance={appearance} hud={hudPrefs} remote={remotePrefs} localModel={localModelPrefs} onShowSession={showSession} />
      {showPairing && <PairingDialog pairing={pairing} rpc={rpc} startPairing={startPairing} />}
    </div>
  );
}

const buttonStyle = {
  padding: '8px 14px',
  background: '#13324f',
  color: '#e6edf5',
  border: '1px solid #26517a',
  borderRadius: 6,
  cursor: 'pointer',
  fontSize: 14,
} as const;
