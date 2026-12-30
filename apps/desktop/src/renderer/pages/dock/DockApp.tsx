import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { DialogKind, DialogTab } from '../../../shared/ipc';
import { bridgeCancel } from '../../bridge-wait/BridgeWaitStatus';
import { brainConfirm } from '../../island/Island';
import { memoryActions } from '../../memory/actions';
import { permissionActions } from '../../permission/actions';
import { vaultActions } from '../../vault/actions';
import { voiceActions } from '../../voice/actions';
import { type ConnInfo, type PageHost } from '../page-host';
import type { PcBarState } from '../../dock/PcBar';
import { forwardOpenMenu } from '../../quick-menu/open-menu';
import { DockBar } from './DockBar';
import { dockContentSize, dockResizeOf } from './resize';

/** The dock page: the store, the bar, and the window following the content's size (dock_resize). */
export function DockApp({ host }: { host: PageHost }) {
  const state = useSyncExternalStore(host.store.subscribe, host.store.getState);
  const [conn, setConn] = useState<ConnInfo>(host.conn());
  useEffect(() => {
    setConn(host.conn());
    return host.onConn(setConn);
  }, [host]);
  // the Menu's global shortcut (main's `open_menu`) → the dock opens its Menu
  useEffect(() => forwardOpenMenu(host.api), [host]);
  const confirm = useMemo(() => brainConfirm(host.rpc), [host]);
  const cancelWait = useMemo(() => bridgeCancel(host.rpc), [host]);
  const memory = useMemo(() => memoryActions(host.rpc), [host]);
  const permission = useMemo(() => permissionActions(host.rpc, (a) => host.store.dispatch(a)), [host]);
  const vault = useMemo(() => vaultActions(host.rpc), [host]);
  const dismissAutoSaved = useCallback((proposalId: number) => host.store.dispatch({ type: 'ui:auto_saved_dismiss', proposalId }), [host]);
  const voice = useMemo(() => voiceActions(host.api), [host]);
  const openDialog = useCallback((kind: DialogKind, tab?: DialogTab) => host.api.send({ type: 'dialog_open', kind, ...(tab !== undefined ? { tab } : {}) }), [host]);
  const focusSession = useCallback((sessionId: string) => host.api.send({ type: 'session_focus', sessionId }), [host]);
  const dismissPairedAlert = useCallback(() => host.store.dispatch({ type: 'ui:dismiss_paired_alert' }), [host]);
  const onCanvasMode = useCallback(() => host.api.send({ type: 'mode_set', mode: 'canvas' }), [host]);
  const onCollapse = useCallback(() => host.api.send({ type: 'island_collapse' }), [host]);
  const onQuit = useCallback(() => host.api.send({ type: 'app_quit' }), [host]);
  const onRetry = useCallback(() => host.api.send({ type: 'daemon:retry' }), [host]);
  const [pc, setPc] = useState<PcBarState>({ busy: false });
  useEffect(
    () =>
      host.api.on((msg) => {
        if (msg.type === 'pc_state') setPc({ busy: msg.busy, ...(msg.confirm ? { confirm: msg.confirm } : {}) });
      }),
    [host],
  );
  const onPcDecision = useCallback((id: string, click: boolean) => host.api.send({ type: 'pc_decision', id, click }), [host]);
  const onPcStop = useCallback(() => host.api.send({ type: 'pc_stop' }), [host]);
  // The window follows the content: the intrinsic size (never the size the current window imposes) goes to main,
  // bounded by the schema; main clamps it to the work area. Measured after every render and on any box change.
  const last = useRef('');
  const report = useCallback(() => {
    const root = document.querySelector<HTMLElement>('[data-ui="dock-bar"]');
    const bar = root?.querySelector<HTMLElement>('.jk-bar');
    if (!root || !bar) return;
    const msg = dockResizeOf(dockContentSize({ bar, menu: root.querySelector<HTMLElement>('.jk-menu-area'), cards: root.querySelector<HTMLElement>('.jk-cards'), orb: root.querySelector<HTMLElement>('.jk-orb'), pc: root.querySelector<HTMLElement>('.jk-pc'), wait: root.querySelector<HTMLElement>('.bw'), hub: root.querySelector<HTMLElement>('.jk-hub') }));
    const key = `${msg.width}x${msg.height}`;
    if (key === last.current) return;
    last.current = key;
    host.api.send(msg);
  }, [host]);
  useLayoutEffect(report);
  useEffect(() => {
    const root = document.querySelector<HTMLElement>('[data-ui="dock-bar"]');
    if (!root) return;
    // the root's box follows the bar, the Menu opening/closing below it and the cards coming and going
    const ro = new ResizeObserver(report);
    ro.observe(root);
    for (const el of root.querySelectorAll<HTMLElement>('.jk-bar, .jk-pc, .jk-hub, .bw, .jk-cards > *')) ro.observe(el);
    return () => ro.disconnect();
  }, [report, state.approvals.length, state.proposals.length, state.autoSaved.length, state.claudeAsks.length, state.permissionCards.length, state.ruleSuggestions.length, state.pairedAlert, state.bridgeWaits.length, pc.busy, pc.confirm?.id]);
  return (
    <DockBar
      state={state}
      conn={conn}
      confirm={confirm}
      cancelWait={cancelWait}
      resolveProposal={memory.resolve}
      undoAuto={vault.undoAuto}
      dismissAutoSaved={dismissAutoSaved}
      answerPermission={permission.answerCard}
      answerSuggestion={permission.answerSuggestion}
      openDialog={openDialog}
      focusSession={focusSession}
      dismissPairedAlert={dismissPairedAlert}
      onCanvasMode={onCanvasMode}
      onCollapse={onCollapse}
      onQuit={onQuit}
      onRetry={onRetry}
      voice={voice}
      api={host.api}
      pc={pc}
      onPcDecision={onPcDecision}
      onPcStop={onPcStop}
    />
  );
}
