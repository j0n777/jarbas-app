import { SessionInfo } from '@jarbas/protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { JarbasApi } from '../../shared/ipc';
import type { BoardActions } from '../board/actions';
import { BoardSidebar, RAIL_PX, SHEET_PX } from '../board/BoardSidebar';
import type { ExternalActions } from '../external/actions';
import { sessionLevel, sessionMission } from '../autonomy/model';
import { Dock, conversationActions } from '../dock/Dock';
import { reactorState } from '../dock/model';
import { Island, brainConfirm } from '../island/Island';
import { bridgeCancel } from '../bridge-wait/BridgeWaitStatus';
import { pendingCardRows } from '../pages/hud/model';
import { permissionActions } from '../permission/actions';
import { memoryActions } from '../memory/actions';
import { vaultActions } from '../vault/actions';
import { type Rpc, errMsg } from '../rpc';
import { selectWorkerSessions } from '../state/selectors';
import type { Store } from '../state/store';
import type { DialogKind, UiAction } from '../state/types';
import { taskActions } from '../tasks/actions';
import { projectLabel, taskWaiting } from '../tasks/model';
import { BROWSER_WIN_ID } from './browser-id';
import { type BrowserGoTo, BrowserPane, type BrowserPaneActions } from './BrowserPane';
import { createDebounce } from './debounce';
import { type DropAsk, DropConfirm } from './DropConfirm';
import { emptyStateVisible } from './empty-state';
import { onRoutineFocusTask, SHOW_SESSION } from './focus-task';
import { arrangeLinked, clampToView, computeFrames, dropAskLive, dropTarget, moveMembers } from './frames';
import type { WindowGeometry } from './geometry';
import { type Windows, anyWindowVisible, bringToFront, cascadePosition, keepAboveDock, cycleTarget, fromLayout, reconcileWindows, toLayout, topZ } from './layout';
import type { Rect } from './viewport';
import { windowShortcut, zoomShortcut } from './keys';
import { installSelectScope } from './selection';
import { sessionHasGit } from './ChangesPanel';
import { SessionWindow, type WindowActions } from './SessionWindow';
import { TaskFrame } from './TaskFrame';
import { DEFAULT_MODE, type LayoutMode, applyTiling, clampRatio, ratioFromMaster, tileOrder } from './tiling';
import { usePanZoom } from './usePanZoom';
import { revealRect, stepZoom, visibleWorldRect } from './viewport';
import { ZoomControls } from './ZoomControls';
import { LIVE_MAP_URL } from '../../shared/web-address';
import { voiceActions } from '../voice/actions';
import { liveVoice } from '../voice/model';
import './canvas.css';

const SAVE_DEBOUNCE_MS = 500;
/** If main never answers layout:load, start with the default layout after this long. */
const LAYOUT_WAIT_MS = 1500;
const FINISHED = new Set(['done', 'error', 'stopped']);
/** Room kept for the drop question inside the visible area (world px; it lives in the world layer). */
const DROP_BOX = { w: 360, h: 90 };
/** A drop question as the canvas holds it: `seq` keys a fresh dialog for every drop. */
type PinnedAsk = DropAsk & { seq: number };
/** The Navegador pane's size when it first opens (world px). */
const BROWSER_SIZE = { w: 960, h: 640 };
/** Screen space kept free at the top (notification island) and bottom (dock). */
/** At this width and below the island takes two rows and the mode/zoom buttons sit above the chat bar (canvas.css, island.css). */
const NARROW_PX = 620;
const narrow = () => window.innerWidth <= NARROW_PX;
/** The open "Sessões" sidebar's strip: windows are laid out beside it (a narrow window's sheet lies over them instead). */
let rail = 0;
export const INSETS = {
  get left() {
    return window.innerWidth <= SHEET_PX ? 0 : rail;
  },
  get top() {
    return narrow() ? 112 : 64;
  },
  get bottom() {
    return narrow() ? 128 : 96;
  },
};

export interface CanvasProps {
  store: Store;
  rpc: Rpc;
  api: JarbasApi;
  /** Where the Tarefas dialog reads the window geometry for the exported Jarbas.canvas. */
  geometry: WindowGeometry;
  /** The "Sessões" sidebar's calls; absent (a host that did not wire it): no sidebar. */
  board?: BoardActions;
  external?: ExternalActions;
}

/**
 * The canvas: dot grid, pan/zoom (one transformed world layer), session windows. Window geometry lives here (not in
 * the store) and is persisted through main with `layout:save` (debounced).
 */
export function Canvas({ store, rpc, api, geometry, board, external }: CanvasProps) {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  // finished sessions whose window the user closed stay closed across restarts (the daemon keeps listing them)
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const closedRef = useRef(closed);
  closedRef.current = closed;
  const sessions = useMemo(
    () => selectWorkerSessions(state).filter((s) => !(closed.has(s.id) && FINISHED.has(s.status))),
    [state.sessions, closed], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const [wins, setWins] = useState<Windows>({});
  const [focused, setFocused] = useState<string | undefined>();
  const [layoutReady, setLayoutReady] = useState(false);
  // Mosaico (automatic tiling) is the default; "livre" is the free layout (cascade, free drag).
  const [mode, setMode] = useState<LayoutMode>(DEFAULT_MODE);
  const [ratio, setRatio] = useState<number | undefined>();
  const [screenTick, setScreenTick] = useState(0);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const ratioRef = useRef(ratio);
  ratioRef.current = ratio;
  const winsRef = useRef(wins);
  winsRef.current = wins;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const tasksRef = useRef(state.tasks);
  tasksRef.current = state.tasks;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const [dropAsk, setDropAsk] = useState<PinnedAsk | undefined>();
  const dropAskRef = useRef(dropAsk);
  dropAskRef.current = dropAsk;
  const askSeq = useRef(0);
  // The Navegador pane (single instance): open while `browser` is set; its status comes from main (browser_state)
  const [browser, setBrowser] = useState<{ url?: string } | undefined>();
  const [browserGoTo, setBrowserGoTo] = useState<BrowserGoTo | undefined>();
  const browserOpenRef = useRef(false);
  browserOpenRef.current = browser !== undefined;
  const [browserStatus, setBrowserStatus] = useState<{ busy: boolean; confirm?: { id: string; name: string } }>({ busy: false });
  const tasksApi = useMemo(() => taskActions(rpc), [rpc]);
  const frames = useMemo(() => computeFrames(state.tasks, wins), [state.tasks, wins]);
  const framesRef = useRef(frames);
  framesRef.current = frames;
  useEffect(() => geometry.set(() => winsRef.current), [geometry]);

  const container = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);

  const saver = useMemo(
    () =>
      createDebounce(() => {
        try {
          api.send({
            type: 'layout:save',
            layout: toLayout(winsRef.current, pz.view(), {
              mode: modeRef.current,
              ...(ratioRef.current !== undefined ? { ratio: ratioRef.current } : {}),
              closed: [...closedRef.current],
            }),
          });
        } catch {
          /* main gone: nothing to do */
        }
      }, SAVE_DEBOUNCE_MS),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api],
  );

  const pz = usePanZoom(container, world, grid, {
    initial: { x: 0, y: 0, zoom: 1 },
    insets: INSETS,
    onCommit: () => {
      if (layoutReadyRef.current) saver.call(undefined);
    },
    onBackgroundDown: () => {
      setFocused(undefined);
      (document.activeElement as HTMLElement | null)?.blur?.();
    },
    onBackgroundDoubleClick: () => fitAll(),
  });
  const fitAll = useCallback(() => pz.fit(Object.values(winsRef.current).filter((w) => !w.minimized && !w.maximized)), [pz]);
  const layoutReadyRef = useRef(false);
  layoutReadyRef.current = layoutReady;

  // Restore the saved layout once (main answers layout:load with a `layout` message).
  useEffect(() => {
    let done = false;
    const finish = () => {
      done = true;
      setLayoutReady(true);
    };
    const off = api.on((msg) => {
      if (msg.type !== 'layout' || done) return;
      const restored = fromLayout(msg.layout);
      pz.set(restored.viewport);
      setWins(restored.windows);
      setClosed(new Set(restored.closed));
      if (restored.mode) setMode(restored.mode);
      if (restored.ratio !== undefined) setRatio(restored.ratio);
      finish();
    });
    const timer = setTimeout(() => !done && finish(), LAYOUT_WAIT_MS);
    try {
      api.send({ type: 'layout:load' });
    } catch {
      /* falls back to the default after the timeout */
    }
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [api, pz]);

  // One window per worker session: new sessions cascade around the visible centre; windows of sessions gone for
  // good are dropped (only after a real list, so a restored layout is not wiped before the daemon answered).
  const known = useRef<Set<string> | null>(null);
  const strayChecked = useRef(false);
  useEffect(() => {
    if (!layoutReady) return;
    const ids = [...sessions].sort((a, b) => a.createdAt - b.createdAt).map((s) => s.id);
    const current = winsRef.current;
    // the browser pane's geometry is kept (it is not a session)
    const withBrowser = current[BROWSER_WIN_ID] ? [BROWSER_WIN_ID] : [];
    const keep = state.listed ? [...ids, ...withBrowser] : [...new Set([...Object.keys(current), ...ids])];
    const view = pz.view();
    const vis = visibleWorldRect(view, pz.screen());
    // new windows cascade inside the visible area, clear of the island and the dock
    const bounds = {
      x: vis.x + (16 + INSETS.left) / view.zoom,
      y: vis.y + INSETS.top / view.zoom,
      w: Math.max(0, vis.w - (32 + INSETS.left) / view.zoom),
      h: Math.max(0, vis.h - (INSETS.top + INSETS.bottom) / view.zoom),
    };
    const next = reconcileWindows(current, keep, { x: vis.x + vis.w / 2, y: vis.y + vis.h / 2 }, undefined, bounds);
    if (next !== current) setWins(next);
    // A session that appears after start-up gets the focus (it is what the user just opened).
    if (known.current && state.listed) {
      const added = ids.filter((id) => !known.current!.has(id));
      if (added.length > 0) setFocused(added[added.length - 1]);
    }
    if (state.listed) known.current = new Set(ids);
    // the closed list keeps only sessions the daemon still lists (a gone session needs no memory of being closed)
    if (state.listed) {
      const listed = new Set(selectWorkerSessions(state).map((s) => s.id));
      setClosed((c) => (c.size > 0 && [...c].some((id) => !listed.has(id)) ? new Set([...c].filter((id) => listed.has(id))) : c));
    }
    // A restored free layout can sit outside the screen (another monitor, another size): bring it into view once.
    if (state.listed && !strayChecked.current) {
      strayChecked.current = true;
      if (modeRef.current === 'livre') {
        const rects = Object.values(next).filter((w) => !w.minimized && !w.maximized);
        if (rects.length > 0 && !anyWindowVisible(next, vis)) pz.fit(rects);
      }
    }
  }, [sessions, layoutReady, state.listed, pz]); // eslint-disable-line react-hooks/exhaustive-deps

  // Spec §3.3: the windows of a task are laid side by side when a session is linked to it (by drag, the dialog or the
  // brain). Links seen in the first task list after start-up keep the saved layout; a link whose window does not exist
  // yet waits until it does.
  const linked = useRef<Map<number, Set<string>> | null>(null);
  const pendingLinks = useRef(new Map<number, Set<string>>());
  useEffect(() => {
    if (!layoutReady || !state.tasksLoaded) return;
    const prev = linked.current;
    linked.current = new Map(state.tasks.map((t) => [t.id, new Set(t.sessionIds)]));
    const pending = pendingLinks.current;
    if (prev !== null) {
      for (const t of state.tasks) {
        const before = prev.get(t.id);
        for (const id of t.sessionIds) {
          if (before?.has(id)) continue;
          const p = pending.get(t.id) ?? new Set<string>();
          p.add(id);
          pending.set(t.id, p);
        }
      }
    }
    const have = winsRef.current;
    const groups: { taskId: number; ready: string[] }[] = [];
    for (const [taskId, ids] of [...pending]) {
      const t = state.tasks.find((x) => x.id === taskId);
      const ready = t ? [...ids].filter((id) => t.sessionIds.includes(id) && have[id] !== undefined) : [];
      for (const id of [...ids]) if (!t || !t.sessionIds.includes(id) || have[id] !== undefined) ids.delete(id);
      if (ids.size === 0) pending.delete(taskId);
      if (t && ready.length > 0) groups.push({ taskId, ready });
    }
    if (groups.length === 0) return;
    const tasks = state.tasks;
    // a hidden (minimized/maximized) added window is not laid out; obstacles never include the task's own windows
    // (in mosaico the tiling places them: a task's windows are kept adjacent there)
    if (modeRef.current === 'livre') setWins((cur) => groups.reduce((ws, g) => arrangeLinked(ws, tasks, g.taskId, g.ready), cur));
  }, [state.tasks, state.tasksLoaded, layoutReady, wins]);

  /** The tiling area (world units): the visible rect minus the island/dock insets. */
  const tileArea = useCallback(() => {
    const view = pz.view();
    const vis = visibleWorldRect(view, pz.screen());
    return { x: vis.x + INSETS.left / view.zoom, y: vis.y + INSETS.top / view.zoom, w: vis.w - INSETS.left / view.zoom, h: vis.h - (INSETS.top + INSETS.bottom) / view.zoom };
  }, [pz]);
  /** Shown windows in tiling order: creation order, a task's windows adjacent. */
  const tilingOrder = useCallback((ws: Windows): string[] => {
    const ids = [...sessionsRef.current].sort((a, b) => a.createdAt - b.createdAt).map((s) => s.id).filter((id) => ws[id] && !ws[id]!.minimized && !ws[id]!.maximized);
    const order = tileOrder(ids, tasksRef.current.map((t) => t.sessionIds));
    // the Navegador pane tiles too (last), so it never floats over the tiles
    const b = ws[BROWSER_WIN_ID];
    return b && !b.minimized && !b.maximized ? [...order, BROWSER_WIN_ID] : order;
  }, []);

  // Mosaico: re-tile whenever windows open/close/minimize/restore, a window is dragged or resized (snaps back), the
  // ratio or the mode changes, or the screen is resized. (Pan/zoom alone do not re-tile.)
  useEffect(() => {
    if (!layoutReady || mode !== 'mosaico') return;
    setWins((cur) => applyTiling(cur, tilingOrder(cur), tileArea(), ratio));
  }, [wins, sessions, state.tasks, mode, ratio, layoutReady, screenTick, tileArea, tilingOrder]);
  useEffect(() => {
    const onResize = () => setScreenTick((n) => n + 1);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const toggleMode = useCallback(() => setMode((m) => (m === 'mosaico' ? 'livre' : 'mosaico')), []);
  /** Livre mode's "Organizar janelas": the windows are tiled once (they stay free to move afterwards). */
  const arrange = useCallback(() => setWins((cur) => applyTiling(cur, tilingOrder(cur), tileArea(), ratioRef.current)), [tilingOrder, tileArea]);

  useEffect(() => {
    if (layoutReady) saver.call(undefined);
  }, [wins, closed, layoutReady, saver, mode, ratio]);

  useEffect(() => {
    const flush = () => saver.flush();
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('beforeunload', flush);
      saver.flush();
    };
  }, [saver]);

  const update = useCallback((id: string, patch: (w: Windows[string]) => Windows[string]) => {
    setWins((ws) => (ws[id] ? { ...ws, [id]: patch(ws[id]) } : ws));
  }, []);

  /** Livre mode: what the user drags or resizes stays above the bottom bar (Mosaico re-tiles by itself). */
  const fit = useCallback((r: Rect, how: 'move' | 'resize') => (modeRef.current === 'livre' ? keepAboveDock(r, tileArea(), how) : r), [tileArea]);

  const actions = useMemo<WindowActions>(
    () => ({
      focus: (id) => {
        setFocused(id);
        setWins((ws) => bringToFront(ws, id));
      },
      move: (id, x, y) => {
        let before = winsRef.current[id];
        // A new drop while a question is open replaces it: the pending window first goes back to where it was (when it
        // is this same window, its pre-drag position is the one the open question captured).
        const pending = dropAskRef.current;
        let ws: Windows = { ...winsRef.current };
        if (pending) {
          if (pending.sessionId === id) {
            if (before) before = { ...before, x: pending.from.x, y: pending.from.y };
          } else {
            update(pending.sessionId, (w) => ({ ...w, x: pending.from.x, y: pending.from.y }));
            const p = ws[pending.sessionId];
            if (p) ws[pending.sessionId] = { ...p, x: pending.from.x, y: pending.from.y };
          }
          dropAskRef.current = undefined;
          setDropAsk(undefined);
        }
        update(id, (w) => ({ ...w, x, y }));
        if (!before) return;
        // dropped into another task's frame, or out of its own: ask first (ids captured now)
        ws = { ...ws, [id]: { ...before, x, y } };
        const target = dropTarget(tasksRef.current, ws, id, before);
        if (!target) return;
        const view = pz.view();
        const vis = visibleWorldRect(view, pz.screen());
        const area = { x: vis.x, y: vis.y + INSETS.top / view.zoom, w: vis.w, h: vis.h - (INSETS.top + INSETS.bottom) / view.zoom };
        const at = clampToView({ x, y: y - 52 }, area, DROP_BOX);
        askSeq.current += 1;
        const ask: PinnedAsk = { ...target, sessionId: id, from: { x: before.x, y: before.y }, at, seq: askSeq.current };
        dropAskRef.current = ask;
        setDropAsk(ask);
      },
      resize: (id, w, h) => {
        // Mosaico: resizing the master changes the master ratio (the others follow); other windows snap back.
        if (modeRef.current === 'mosaico') {
          const order = tilingOrder(winsRef.current);
          if (order.length > 1 && order[0] === id) setRatio(ratioFromMaster({ w, h }, tileArea()));
        }
        update(id, (o) => ({ ...o, w, h }));
      },
      minimize: (id) => {
        update(id, (w) => ({ ...w, minimized: true }));
        setFocused((f) => (f === id ? undefined : f));
      },
      toggleMaximize: (id) => update(id, (w) => ({ ...w, maximized: !w.maximized })),
      fit,
      stop: (id) =>
        rpc.request({ type: 'stop_session', sessionId: id }).catch((e) => {
          console.warn(`jarbas: falha ao parar a sessão: ${errMsg(e)}`);
          throw e;
        }),
      close: (id) => {
        setClosed((c) => new Set(c).add(id));
        store.dispatch({ type: 'ui:close_session', sessionId: id });
      },
    }),
    [rpc, store, update, pz, tilingOrder, tileArea, fit],
  );

  /** The brain's first Navegador tool call (main → renderer `browser_open`): open the pane, put it in view and focus it. */
  const openBrowser = useCallback(
    (url?: string) => {
      setBrowser((b) => b ?? (url !== undefined ? { url } : {}));
      const cur = winsRef.current[BROWSER_WIN_ID];
      if (cur) {
        setWins((ws) => bringToFront(ws, BROWSER_WIN_ID));
        if (!cur.maximized) {
          const v = pz.view();
          const next = revealRect(v, cur, pz.screen(), INSETS);
          if (next !== v) pz.set(next);
        }
      } else {
        const view = pz.view();
        const vis = visibleWorldRect(view, pz.screen());
        const bounds = {
          x: vis.x + 16 / view.zoom,
          y: vis.y + INSETS.top / view.zoom,
          w: Math.max(0, vis.w - 32 / view.zoom),
          h: Math.max(0, vis.h - (INSETS.top + INSETS.bottom) / view.zoom),
        };
        setWins((ws) => {
          const size = { w: BROWSER_SIZE.w, h: BROWSER_SIZE.h };
          const placed = Object.values(ws).filter((w) => !w.minimized && !w.maximized);
          const p = cascadePosition(placed, { x: vis.x + vis.w / 2, y: vis.y + vis.h / 2 }, size, bounds);
          return { ...ws, [BROWSER_WIN_ID]: { ...p, ...size, z: topZ(ws) + 1, minimized: false, maximized: false } };
        });
      }
      setFocused(BROWSER_WIN_ID);
    },
    [pz],
  );
  /** Menu → "Mapa ao vivo": the pane at End Times Monitor; a pane that was already open goes there. */
  const openMap = useCallback(() => {
    if (browserOpenRef.current) setBrowserGoTo((g) => ({ url: LIVE_MAP_URL, seq: (g?.seq ?? 0) + 1 }));
    openBrowser(LIVE_MAP_URL);
  }, [openBrowser]);
  useEffect(
    () =>
      api.on((msg) => {
        if (msg.type === 'browser_open') openBrowser(msg.url);
        else if (msg.type === 'browser_state') setBrowserStatus({ busy: msg.busy, ...(msg.confirm ? { confirm: msg.confirm } : {}) });
      }),
    [api, openBrowser],
  );
  const browserActions = useMemo<BrowserPaneActions>(
    () => ({
      focus: () => {
        setFocused(BROWSER_WIN_ID);
        setWins((ws) => bringToFront(ws, BROWSER_WIN_ID));
      },
      fit,
      move: (x, y) => update(BROWSER_WIN_ID, (w) => ({ ...w, x, y })),
      resize: (w, h) => update(BROWSER_WIN_ID, (o) => ({ ...o, w, h })),
      toggleMaximize: () => update(BROWSER_WIN_ID, (w) => ({ ...w, maximized: !w.maximized })),
      close: () => {
        setBrowser(undefined);
        setBrowserGoTo(undefined);
        setBrowserStatus({ busy: false });
        setFocused((f) => (f === BROWSER_WIN_ID ? undefined : f));
      },
    }),
    [update, fit],
  );
  const browserDecision = useCallback(
    (id: string, click: boolean) => {
      try {
        api.send({ type: 'browser_decision', id, click });
      } catch {
        /* main gone */
      }
    },
    [api],
  );

  /** From the island: restore when minimized, focus, raise and bring the window into view. */
  const focusSession = useCallback(
    (id: string) => {
      const w = winsRef.current[id];
      if (!w) return;
      if (w.minimized) update(id, (o) => ({ ...o, minimized: false }));
      actions.focus(id);
      if (!w.maximized) {
        const v = pz.view();
        const next = revealRect(v, w, pz.screen(), INSETS);
        if (next !== v) pz.set(next);
      }
    },
    [actions, pz, update],
  );
  // The sidebar's click on a Jarbas session: a window the user closed comes back first.
  const [wanted, setWanted] = useState<string | undefined>();
  const openFromList = useCallback((id: string) => {
    setClosed((c) => (c.has(id) ? new Set([...c].filter((x) => x !== id)) : c));
    setWanted(id);
    if (store.getState().sessions[id]) return;
    // closing a finished window takes the session out of the page: ask the daemon for it again
    rpc.request({ type: 'list_sessions' }).then(
      (list) => {
        const session = SessionInfo.array().parse(list).find((s) => s.id === id);
        if (session) store.handle({ type: 'push', msg: { type: 'session_update', session } });
      },
      () => {},
    );
  }, [rpc, store]);
  useEffect(() => {
    if (wanted === undefined || !wins[wanted]) return;
    setWanted(undefined);
    focusSession(wanted);
  }, [wanted, wins, focusSession]);
  useEffect(() => () => void (rail = 0), []);
  const railChanged = useCallback((open: boolean) => {
    rail = open ? RAIL_PX + 8 : 0;
    setScreenTick((n) => n + 1);
  }, []);
  // Lote F: Ctrl+Tab / Ctrl+Shift+Tab cycle the windows (minimized ones come back); Ctrl+Shift+W does what the focused
  // window's red button does (closes a finished session, asks before stopping a running one). Not while a dialog is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const sc = windowShortcut(e);
      if (!sc || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      if (sc === 'close') {
        const id = focusedRef.current;
        if (id) document.querySelector<HTMLElement>(`[data-window="${CSS.escape(id)}"] .jw-red`)?.click();
        return;
      }
      const ws = winsRef.current;
      const order = [...sessionsRef.current].sort((a, b) => a.createdAt - b.createdAt).map((s) => s.id).filter((id) => ws[id]);
      if (ws[BROWSER_WIN_ID] && browserOpenRef.current) order.push(BROWSER_WIN_ID);
      const next = cycleTarget(order, focusedRef.current, sc === 'next' ? 1 : -1);
      if (next) focusSession(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focusSession]);
  // Ctrl + / − / 0: the canvas zoom (preventDefault keeps Chromium from zooming the whole page instead)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const z = zoomShortcut(e);
      if (!z || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      pz.zoomTo(z === 'reset' ? 1 : stepZoom(pz.view().zoom, z === 'in' ? 1 : -1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pz]);
  useEffect(() => installSelectScope(), []);

  /** Centre a task's frame and focus its first window; false when the task has no frame on screen. */
  const revealTask = useCallback(
    (taskId: number): boolean => {
      const f = framesRef.current.find((x) => x.taskId === taskId);
      if (!f) return false;
      const v = pz.view();
      const next = revealRect(v, f.rect, pz.screen(), INSETS);
      if (next !== v) pz.set(next);
      if (f.members[0]) actions.focus(f.members[0]);
      return true;
    },
    [actions, pz],
  );
  const focusTask = useCallback(
    (taskId: number) => {
      if (!revealTask(taskId)) store.dispatch({ type: 'ui:open_dialog', kind: 'tasks', taskId });
    },
    [revealTask, store],
  );
  // Plan 3R: a routine's focus_task (main → renderer): like the island's click, but never replacing an open dialog
  useEffect(
    () =>
      api.on((msg) =>
        onRoutineFocusTask(msg, {
          reveal: revealTask,
          // the store's dialog, or any other modal on screen (pairing, a drop confirmation), as Ctrl+N checks
          dialogOpen: () => store.getState().dialog !== undefined || document.querySelector('[aria-modal="true"]') !== null,
          openCard: (taskId) => store.dispatch({ type: 'ui:open_dialog', kind: 'tasks', taskId }),
        }),
      ),
    [api, revealTask, store],
  );
  // the HUD's click on a session panel (main -> canvas): the same as the island's click, nothing reaches the session
  useEffect(() => api.on((msg) => { if (msg.type === 'focus_session') focusSession(msg.sessionId); }), [api, focusSession]);
  // "Ver sessão" in a task's card
  useEffect(() => {
    const onShow = (e: Event) => focusSession((e as CustomEvent<string>).detail);
    window.addEventListener(SHOW_SESSION, onShow);
    return () => window.removeEventListener(SHOW_SESSION, onShow);
  }, [focusSession]);
  const archiveTask = useCallback((taskId: number) => tasksApi.archive(taskId, true, true), [tasksApi]);
  const unarchiveTask = useCallback((taskId: number) => tasksApi.archive(taskId, false), [tasksApi]);
  const moveTask = useCallback(
    (_taskId: number, members: readonly string[], dx: number, dy: number) => setWins((ws) => moveMembers(ws, members, dx, dy)),
    [],
  );
  /** "Cancelar" (or Escape): the window goes back to where it was before the drag. */
  // The question goes away (nothing to restore) when its session is gone or its window is no longer shown.
  const liveSessionIds = useMemo(() => sessions.map((x) => x.id), [sessions]);
  const askLive = dropAsk !== undefined && dropAskLive(dropAsk.sessionId, wins, liveSessionIds);
  useEffect(() => {
    if (dropAsk === undefined || askLive) return;
    if (dropAskRef.current === dropAsk) dropAskRef.current = undefined;
    setDropAsk((cur) => (cur === dropAsk ? undefined : cur));
  }, [dropAsk, askLive]);
  const cancelDrop = useCallback(() => {
    const a = dropAskRef.current;
    if (a) update(a.sessionId, (w) => ({ ...w, x: a.from.x, y: a.from.y }));
    dropAskRef.current = undefined;
    setDropAsk(undefined);
  }, [update]);
  /** Acts on the ids pinned in the question at drop time (never on where the window or the task list is now). */
  const confirmDrop = useCallback(
    async (a: DropAsk) => {
      if (a.kind === 'link') await tasksApi.link(a.taskId, a.sessionId);
      else await tasksApi.unlink(a.taskId, a.sessionId);
      if (dropAskRef.current === a) dropAskRef.current = undefined;
      setDropAsk((cur) => (cur === a ? undefined : cur));
    },
    [tasksApi],
  );
  const confirm = useMemo(() => brainConfirm(rpc), [rpc]);
  const cancelWait = useMemo(() => bridgeCancel(rpc), [rpc]);
  const openDialog = useCallback((kind: DialogKind) => store.dispatch({ type: 'ui:open_dialog', kind }), [store]);
  const dismissPairedAlert = useCallback(() => store.dispatch({ type: 'ui:dismiss_paired_alert' }), [store]);
  const conv = useMemo(() => conversationActions(rpc), [rpc]);
  const openMemories = useCallback(() => store.dispatch({ type: 'ui:open_dialog', kind: 'memories' }), [store]);
  const openBrain = useCallback(() => store.dispatch({ type: 'ui:open_dialog', kind: 'brain' }), [store]);
  const memory = useMemo(() => memoryActions(rpc), [rpc]);
  const vault = useMemo(() => vaultActions(rpc), [rpc]);
  const dismissAutoSaved = useCallback((proposalId: number) => store.dispatch({ type: 'ui:auto_saved_dismiss', proposalId }), [store]);
  const permission = useMemo(() => permissionActions(rpc, (a) => store.dispatch(a)), [rpc, store]);
  const dispatch = useCallback((a: UiAction) => store.dispatch(a), [store]);
  const proposalTaken = useCallback((sessionId: string) => store.dispatch({ type: 'ui:git_proposal_clear', sessionId }), [store]);
  const voice = useMemo(() => voiceActions(api), [api]);
  const collapse = useCallback(() => api.send({ type: 'island_collapse' }), [api]);
  const modeSystem = useCallback(() => api.send({ type: 'mode_set', mode: 'system' }), [api]);
  const quitApp = useCallback(() => api.send({ type: 'app_quit' }), [api]);
  const live = liveVoice(state.voice);
  // the empty-state text must not show through behind the core / reactor stage (or its amber wait for a click)
  const reactor = reactorState(state.caption.status, { listening: live.listening, speaking: live.speaking, error: live.error !== undefined, waiting: state.bridgeWaits.length > 0 });
  const pendingCards = pendingCardRows(state, Date.now()).count;

  const zoom = useCallback(() => pz.view().zoom, [pz]);
  // after every render: pin maximized windows to the screen (they share the world layer)
  useLayoutEffect(() => pz.relayout());
  const subscribeOutput = store.subscribeOutput;

  const shown = sessions.filter((s) => wins[s.id] && !wins[s.id]!.minimized);
  const minimized = useMemo(
    () => sessions.filter((s) => wins[s.id]?.minimized).map((s) => ({ id: s.id, title: s.title, status: s.status })),
    [sessions, wins],
  );

  const render = (s: (typeof sessions)[number]) => (
    <SessionWindow
      key={s.id}
      session={s}
      win={wins[s.id]!}
      focused={focused === s.id}
      zoom={zoom}
      actions={actions}
      rpc={rpc}
      subscribeOutput={subscribeOutput}
      autonomy={sessionLevel(state, s)}
      {...(sessionMission(state, s.id) ? { mission: sessionMission(state, s.id)! } : {})}
      git={sessionHasGit(s, state.projects)}
      {...(state.gitProposals[s.id] !== undefined ? { proposal: state.gitProposals[s.id] } : {})}
      onProposalTaken={proposalTaken}
    />
  );

  return (
    <div ref={container} className="jc-canvas">
      <div ref={grid} className="jc-grid" />
      {/* One layer for every window (maximized ones included), so toggling maximize never re-mounts xterm. */}
      <div ref={world} className="jc-world">
        {frames.map((f) => {
          const t = state.tasks.find((x) => x.id === f.taskId);
          if (!t) return null;
          return (
            <TaskFrame
              key={`frame-${f.taskId}`}
              frame={f}
              task={t}
              label={projectLabel(t, state.projects)}
              waiting={taskWaiting(t, state, Date.now())}
              zoom={zoom}
              onMove={moveTask}
            />
          );
        })}
        {shown.map(render)}
        {browser && wins[BROWSER_WIN_ID] && (
          <BrowserPane
            win={wins[BROWSER_WIN_ID]}
            focused={focused === BROWSER_WIN_ID}
            zoom={zoom}
            actions={browserActions}
            initialUrl={browser.url}
            goTo={browserGoTo}
            busy={browserStatus.busy}
            confirm={browserStatus.confirm}
            onDecision={browserDecision}
          />
        )}
        {dropAsk && askLive && (
          <DropConfirm
            key={`drop-${dropAsk.seq}`}
            ask={dropAsk}
            taskTitle={state.tasks.find((t) => t.id === dropAsk.taskId)?.title}
            onConfirm={() => confirmDrop(dropAsk)}
            onCancel={cancelDrop}
          />
        )}
      </div>
      <div className="jc-layout">
        <div className="jc-mode" role="group" aria-label="Janelas" data-ui="layout-mode">
          <span aria-hidden="true">Janelas</span>
          <button type="button" title="Janelas organizadas automaticamente, lado a lado" aria-pressed={mode === 'mosaico'} onClick={() => mode !== 'mosaico' && toggleMode()}>
            Mosaico
          </button>
          <button type="button" title="Arraste e redimensione as janelas à vontade" aria-pressed={mode === 'livre'} onClick={() => mode !== 'livre' && toggleMode()}>
            Livre
          </button>
        </div>
        {mode === 'livre' && (
          <button type="button" className="jc-arrange" data-ui="arrange" title="Organizar janelas: arruma todas as janelas lado a lado uma vez; depois você pode movê-las de novo." onClick={arrange}>
            Organizar janelas
          </button>
        )}
      </div>
      <ZoomControls pz={pz} onFit={fitAll} />
      {board && external && (
        <BoardSidebar
          actions={board}
          external={external}
          connected={state.conn === 'open'}
          sessions={state.sessions}
          onOpenSession={openFromList}
          onShowExternal={(externalRef) => store.dispatch({ type: 'ui:open_dialog', kind: 'external', externalRef })}
          onOpenChange={railChanged}
        />
      )}
      {emptyStateVisible({ layoutReady, listed: state.listed, sessions: sessions.length, browser: browser !== undefined, reactor, pendingCards }) && (
        <div className="jc-empty" role="status" data-ui="empty">
          <span className="jc-empty-title">Nenhuma sessão aberta</span>
          <span>Fale com o Jarbas ou aperte Ctrl+J para escrever.</span>
          <span className="jc-empty-actions">
            <button type="button" className="jc-empty-btn is-primary" onClick={() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true }))}>
              Conversar
            </button>
            <button type="button" className="jc-empty-btn" onClick={() => openDialog('new_session')}>
              Nova sessão
            </button>
          </span>
          <span className="jc-empty-keys">Ctrl+J conversar · Ctrl+N nova sessão</span>
        </div>
      )}
      <Island
        state={state}
        api={api}
        minimized={minimized}
        onFocusSession={focusSession}
        onFocusTask={focusTask}
        archiveTask={archiveTask}
        unarchiveTask={unarchiveTask}
        confirm={confirm}
        cancelWait={cancelWait}
        resolveProposal={memory.resolve}
        undoAuto={vault.undoAuto}
        dismissAutoSaved={dismissAutoSaved}
        answerPermission={permission.answerCard}
        answerSuggestion={permission.answerSuggestion}
        openDialog={openDialog}
        dismissPairedAlert={dismissPairedAlert}
        voice={voice}
        onModeSystem={modeSystem}
        onCollapse={collapse}
        onOpenMap={openMap}
        onQuit={quitApp}
      />
      <Dock
        conversation={state.conversation}
        caption={state.caption}
        history={state.history}
        modalOpen={state.dialog !== undefined}
        say={conv.say}
        newConversation={conv.newConversation}
        stop={conv.stop}
        loadOlder={conv.loadOlder}
        search={conv.search}
        deleteConversation={conv.deleteConversation}
        deleteAll={conv.deleteAll}
        openMemories={openMemories}
        openBrain={openBrain}
        {...(state.sendBlock ? { sendBlock: state.sendBlock.detail } : {})}
        dispatch={dispatch}
        listening={live.listening}
        speaking={live.speaking}
        {...(live.heard !== undefined ? { heard: live.heard } : {})}
        {...(live.partial !== undefined ? { partial: live.partial } : {})}
        {...(live.error !== undefined ? { voiceError: live.error } : {})}
        {...(live.notice !== undefined ? { voiceNotice: live.notice } : {})}
        {...(live.level !== undefined ? { level: live.level } : {})}
        onStopSpeaking={voice.stopSpeaking}
        waiting={state.bridgeWaits.length > 0}
        windows={shown.length > 0 || browser !== undefined}
        pending={pendingCards > 0}
      />
    </div>
  );
}
