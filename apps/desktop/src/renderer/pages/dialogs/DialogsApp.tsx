import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createAppearance } from '../../appearance/appearance';
import { createHudPrefs } from '../../appearance/hud-prefs';
import { createRemotePrefs } from '../../remote/prefs';
import { createLocalModelPrefs } from '../../local-model/prefs';
import { backupActions } from '../../backup/actions';
import { createWindowGeometry } from '../../canvas/geometry';
import { clipboardCompose } from '../../commands/compose';
import { installSelectScope } from '../../canvas/selection';
import { Dialogs } from '../../dialogs/Dialogs';
import { PairingDialog, type PairingInfo } from '../../dialogs/Pairing';
import { externalActions } from '../../external/actions';
import { bridgeActions } from '../../bridges/actions';
import { boardActions } from '../../board/actions';
import { onboardingActions } from '../../first-run/actions';
import { routineActions } from '../../routines/actions';
import { voiceActions } from '../../voice/actions';
import { requestCameraTab } from '../../voice/VisionSection';
import { type ConnInfo, type PageHost } from '../page-host';

const pairingShown = (p: PairingInfo | undefined, c: ConnInfo): p is PairingInfo => p !== undefined && p.state !== 'done' && c.state === 'pairing';
const modals = () => document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
const anyModal = () => modals().length > 0;

/** Esc on the topmost modal (Modal's own rule: nothing while busy, nothing without onClose); no modal → the store's close. */
function closeTopmost(host: PageHost): void {
  const all = modals();
  const top = all[all.length - 1];
  if (top) top.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  else if (host.store.getState().dialog !== undefined) host.store.dispatch({ type: 'ui:close_dialog' });
}

/**
 * The dialogs window's page (spec §2): the same `Dialogs` registry as the canvas, in a window main shows only while a
 * dialog is on screen (dialog_visible). Main opens one with open_dialog (the dock's quick actions) and closes it with
 * close_dialog (the window's native close, handled as Esc on the topmost dialog); a routine's focus_task opens the task
 * card only when nothing else is open.
 * The store's own openings (the first-run "Primeiros passos" on conn → open) and the pairing dialog count as on screen too.
 * Destructive confirmations stay native in main; this page only hosts the dialogs as the canvas does.
 */
export function DialogsApp({ host }: { host: PageHost }) {
  const state = useSyncExternalStore(host.store.subscribe, host.store.getState);
  useEffect(() => installSelectScope(), []);
  const [conn, setConn] = useState<ConnInfo>(host.conn());
  const [pairing, setPairing] = useState<PairingInfo | undefined>(host.pairing());
  const voice = useMemo(() => voiceActions(host.api), [host]);
  const routines = useMemo(() => routineActions(host.api), [host]);
  const backup = useMemo(() => backupActions(host.api), [host]);
  const external = useMemo(() => externalActions(host.rpc, host.api), [host]);
  const bridges = useMemo(() => bridgeActions(host.rpc, host.api), [host]);
  const board = useMemo(() => boardActions(host.rpc, host.api), [host]);
  const onboarding = useMemo(() => onboardingActions(host.rpc, host.api), [host]);
  const appearance = useMemo(() => createAppearance(host.api), [host]);
  const hud = useMemo(() => createHudPrefs(host.api), [host]);
  const remote = useMemo(() => createRemotePrefs(host.api), [host]);
  const localModel = useMemo(() => createLocalModelPrefs(host.api), [host]);
  // no canvas here: the Tarefas export writes an empty window list
  const geometry = useMemo(() => createWindowGeometry(), []);
  // main raises the session's own window; a finished session may have none, so its button is not offered (liveSessionsOnly)
  const showSession = useCallback((sessionId: string) => host.api.send({ type: 'session_focus', sessionId }), [host]);
  const startPairing = useCallback(() => host.api.send({ type: 'pairing:start' }), [host]);
  // the last dialog_visible sent (main shows/hides the window on it)
  const last = useRef<boolean | undefined>(undefined);

  useEffect(() => {
    const report = (open: boolean) => {
      last.current = open;
      host.api.send({ type: 'dialog_visible', open });
    };
    setConn(host.conn());
    setPairing(host.pairing());
    const offConn = host.onConn(setConn);
    const offPair = host.onPairing(setPairing);
    const off = host.api.on((msg) => {
      if (msg.type === 'open_dialog') {
        if (msg.tab === 'camera') requestCameraTab();
        host.store.dispatch({ type: 'ui:open_dialog', kind: msg.kind });
      } else if (msg.type === 'close_dialog') {
        // the window's X: Esc on the topmost modal — a busy dialog and the pairing (not dismissable) stay; a first-run
        // prompt waiting behind may open now. Main never hides the window itself, so always say what is on screen.
        closeTopmost(host);
        report(host.store.getState().dialog !== undefined || pairingShown(host.pairing(), host.conn()));
      } else if (msg.type === 'focus_task') {
        // not user-initiated: never over a dialog the user has open, nor over the pairing (canvas/focus-task.ts's rule)
        if (host.store.getState().dialog === undefined && !anyModal()) host.store.dispatch({ type: 'ui:open_dialog', kind: 'tasks', taskId: msg.taskId });
      }
    });
    return () => {
      off();
      offConn();
      offPair();
    };
  }, [host]);

  const showPairing = pairingShown(pairing, conn);
  const shown = state.dialog !== undefined || showPairing;
  // main shows/hides the window on these edges (never on every render)
  useEffect(() => {
    if (last.current === shown) return;
    last.current = shown;
    host.api.send({ type: 'dialog_visible', open: shown });
  }, [shown, host]);

  return (
    <div className="jdp-root">
      <Dialogs store={host.store} rpc={host.rpc} geometry={geometry} voice={voice} routines={routines} backup={backup} external={external} board={board} bridges={bridges} onboarding={onboarding} appearance={appearance} hud={hud} remote={remote} localModel={localModel} onShowSession={showSession} liveSessionsOnly compose={clipboardCompose} />
      {showPairing && <PairingDialog pairing={pairing} rpc={host.rpc} startPairing={startPairing} />}
    </div>
  );
}
