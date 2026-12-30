import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SessionInfo } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import { IDLE_MINIMIZE_MS } from '../../src/main/windows/policy';
import { DOCK_HEIGHT, type Rect, TILE_GAP, dockBounds, overlaps } from '../../src/main/windows/tiling';
import { AUTONOMY_COOLDOWN_MS } from '../../src/main/bridge';
import type { DockPlacement } from '../../src/main/dock-placement';
import { tagRequest } from '../../src/main/windows/routing';
import { CANVAS_SAVE_MS, CLOSE_ASK_COOLDOWN_MS, DOCK_DEFAULT_WIDTH, type DisplayLike, IDLE_TICK_MS, MAX_PENDING_SESSION_REQUESTS, SHORTCUT_FOCUS_DOCK, type WindowEvent, type WindowLike, WindowManager, type WindowSpec } from '../../src/main/windows/window-manager';
import type { MainToRenderer, RendererToMain } from '../../src/shared/ipc';

let nextId = 1;
/** Creations, shows and always-on-top re-assertions, in order, across every fake window. */
const seq: string[] = [];
class FakeWindow implements WindowLike {
  readonly contentsId = nextId++;
  readonly sent: { channel: string; msg: unknown }[] = [];
  readonly handlers = new Map<WindowEvent, (() => void)[]>();
  closeRequest: (() => void) | undefined;
  url = '';
  title = '';
  bounds: Rect;
  visible = false;
  minimized = false;
  focused = false;
  destroyed = false;
  ignoreMouse = false;
  flashes = 0;
  reloads = 0;
  tops = 0;
  constructor(readonly spec: WindowSpec) {
    this.bounds = spec.bounds ?? { x: 0, y: 0, w: 1400, h: 900 };
    seq.push(`create:${spec.kind}`);
  }
  load(url: string) {
    this.url = url;
    this.fire('loaded');
  }
  shows = 0;
  inactiveShows = 0;
  moveTops = 0;
  focusCalls = 0;
  restoreCalls = 0;
  show() {
    this.visible = true;
    this.shows++;
    seq.push(`show:${this.spec.kind}`);
  }
  /** Like Windows' SW_SHOWNOACTIVATE: visible (a minimized window restored) without taking the focus. */
  showInactive() {
    this.visible = true;
    this.inactiveShows++;
    if (this.minimized) {
      this.minimized = false;
      this.fire('restore');
    }
    seq.push(`show:${this.spec.kind}`);
  }
  moveTop() {
    this.moveTops++;
  }
  keepOnTop() {
    this.tops++;
    seq.push(`top:${this.spec.kind}`);
  }
  hide() {
    this.visible = false;
  }
  focus() {
    this.focusCalls++;
    this.focused = true;
    this.fire('focus');
  }
  minimize() {
    this.minimized = true;
    this.fire('minimize');
  }
  restore() {
    this.restoreCalls++;
    this.minimized = false;
    this.fire('restore');
  }
  maximized = false;
  closeCalls = 0;
  toggleMaximize() {
    this.maximized = !this.maximized;
  }
  close() {
    this.closeCalls++;
  }
  isMinimized = () => this.minimized;
  isMaximized = () => this.maximized;
  getNormalBounds = () => ({ ...this.bounds });
  isVisible = () => this.visible;
  isFocused = () => this.focused;
  isDestroyed = () => this.destroyed;
  /** Every setBounds after creation (the creation bounds alone are not enough for the aura on Windows). */
  readonly boundsSet: Rect[] = [];
  setBounds(r: Rect) {
    this.bounds = { ...r };
    this.boundsSet.push({ ...r });
  }
  getBounds = () => ({ ...this.bounds });
  setIgnoreMouseEvents(on: boolean) {
    this.ignoreMouse = on;
  }
  flashFrame(on: boolean) {
    if (on) this.flashes++;
  }
  setTitle(t: string) {
    this.title = t;
  }
  send(channel: string, msg: unknown) {
    this.sent.push({ channel, msg });
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.fire('closed');
  }
  reload() {
    this.reloads++;
    this.fire('loading');
    this.fire('loaded');
  }
  on(event: WindowEvent, cb: () => void) {
    (this.handlers.get(event) ?? this.handlers.set(event, []).get(event)!).push(cb);
  }
  onCloseRequest(cb: () => void) {
    this.closeRequest = cb;
  }
  fire(event: WindowEvent) {
    for (const cb of this.handlers.get(event) ?? []) cb();
  }
  /** The user drags the window: a new position, then the `moved` event. */
  moveTo(x: number, y: number) {
    this.bounds = { ...this.bounds, x, y };
    this.fire('moved');
  }
}

const D1: DisplayLike = { id: 1, bounds: { x: 0, y: 0, w: 1920, h: 1080 }, workArea: { x: 0, y: 0, w: 1920, h: 1040 } };
const D2: DisplayLike = { id: 2, bounds: { x: 1920, y: 0, w: 1280, h: 720 }, workArea: { x: 1920, y: 0, w: 1280, h: 700 } };

function fakeScreen(displays: DisplayLike[]) {
  const handlers = new Map<string, Set<() => void>>();
  return {
    displays,
    getAllDisplays: () => [...displays],
    getPrimaryDisplay: () => displays[0]!,
    getDisplayMatching: (r: Rect) => displays.find((d) => overlaps(d.workArea, r)) ?? displays[0]!,
    on: (ev: string, cb: () => void) => void (handlers.get(ev) ?? handlers.set(ev, new Set()).get(ev)!).add(cb),
    off: (ev: string, cb: () => void) => void handlers.get(ev)?.delete(cb),
    emit: (ev: string) => {
      for (const cb of handlers.get(ev) ?? []) cb();
    },
    listeners: (ev: string) => handlers.get(ev)?.size ?? 0,
  };
}

const session = (id: string, over: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  nodeId: 'n',
  role: 'worker',
  status: 'running',
  createdAt: Number(id.replace(/\D/g, '')) || 1,
  updatedAt: 1,
  kind: 'pty',
  preset: 'shell',
  projectRoot: 'C:\\p',
  title: `sessão ${id}`,
  ...over,
});
const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg: msg as never });
const update = (s: SessionInfo) => push({ type: 'session_update', session: s });
const event = (sessionId: string, seq: number) => push({ type: 'event', stored: { seq, sessionId, ts: 1, event: { type: 'output', text: 'x' } } });
const confirmation = (sessionId: string) => push({ type: 'brain_request', request: { id: `r-${sessionId}`, action: 'send_to_session', sessionId, summary: 's', createdAt: 1, expiresAt: 2 } });
const voice = (phase: string, mic: string): MainToRenderer => ({ type: 'voice_state', state: { phase, mic, enabled: true, muted: false, engines: { whisper: 'ready', piper: 'ready', wake: 'ready' }, settings: {} as never, items: [], devices: { inputs: [], outputs: [] } } as never });
// real file: URLs of this OS (isRendererUrl compares resolved paths; a bare file:///r/… is not a path on Windows)
const pageOf = (p: string) => pathToFileURL(path.resolve('/r', p)).href;
const URLS = { island: pageOf('island.html'), canvas: pageOf('index.html'), crash: pageOf('crash.html'), dock: pageOf('dock.html'), aura: pageOf('aura.html'), dialogs: pageOf('dialogs.html'), session: (id: string) => `${pageOf('session.html')}?id=${id}` };

type Answer = 'stop' | 'close' | 'cancel';
function setup(o: { displays?: DisplayLike[]; sessions?: SessionInfo[]; ask?: Answer | (() => Promise<Answer>); dockPlacement?: DockPlacement; canvasWindow?: { x: number; y: number; w: number; h: number; maximized: boolean }; closeButton?: (w: WindowLike) => boolean; onMinimize?: boolean } = {}) {
  const dockSaves: DockPlacement[] = [];
  const canvasSaves: { x: number; y: number; w: number; h: number; maximized: boolean }[] = [];
  const windows: FakeWindow[] = [];
  const screen = fakeScreen(o.displays ?? [D1]);
  const shortcuts = { registered: [] as string[], register: vi.fn((a: string, _cb: () => void) => (shortcuts.registered.push(a), true)), unregisterAll: vi.fn(() => void (shortcuts.registered.length = 0)) };
  let now = 1_000_000;
  const ticks: (() => void)[] = [];
  const logs: string[] = [];
  const island = { centers: {} as Record<string, number>, save: vi.fn(), onMinimize: () => o.onMinimize ?? false, onChange: vi.fn() };
  /** What the daemon answers to list_sessions (mutable), whether that call throws, which window kind fails to create once. */
  const daemon = { sessions: o.sessions ?? [], listThrows: false, failCreate: undefined as string | undefined };
  const listSessions = vi.fn(async () => {
    if (daemon.listThrows) throw new Error('not connected');
    return daemon.sessions;
  });
  const stopSession = vi.fn(async (_id: string) => {});
  const askClose = vi.fn(async (_title: string, _parent: WindowLike): Promise<Answer> => (typeof o.ask === 'function' ? o.ask() : (o.ask ?? 'cancel')));
  const onQuitRequest = vi.fn();
  const onLoaded = vi.fn();
  const onWorldWatch = vi.fn();
  const wm = new WindowManager({
    island,
    createWindow: (spec) => {
      if (daemon.failCreate === spec.kind) {
        daemon.failCreate = undefined;
        throw new Error('no window');
      }
      const w = new FakeWindow(spec);
      windows.push(w);
      return w;
    },
    screen,
    shortcuts,
    urls: URLS,
    askClose,
    stopSession,
    listSessions,
    onQuitRequest,
    ...(o.closeButton ? { onCloseButton: o.closeButton } : {}),
    onLoaded,
    onWorldWatch,
    ...(o.dockPlacement ? { dockPlacement: o.dockPlacement } : {}),
    saveDockPlacement: (p) => void dockSaves.push(p),
    ...(o.canvasWindow ? { canvasWindow: o.canvasWindow } : {}),
    saveCanvasWindow: (s) => void canvasSaves.push(s),
    now: () => now,
    setInterval: (fn) => {
      ticks.push(fn);
      return () => void ticks.splice(ticks.indexOf(fn), 1);
    },
    log: (m) => logs.push(m),
  });
  const live = (kind?: string) => windows.filter((w) => !w.destroyed && (kind === undefined || w.spec.kind === kind));
  const byUrl = (part: string) => windows.find((w) => !w.destroyed && w.url.includes(part));
  const sentTo = (w: FakeWindow, type: string) => w.sent.filter((s) => (s.msg as { type: string }).type === type);
  return { island, dockSaves, canvasSaves, wm, windows, live, byUrl, sentTo, screen, shortcuts, daemon, listSessions, stopSession, askClose, onQuitRequest, onLoaded, onWorldWatch, logs, ticks, advance: (ms: number) => void (now += ms), now: () => now };
}

describe('WindowManager: who is looking at "Mundo agora"', () => {
  it('only the canvas and the dock report it; a reload or a closed window stops looking', async () => {
    const t = setup();
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    t.onWorldWatch.mockClear();
    t.wm.onWindows({ type: 'world_watch', on: true }, dock.contentsId);
    expect(t.onWorldWatch.mock.calls).toEqual([['dock', true]]);
    for (const other of t.live().filter((w) => w !== dock)) t.wm.onWindows({ type: 'world_watch', on: true }, other.contentsId);
    expect(t.onWorldWatch).toHaveBeenCalledTimes(1);
    dock.reload();
    expect(t.onWorldWatch).toHaveBeenLastCalledWith('dock', false);
    t.wm.onWindows({ type: 'world_watch', on: true }, dock.contentsId);
    dock.destroy();
    expect(t.onWorldWatch).toHaveBeenLastCalledWith('dock', false);
  });
});

describe('WindowManager: modes (spec §1: runtime switch, no relaunch)', () => {
  it('canvas: one canvas window, no shortcut; onLoaded reports it', async () => {
    const t = setup();
    await t.wm.start('canvas');
    expect(t.wm.mode).toBe('canvas');
    expect(t.live().map((w) => w.spec.kind)).toEqual(['canvas']);
    expect(t.live()[0]!.url).toBe(URLS.canvas);
    expect(t.shortcuts.register).not.toHaveBeenCalled();
    expect(t.onLoaded).toHaveBeenCalledWith('canvas', t.live()[0]);
  });

  it('system: the dock at the top of the primary display, one hidden click-through aura per display, a hidden dialogs child of the dock, one tiled window per live worker session, the global shortcut', async () => {
    const t = setup({ displays: [D1, D2], sessions: [session('s1'), session('s2'), session('s3', { status: 'done' }), session('b', { role: 'brain' })] });
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    expect(dock.bounds).toEqual(dockBounds(D1.workArea, DOCK_DEFAULT_WIDTH));
    expect(dock.visible).toBe(true);
    const auras = t.live('aura');
    expect(auras.map((a) => a.bounds)).toEqual([D1.bounds, D2.bounds]);
    expect(auras.every((a) => !a.visible && a.ignoreMouse)).toBe(true);
    const dialogs = t.byUrl('dialogs.html')!;
    expect(dialogs.spec.parent).toBe(dock);
    expect(dialogs.visible).toBe(false);
    const sessions = t.live('session');
    // only live workers: the finished session (history) and the brain's own session have none (H1)
    expect(sessions.map((w) => w.spec.sessionId)).toEqual(['s1', 's2']);
    expect(sessions.map((w) => w.title)).toEqual(['sessão s1', 'sessão s2']);
    expect(sessions[0]!.url).toBe(URLS.session('s1'));
    // 2 windows → halves under the dock strip, inside the dock display's work area
    for (const w of sessions) {
      expect(w.bounds.y).toBeGreaterThanOrEqual(DOCK_HEIGHT + TILE_GAP);
      expect(w.bounds.x + w.bounds.w).toBeLessThanOrEqual(D1.workArea.w);
      expect(w.visible).toBe(true);
    }
    expect(overlaps(sessions[0]!.bounds, sessions[1]!.bounds)).toBe(false);
    expect(t.shortcuts.registered).toEqual([SHORTCUT_FOCUS_DOCK]);
    expect(t.listSessions).toHaveBeenCalledTimes(1);
  });

  it('switching system → canvas destroys every system window, unregisters the shortcut and brings the canvas back; sessions are never stopped', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('system');
    await t.wm.setMode('canvas');
    expect(t.live().map((w) => w.spec.kind)).toEqual(['canvas']);
    expect(t.shortcuts.unregisterAll).toHaveBeenCalled();
    expect(t.stopSession).not.toHaveBeenCalled();
    await t.wm.setMode('system');
    expect(t.live().map((w) => w.spec.kind).sort()).toEqual(['aura', 'dialogs', 'dock', 'session']);
  });

  it('setMode is serialized: two quick switches end in the last mode with exactly its windows (Review Focus 5)', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('canvas');
    const a = t.wm.setMode('system');
    const b = t.wm.setMode('canvas');
    await Promise.all([a, b]);
    expect(t.wm.mode).toBe('canvas');
    expect(t.live().map((w) => w.spec.kind)).toEqual(['canvas']);
    expect(t.shortcuts.registered).toEqual([]);
    await t.wm.setMode('canvas');
    expect(t.live()).toHaveLength(1);
  });

  it('close(): every window destroyed, the shortcut unregistered, the display listeners and the idle tick gone', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('system');
    expect(t.ticks).toHaveLength(1);
    t.wm.close();
    expect(t.live()).toHaveLength(0);
    expect(t.shortcuts.unregisterAll).toHaveBeenCalled();
    expect(t.screen.listeners('display-added') + t.screen.listeners('display-removed') + t.screen.listeners('display-metrics-changed')).toBe(0);
    expect(t.ticks).toHaveLength(0);
    await t.wm.setMode('canvas');
    expect(t.live()).toHaveLength(0);
  });
});

describe('WindowManager: fan-out and responses', () => {
  it('responses go only to the window that asked (same renderer id in two windows), never fanned out (Review Focus 1)', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    const sw = t.byUrl('session.html?id=s1')!;
    // a session window's answers are only for requests the gate let through (fail-closed tracking)
    expect(t.wm.admits(t.wm.identify(sw.contentsId, URLS.session('s1'), true)!, { type: 'request', id: 'ui:1', req: { type: 'get_autonomy' } } as RendererToMain, sw.contentsId)).toBe(true);
    expect(t.wm.emit({ type: 'response', id: `w${dock.contentsId}:ui:1`, ok: true, result: 'd' })).toBe(true);
    expect(t.wm.emit({ type: 'response', id: `w${sw.contentsId}:ui:1`, ok: true, result: 's' })).toBe(true);
    expect(t.sentTo(dock, 'response')).toEqual([{ channel: 'jarbas:m2r', msg: { type: 'response', id: 'ui:1', ok: true, result: 'd' } }]);
    expect(t.sentTo(sw, 'response')).toEqual([{ channel: 'jarbas:m2r', msg: { type: 'response', id: 'ui:1', ok: true, result: 's' } }]);
    expect(t.wm.emit({ type: 'response', id: 'ui:1', ok: true })).toBe(false);
    expect(t.wm.emit({ type: 'response', id: 'w99999:ui:1', ok: true })).toBe(false);
    expect(t.logs.filter((l) => l.includes('response')).length).toBe(2);
  });

  it('m1: a session window\'s list_sessions answer keeps only its own session (registry id), without initialPrompt; the dock\'s answer and other session-window answers are unchanged', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    const sw = t.byUrl('session.html?id=s1')!;
    const dock = t.byUrl('dock.html')!;
    const who = t.wm.identify(sw.contentsId, URLS.session('s1'), true)!;
    const full = [session('s1', { initialPrompt: 'segredo 1' }), session('s2', { initialPrompt: 'segredo 2', title: 'outra' })];
    // the page asks for its list (and its autonomy); main answers through the Bridge, tagged with the window
    expect(t.wm.admits(who, { type: 'request', id: 'state:1', req: { type: 'list_sessions' } } as RendererToMain, sw.contentsId)).toBe(true);
    expect(t.wm.admits(who, { type: 'request', id: 'state:2', req: { type: 'get_autonomy' } } as RendererToMain, sw.contentsId)).toBe(true);
    expect(t.wm.emit({ type: 'response', id: `w${sw.contentsId}:state:1`, ok: true, result: full })).toBe(true);
    const autonomy = { global: 'perguntar', projects: {} };
    t.wm.emit({ type: 'response', id: `w${sw.contentsId}:state:2`, ok: true, result: autonomy });
    const { initialPrompt: _drop, ...own } = full[0]!;
    expect(t.sentTo(sw, 'response').map((s) => s.msg)).toEqual([
      { type: 'response', id: 'state:1', ok: true, result: [own] },
      { type: 'response', id: 'state:2', ok: true, result: autonomy },
    ]);
    expect(JSON.stringify(t.sentTo(sw, 'response'))).not.toContain('segredo');
    // an error answer passes as is; the same id answered twice is not filtered again (nothing pending)
    expect(t.wm.admits(who, { type: 'request', id: 'state:3', req: { type: 'list_sessions' } } as RendererToMain, sw.contentsId)).toBe(true);
    t.wm.emit({ type: 'response', id: `w${sw.contentsId}:state:3`, ok: false, error: 'falhou' });
    expect(t.sentTo(sw, 'response').at(-1)!.msg).toEqual({ type: 'response', id: 'state:3', ok: false, error: 'falhou' });
    // the dock gets the full list
    const dw = t.wm.identify(dock.contentsId, URLS.dock, true)!;
    expect(t.wm.admits(dw, { type: 'request', id: 'state:1', req: { type: 'list_sessions' } } as RendererToMain, dock.contentsId)).toBe(true);
    t.wm.emit({ type: 'response', id: `w${dock.contentsId}:state:1`, ok: true, result: full });
    expect(t.sentTo(dock, 'response').map((s) => s.msg)).toEqual([{ type: 'response', id: 'state:1', ok: true, result: full }]);
  });

  it('the dock may send only its own requests: anything else is refused with an answer', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    const who = t.wm.identify(dock.contentsId, URLS.dock, true)!;
    expect(t.wm.admits(who, { type: 'request', id: 'ui:1', req: { type: 'brain_confirm', requestId: 'r1', approve: false } } as RendererToMain, dock.contentsId)).toBe(true);
    expect(t.wm.admits(who, { type: 'request', id: 'ui:2', req: { type: 'send_keys', sessionId: 's1', data: 'x' } } as RendererToMain, dock.contentsId)).toBe(false);
    expect(t.sentTo(dock, 'response').map((s) => s.msg)).toEqual([{ type: 'response', id: 'ui:2', ok: false, error: expect.any(String) }]);
  });

  describe('m1 round 2: the session-window response filter fails closed', () => {
    async function sessionSetup() {
      const t = setup({ sessions: [session('s1'), session('s2')] });
      await t.wm.start('system');
      const sw = t.byUrl('session.html?id=s1')!;
      const who = t.wm.identify(sw.contentsId, URLS.session('s1'), true)!;
      const ask = (id: string, req: unknown) => t.wm.admits(who, { type: 'request', id, req } as RendererToMain, sw.contentsId);
      const full = [session('s1', { initialPrompt: 'segredo 1' }), session('s2', { initialPrompt: 'segredo 2' })];
      const answer = (id: string, result: unknown = full) => t.wm.emit({ type: 'response', id: `w${sw.contentsId}:${id}`, ok: true, result });
      const lists = () => t.sentTo(sw, 'response').map((s) => s.msg as { ok: boolean; result?: unknown }).filter((m) => m.ok && Array.isArray(m.result));
      return { t, sw, ask, answer, lists };
    }
    const onlyOwn = (r: unknown) => expect((r as SessionInfo[]).map((s) => s.id)).toEqual(['s1']);

    it('a duplicate pending id (list_sessions twice) is refused; every list that reaches the page is filtered', async () => {
      const { t, sw, ask, answer, lists } = await sessionSetup();
      expect(ask('a', { type: 'list_sessions' })).toBe(true);
      expect(ask('a', { type: 'list_sessions' })).toBe(false);
      expect(t.sentTo(sw, 'response').at(-1)!.msg).toMatchObject({ type: 'response', id: 'a', ok: false });
      answer('a');
      expect(answer('a')).toBe(false); // the second answer is untracked now: dropped
      expect(lists()).toHaveLength(1);
      for (const m of lists()) onlyOwn(m.result);
      expect(JSON.stringify(t.sentTo(sw, 'response'))).not.toContain('segredo');
    });

    it('a duplicate pending id of another type (list_sessions + get_autonomy) is refused', async () => {
      const { ask } = await sessionSetup();
      expect(ask('a', { type: 'list_sessions' })).toBe(true);
      expect(ask('a', { type: 'get_autonomy' })).toBe(false);
      expect(ask('b', { type: 'get_autonomy' })).toBe(true);
      expect(ask('b', { type: 'list_sessions' })).toBe(false);
    });

    it('at the cap new requests are refused, nothing is evicted, the earliest list is still filtered', async () => {
      const { t, ask, answer, lists } = await sessionSetup();
      expect(ask('first', { type: 'list_sessions' })).toBe(true);
      for (let i = 1; i < MAX_PENDING_SESSION_REQUESTS; i++) expect(ask(`k${i}`, { type: 'get_autonomy' })).toBe(true);
      expect(t.wm.pendingSessionRequests()).toBe(MAX_PENDING_SESSION_REQUESTS);
      expect(ask('over', { type: 'list_sessions' })).toBe(false);
      expect(t.wm.pendingSessionRequests()).toBe(MAX_PENDING_SESSION_REQUESTS);
      expect(answer('first')).toBe(true);
      expect(lists()).toHaveLength(1);
      onlyOwn(lists()[0]!.result);
      expect(answer('over')).toBe(false);
    });

    it('an untracked response to a session window is dropped with a log naming no content', async () => {
      const { t, sw, answer } = await sessionSetup();
      expect(answer('never-asked')).toBe(false);
      expect(t.sentTo(sw, 'response')).toEqual([]);
      expect(t.logs.some((l) => l.includes('untracked'))).toBe(true);
      expect(t.logs.some((l) => l.includes('segredo') || l.includes('never-asked'))).toBe(false);
    });

    it('a destroyed window takes its pending entries with it', async () => {
      const { t, sw, ask } = await sessionSetup();
      ask('a', { type: 'list_sessions' });
      ask('b', { type: 'get_autonomy' });
      expect(t.wm.pendingSessionRequests()).toBe(2);
      sw.destroy();
      expect(t.wm.pendingSessionRequests()).toBe(0);
    });

    it('dock, dialogs and canvas answers are untracked and unchanged', async () => {
      const { t } = await sessionSetup();
      const dock = t.byUrl('dock.html')!;
      const dl = t.byUrl('dialogs.html')!;
      const full = [session('s1', { initialPrompt: 'p' }), session('s2')];
      expect(t.wm.emit({ type: 'response', id: `w${dock.contentsId}:x`, ok: true, result: full })).toBe(true);
      expect(t.wm.emit({ type: 'response', id: `w${dl.contentsId}:x`, ok: true, result: full })).toBe(true);
      expect(t.sentTo(dock, 'response').map((s) => s.msg)).toEqual([{ type: 'response', id: 'x', ok: true, result: full }]);
      expect(t.sentTo(dl, 'response').map((s) => s.msg)).toEqual([{ type: 'response', id: 'x', ok: true, result: full }]);
      await t.wm.setMode('canvas');
      const c = t.byUrl('index.html')!;
      expect(t.wm.emit({ type: 'response', id: `w${c.contentsId}:x`, ok: true, result: full })).toBe(true);
      expect(t.sentTo(c, 'response').map((s) => s.msg)).toEqual([{ type: 'response', id: 'x', ok: true, result: full }]);
      expect(t.wm.pendingSessionRequests()).toBe(0);
    });
  });

  it('conn reaches dock, dialogs and sessions, never the aura; output snapshots and events only their own session window; layout only the canvas', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    t.wm.emit({ type: 'conn', state: 'open' });
    t.wm.emit({ type: 'output:snapshot', sessionId: 's1', seq: 3, text: 'hi' });
    t.wm.emit(event('s2', 9));
    t.wm.emit({ type: 'layout', layout: { version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} } });
    const s1 = t.byUrl('session.html?id=s1')!;
    const s2 = t.byUrl('session.html?id=s2')!;
    expect(t.sentTo(t.byUrl('dock.html')!, 'conn')).toHaveLength(1);
    expect(t.sentTo(t.byUrl('dialogs.html')!, 'conn')).toHaveLength(1);
    expect(t.sentTo(s1, 'conn')).toHaveLength(1);
    expect(t.live('aura').every((a) => a.sent.length === 0)).toBe(true);
    expect(t.sentTo(s1, 'output:snapshot')).toHaveLength(1);
    expect(t.sentTo(s2, 'output:snapshot')).toHaveLength(0);
    expect(t.sentTo(s2, 'push')).toHaveLength(1);
    expect(t.sentTo(s1, 'push')).toHaveLength(0);
    expect(t.live().some((w) => t.sentTo(w, 'layout').length > 0)).toBe(false);
    await t.wm.setMode('canvas');
    t.wm.emit({ type: 'layout', layout: { version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} } });
    expect(t.sentTo(t.byUrl('index.html')!, 'layout')).toHaveLength(1);
  });

  it('voice_state: the dock gets it; the auras get only aura_state {phase, mic} on their own channel, shown when watching/listening, hidden when off or muted; a late-loading aura gets the last state', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('system');
    t.wm.emit(voice('sleeping', 'watching'));
    const auras = t.live('aura');
    expect(auras.every((a) => a.visible)).toBe(true);
    expect(auras[0]!.sent.at(-1)).toEqual({ channel: 'jarbas:aura:m2a', msg: { type: 'aura_state', phase: 'sleeping', mic: 'watching' } });
    expect(auras[0]!.sent.every((s) => s.channel === 'jarbas:aura:m2a')).toBe(true);
    expect(t.sentTo(t.byUrl('dock.html')!, 'voice_state')).toHaveLength(1);
    t.wm.emit(voice('sleeping', 'off'));
    expect(auras.every((a) => !a.visible)).toBe(true);
    t.wm.emit(voice('listening', 'listening'));
    expect(auras.every((a) => a.visible)).toBe(true);
    // a display appears: the new aura is created, loads, and receives the last state right away
    t.screen.displays.push({ id: 3, bounds: { x: -1000, y: 0, w: 1000, h: 800 }, workArea: { x: -1000, y: 0, w: 1000, h: 760 } });
    t.screen.emit('display-added');
    const fresh = t.live('aura').find((a) => a.bounds.x === -1000)!;
    expect(fresh.sent.at(-1)).toEqual({ channel: 'jarbas:aura:m2a', msg: { type: 'aura_state', phase: 'listening', mic: 'listening' } });
    expect(fresh.visible).toBe(true);
  });
});

describe('WindowManager: session windows (spec §2)', () => {
  it('a new worker session opens a window and re-tiles (1 → centred, 2 → halves); a terminal status keeps the window; a list without it closes it', async () => {
    const t = setup();
    await t.wm.start('system');
    t.wm.emit(update(session('s1')));
    const w1 = t.byUrl('session.html?id=s1')!;
    expect(w1.bounds.w).toBe(Math.floor(D1.workArea.w * 0.8));
    t.wm.emit(update(session('s2')));
    const w2 = t.byUrl('session.html?id=s2')!;
    expect(w1.bounds.w).toBe(w2.bounds.w);
    expect(w2.bounds.x).toBe(w1.bounds.x + w1.bounds.w + TILE_GAP);
    expect(overlaps(w1.bounds, w2.bounds)).toBe(false);
    t.wm.emit(update(session('s1', { status: 'done', title: 'acabou' })));
    expect(w1.destroyed).toBe(false);
    expect(w1.title).toBe('acabou');
    t.wm.onSessionsListed([session('s2')]);
    expect(w1.destroyed).toBe(true);
    expect(t.live('session').map((w) => w.spec.sessionId)).toEqual(['s2']);
    expect(w2.bounds.w).toBe(Math.floor(D1.workArea.w * 0.8));
  });

  it('the title is sanitized (escape sequences, controls and bidi marks dropped, bounded) before it reaches the native bar', async () => {
    const t = setup();
    await t.wm.start('system');
    t.wm.emit(update(session('s1', { title: 'a\u001b[31mb\u202ec' + 'x'.repeat(500) })));
    const w = t.byUrl('session.html?id=s1')!;
    // the shared sanitizer drops the whole CSI sequence (ESC[31m), not just the ESC
    expect(w.title.startsWith('abcx')).toBe(true);
    expect(w.title.length).toBeLessThanOrEqual(200);
    expect(w.title).not.toMatch(/[\u0000-\u001f\u202e]/);
  });

  it('closing asks "Parar a sessão ou só fechar a janela?": "close" dismisses (no window on later updates; a confirmation reopens it with a flash) (Review Focus 2)', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')], ask: 'close' });
    await t.wm.start('system');
    const w1 = t.byUrl('session.html?id=s1')!;
    w1.closeRequest!();
    await vi.waitFor(() => expect(w1.destroyed).toBe(true));
    expect(t.askClose).toHaveBeenCalledWith('sessão s1', w1);
    expect(t.stopSession).not.toHaveBeenCalled();
    expect(t.byUrl('session.html?id=s2')!.bounds.w).toBe(Math.floor(D1.workArea.w * 0.8)); // re-tiled for one
    t.wm.emit(update(session('s1', { status: 'waiting_user' })));
    t.wm.onSessionsListed([session('s1'), session('s2')]);
    expect(t.byUrl('session.html?id=s1')).toBeUndefined();
    t.wm.emit(push({ type: 'brain_request', request: { id: 'r1', action: 'send_to_session', sessionId: 's1', summary: 's', createdAt: 1, expiresAt: 2 } }));
    const back = t.byUrl('session.html?id=s1')!;
    // final review M1: reopened on screen and flashing, never activated (the keyboard stays where the user is typing)
    expect(back.visible && !back.focused).toBe(true);
    expect(back.shows).toBe(0);
    expect(back.focusCalls).toBe(0);
    expect(back.flashes).toBe(1);
  });

  it('"stop" stops the session through the daemon and closes the window; "cancel" keeps it; a finished session closes without asking', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')], ask: 'stop' });
    await t.wm.start('system');
    const w1 = t.byUrl('session.html?id=s1')!;
    w1.closeRequest!();
    await vi.waitFor(() => expect(w1.destroyed).toBe(true));
    expect(t.stopSession).toHaveBeenCalledWith('s1');
    const w2 = t.byUrl('session.html?id=s2')!;
    t.wm.emit(update(session('s2', { status: 'stopped' }))); // finished while open: the window stays until closed
    expect(w2.destroyed).toBe(false);
    w2.closeRequest!();
    expect(w2.destroyed).toBe(true);
    expect(t.askClose).toHaveBeenCalledTimes(1);
    const u = setup({ sessions: [session('s1')], ask: 'cancel' });
    await u.wm.start('system');
    const uw = u.byUrl('session.html?id=s1')!;
    uw.closeRequest!();
    uw.closeRequest!(); // while the first question is open: ignored
    await vi.waitFor(() => expect(u.askClose).toHaveBeenCalledTimes(1));
    expect(uw.destroyed).toBe(false);
  });

  it('a confirmation brings a minimized window up (not activated) with a flash; a spoken text naming a session brings it to the front and focuses it without one; the dock may focus one too', async () => {
    const t = setup({ sessions: [session('s1', { title: 'front build' }), session('s2', { title: 'api' })] });
    await t.wm.start('system');
    const w1 = t.byUrl('session.html?id=s1')!;
    const w2 = t.byUrl('session.html?id=s2')!;
    w1.minimize();
    t.wm.emit(push({ type: 'brain_request', request: { id: 'r1', action: 'send_to_session', sessionId: 's1', summary: 's', createdAt: 1, expiresAt: 2 } }));
    expect(w1.minimized).toBe(false);
    expect(w1.focused).toBe(false);
    expect(w1.restoreCalls).toBe(0);
    expect(w1.flashes).toBe(1);
    t.wm.emit({ type: 'voice_utterance', ref: 'r', text: 'manda pro API um pnpm test' });
    expect(w2.focused).toBe(true);
    expect(w2.flashes).toBe(0);
    w2.focused = false;
    t.wm.onWindows({ type: 'session_focus', sessionId: 's2' }, t.byUrl('dock.html')!.contentsId);
    expect(w2.focused).toBe(true);
    // "Ver sessão" in a task's card; a session window may not raise another
    w2.focused = false;
    t.wm.onWindows({ type: 'session_focus', sessionId: 's2' }, t.byUrl('session.html?id=s1')!.contentsId);
    expect(w2.focused).toBe(false);
    t.wm.onWindows({ type: 'session_focus', sessionId: 's2' }, t.byUrl('dialogs.html')!.contentsId);
    expect(w2.focused).toBe(true);
  });

  it('a window idle for 10 min is minimized on the tick; output keeps it; a restore resets the clock', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    const w1 = t.byUrl('session.html?id=s1')!;
    const w2 = t.byUrl('session.html?id=s2')!;
    t.advance(IDLE_MINIMIZE_MS - IDLE_TICK_MS);
    t.wm.emit(event('s2', 1));
    t.advance(IDLE_TICK_MS);
    t.ticks[0]!();
    expect(w1.minimized).toBe(true);
    expect(w2.minimized).toBe(false);
    w1.restore();
    t.advance(IDLE_MINIMIZE_MS - 1);
    t.ticks[0]!();
    expect(w1.minimized).toBe(false);
    t.advance(1);
    t.ticks[0]!();
    expect(w1.minimized).toBe(true);
  });

  it('focus counts as activity: a window the user is reading is never idle-minimized (Task 2 review)', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    const w1 = t.byUrl('session.html?id=s1')!;
    const w2 = t.byUrl('session.html?id=s2')!;
    t.advance(IDLE_MINIMIZE_MS - IDLE_TICK_MS);
    w1.focus(); // the user clicks into s1
    t.advance(IDLE_TICK_MS);
    t.ticks[0]!();
    expect(w1.minimized).toBe(false);
    expect(w2.minimized).toBe(true);
  });

  it('outside the system mode a confirmation or a spoken title neither opens a window nor clears a dismissal (Task 2 review)', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')], ask: 'close' });
    await t.wm.start('system');
    const w1 = t.byUrl('session.html?id=s1')!;
    w1.closeRequest!();
    await vi.waitFor(() => expect(w1.destroyed).toBe(true));
    await t.wm.setMode('canvas');
    t.wm.emit(confirmation('s1'));
    t.wm.emit({ type: 'voice_utterance', ref: 'r', text: 'abre a sessão s1' });
    expect(t.live('session')).toHaveLength(0);
    await t.wm.setMode('system');
    // the dismissal survived the canvas: s1 stays closed, s2 is back
    expect(t.live('session').map((w) => w.spec.sessionId)).toEqual(['s2']);
    // back in the system mode, a confirmation still reopens it
    t.wm.emit(confirmation('s1'));
    const back = t.byUrl('session.html?id=s1')!;
    expect(back.visible && !back.focused).toBe(true);
    expect(back.flashes).toBe(1);
  });

  it('the policy forgets windows destroyed by a mode switch and sessions gone from the daemon list (no tick against a dead window) (Task 2 review)', async () => {
    const t = setup({ sessions: [session('s1'), session('s2'), session('s3')], ask: 'close' });
    await t.wm.start('system');
    expect([...t.wm.trackedSessions()].sort()).toEqual(['s1', 's2', 's3']);
    // s3 dismissed: tracked (as dismissed) while the daemon lists it
    const w3 = t.byUrl('session.html?id=s3')!;
    w3.closeRequest!();
    await vi.waitFor(() => expect(w3.destroyed).toBe(true));
    // a list without s2: its window and its policy entry go
    t.wm.onSessionsListed([session('s1'), session('s3')]);
    expect([...t.wm.trackedSessions()].sort()).toEqual(['s1', 's3']);
    // a mode switch destroys the remaining windows: only the dismissal stays
    await t.wm.setMode('canvas');
    expect(t.wm.trackedSessions()).toEqual(['s3']);
    // the daemon stops listing s3: the dismissal goes too
    t.wm.onSessionsListed([session('s1')]);
    expect(t.wm.trackedSessions()).toEqual([]);
    // ticks in canvas mode touch nothing
    t.advance(IDLE_MINIMIZE_MS);
    t.ticks[0]!();
    expect(t.live().map((w) => w.spec.kind)).toEqual(['canvas']);
    expect(t.live()[0]!.minimized).toBe(false);
  });

  it('whoami answers only from the registry and only for a session the daemon still lists (Review Focus 3)', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    const w1 = t.byUrl('session.html?id=s1')!;
    t.wm.onWindows({ type: 'session:whoami' }, w1.contentsId);
    expect(t.sentTo(w1, 'session_id')).toEqual([{ channel: 'jarbas:m2r', msg: { type: 'session_id', sessionId: 's1' } }]);
    // the dock asking → nothing
    t.wm.onWindows({ type: 'session:whoami' }, t.byUrl('dock.html')!.contentsId);
    expect(t.live().flatMap((w) => t.sentTo(w, 'session_id'))).toHaveLength(1);
    // s2 left the daemon's list between the list and the page's question: no answer, the window is closed
    const w2 = t.byUrl('session.html?id=s2')!;
    t.wm.onSessionsListed([session('s1')]);
    expect(w2.destroyed).toBe(true);
    const u = setup({ sessions: [session('s3')] });
    await u.wm.start('system');
    const w3 = u.byUrl('session.html?id=s3')!;
    // the registry says s3, but the daemon's map is emptied by a list without it before whoami arrives
    u.wm.onSessionsListed([]);
    expect(w3.destroyed).toBe(true);
    u.wm.onWindows({ type: 'session:whoami' }, w3.contentsId);
    expect(u.sentTo(w3, 'session_id')).toHaveLength(0);
  });
});

describe('WindowManager: dock, dialogs, displays, senders', () => {
  it('frame_control: only the canvas window may minimize, maximize/restore or close itself', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('canvas');
    const canvas = t.byUrl('index.html')!;
    t.wm.onWindows({ type: 'frame_control', action: 'minimize' }, canvas.contentsId);
    expect(canvas.minimized).toBe(true);
    t.wm.onWindows({ type: 'frame_control', action: 'toggle_maximize' }, canvas.contentsId);
    expect(canvas.maximized).toBe(true);
    t.wm.onWindows({ type: 'frame_control', action: 'toggle_maximize' }, canvas.contentsId);
    expect(canvas.maximized).toBe(false);
    t.wm.onWindows({ type: 'frame_control', action: 'close' }, canvas.contentsId);
    expect(canvas.closeCalls).toBe(1);
    // another kind of window never gets it
    await t.wm.setMode('system');
    const dock = t.byUrl('dock.html')!;
    t.wm.onWindows({ type: 'frame_control', action: 'minimize' }, dock.contentsId);
    t.wm.onWindows({ type: 'frame_control', action: 'close' }, dock.contentsId);
    expect(dock.minimized).toBe(false);
    expect(dock.closeCalls).toBe(0);
    expect(t.wm.accepts('canvas', 'frame_control')).toBe(true);
    for (const k of ['dock', 'aura', 'session', 'dialogs'] as const) expect(t.wm.accepts(k, 'frame_control'), k).toBe(false);
  });

  it('frame_control close: the page X goes to onCloseButton first (hidden to the tray); when it declines, the window closes as before', async () => {
    let hide = true;
    const t = setup({ closeButton: (w) => (hide ? (w.hide(), true) : false) });
    await t.wm.start('canvas');
    const canvas = t.byUrl('index.html')!;
    t.wm.onWindows({ type: 'frame_control', action: 'close' }, canvas.contentsId);
    expect(canvas.closeCalls).toBe(0);
    expect(canvas.visible).toBe(false);
    hide = false;
    t.wm.onWindows({ type: 'frame_control', action: 'close' }, canvas.contentsId);
    expect(canvas.closeCalls).toBe(1);
  });

  it('app_quit ("Sair do Jarbas"): the canvas and the dock quit the app; no other window may send it', async () => {
    const t = setup();
    await t.wm.start('canvas');
    t.wm.onWindows({ type: 'app_quit' }, t.byUrl('index.html')!.contentsId);
    expect(t.onQuitRequest).toHaveBeenCalledTimes(1);
    await t.wm.setMode('system');
    t.wm.onWindows({ type: 'app_quit' }, t.byUrl('dock.html')!.contentsId);
    expect(t.onQuitRequest).toHaveBeenCalledTimes(2);
    t.wm.onWindows({ type: 'app_quit' }, t.byUrl('dialogs.html')!.contentsId);
    expect(t.onQuitRequest).toHaveBeenCalledTimes(2);
    expect(t.wm.accepts('canvas', 'app_quit') && t.wm.accepts('dock', 'app_quit')).toBe(true);
    for (const k of ['aura', 'session', 'dialogs'] as const) expect(t.wm.accepts(k, 'app_quit'), k).toBe(false);
  });

  it('dock_resize re-centres the dock with the new size; dialog_open forwards to the dialogs window; dialog_visible shows it under the dock and hides it', async () => {
    const t = setup();
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    const dialogs = t.byUrl('dialogs.html')!;
    t.wm.onWindows({ type: 'dock_resize', width: 1000, height: 120 }, dock.contentsId);
    expect(dock.bounds).toEqual(dockBounds(D1.workArea, 1000, 120));
    t.wm.onWindows({ type: 'dialog_open', kind: 'tasks' }, dock.contentsId);
    expect(t.sentTo(dialogs, 'open_dialog')).toEqual([{ channel: 'jarbas:m2r', msg: { type: 'open_dialog', kind: 'tasks' } }]);
    t.wm.onWindows({ type: 'dialog_open', kind: 'voice' }, dialogs.contentsId); // only the dock may
    expect(t.sentTo(dialogs, 'open_dialog')).toHaveLength(1);
    t.wm.onWindows({ type: 'dialog_open', kind: 'voice', tab: 'camera' }, dock.contentsId);
    expect(t.sentTo(dialogs, 'open_dialog')[1]!.msg).toEqual({ type: 'open_dialog', kind: 'voice', tab: 'camera' });
    t.wm.onWindows({ type: 'dialog_visible', open: true }, dialogs.contentsId);
    expect(dialogs.visible && dialogs.focused).toBe(true);
    expect(dialogs.bounds.y).toBe(D1.workArea.y + DOCK_HEIGHT + TILE_GAP);
    expect(dialogs.bounds.x + dialogs.bounds.w / 2).toBeCloseTo(D1.workArea.x + D1.workArea.w / 2, -1);
    dock.focused = false;
    t.wm.onWindows({ type: 'dialog_visible', open: false }, dialogs.contentsId);
    expect(dialogs.visible).toBe(false);
    // the dialogs window had the focus: it goes back to the dock
    expect(dock.focused).toBe(true);
  });

  it('the X on the dialogs window only tells the page (close_dialog), never hides it; only the page\'s dialog_visible false hides it; focus returns to the dock only when the dialogs window had it', async () => {
    const t = setup();
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    const dialogs = t.byUrl('dialogs.html')!;
    t.wm.onWindows({ type: 'dialog_visible', open: true }, dialogs.contentsId);
    expect(dialogs.visible).toBe(true);
    dialogs.closeRequest!();
    expect(dialogs.visible).toBe(true);
    expect(dialogs.destroyed).toBe(false);
    expect(t.sentTo(dialogs, 'close_dialog')).toHaveLength(1);
    // the page kept a modal (pairing, a busy assistant): it re-reports open, the window stays shown
    t.wm.onWindows({ type: 'dialog_visible', open: true }, dialogs.contentsId);
    expect(dialogs.visible).toBe(true);
    // the user moved to another window meanwhile: hiding does not steal the focus for the dock
    dialogs.focused = false;
    dock.focused = false;
    t.wm.onWindows({ type: 'dialog_visible', open: false }, dialogs.contentsId);
    expect(dialogs.visible).toBe(false);
    expect(dock.focused).toBe(false);
    // a mode switch still destroys it
    await t.wm.setMode('canvas');
    expect(dialogs.destroyed).toBe(true);
  });

  it('the dock dragged to another display moves the tiling there; display-removed: windows off every display go back to the primary and are re-tiled; one aura per display (Review Focus 4)', async () => {
    const t = setup({ displays: [D1, D2], sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    dock.moveTo(2000, 0);
    for (const w of t.live('session')) {
      expect(w.bounds.x).toBeGreaterThanOrEqual(D2.workArea.x);
      expect(w.bounds.x + w.bounds.w).toBeLessThanOrEqual(D2.workArea.x + D2.workArea.w);
    }
    expect(t.live('aura')).toHaveLength(2);
    t.screen.displays.splice(1, 1);
    t.screen.emit('display-removed');
    expect(dock.bounds).toEqual(dockBounds(D1.workArea, DOCK_DEFAULT_WIDTH));
    for (const w of t.live('session')) expect(w.bounds.x + w.bounds.w).toBeLessThanOrEqual(D1.workArea.w);
    expect(t.live('aura')).toHaveLength(1);
    expect(t.live('aura')[0]!.bounds).toEqual(D1.bounds);
  });

  it('identify: only a registered window\'s main frame on its own page; accepts per kind; pagesFor', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    const sw = t.byUrl('session.html?id=s1')!;
    const aura = t.live('aura')[0]!;
    expect(t.wm.identify(dock.contentsId, URLS.dock, true)).toEqual({ kind: 'dock' });
    expect(t.wm.identify(sw.contentsId, URLS.session('s1'), true)).toEqual({ kind: 'session', sessionId: 's1' });
    expect(t.wm.identify(sw.contentsId, URLS.dock, true)).toBeUndefined();
    expect(t.wm.identify(dock.contentsId, URLS.dock, false)).toBeUndefined();
    expect(t.wm.identify(aura.contentsId, URLS.aura, true)).toBeUndefined();
    expect(t.wm.identify(9999, URLS.dock, true)).toBeUndefined();
    expect(t.wm.accepts('dock', 'dialog_open')).toBe(true);
    expect(t.wm.accepts('session', 'dialog_open')).toBe(false);
    expect(t.wm.pagesFor(dock.contentsId)).toEqual([URLS.dock, URLS.crash]);
    expect(t.wm.pagesFor(aura.contentsId)).toEqual([URLS.aura]);
    expect(t.wm.pagesFor(9999)).toEqual([]);
    await t.wm.setMode('canvas');
    const c = t.byUrl('index.html')!;
    expect(t.wm.identify(c.contentsId, `${URLS.canvas}?x=1`, true)).toEqual({ kind: 'canvas' });
    expect(t.wm.pagesFor(c.contentsId)).toEqual([URLS.canvas, URLS.crash]);
  });

  it('focusMain: the canvas (restored) in canvas mode, the dock in system mode; the shortcut focuses the dock; the dock\'s close asks to quit; isFocused', async () => {
    const t = setup();
    await t.wm.start('canvas');
    const c = t.byUrl('index.html')!;
    c.minimize();
    t.wm.focusMain();
    expect(c.minimized).toBe(false);
    expect(c.visible && c.focused).toBe(true);
    expect(t.wm.isFocused()).toBe(true);
    await t.wm.setMode('system');
    const dock = t.byUrl('dock.html')!;
    dock.focused = false;
    t.wm.focusMain();
    expect(dock.focused).toBe(true);
    dock.focused = false;
    t.shortcuts.register.mock.calls[0]![1]();
    expect(dock.focused).toBe(true);
    dock.closeRequest!();
    expect(t.onQuitRequest).toHaveBeenCalledTimes(1);
  });

  it('reloadPages reloads the canvas/dock/session/dialogs pages, never the aura; false with nothing to reload', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('system');
    expect(t.wm.reloadPages()).toBe(true);
    expect(t.live('dock')[0]!.reloads).toBe(1);
    expect(t.live('session')[0]!.reloads).toBe(1);
    expect(t.live('dialogs')[0]!.reloads).toBe(1);
    expect(t.live('aura')[0]!.reloads).toBe(0);
    expect(t.onLoaded).toHaveBeenCalledTimes(7); // 4 first loads + 3 reloads
    t.wm.close();
    expect(t.wm.reloadPages()).toBe(false);
  });
});

describe('WindowManager: Task 8 amendments', () => {
  it('amendment 3: a request or folder pick whose tagged id would pass 64 chars is refused with an answer under its own id (every request gets one)', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    const who = t.wm.identify(dock.contentsId, URLS.dock, true)!;
    const prefix = `w${dock.contentsId}:`.length;
    const fits = 'a'.repeat(64 - prefix);
    const long = 'b'.repeat(64 - prefix + 1);
    expect(t.wm.admits(who, { type: 'request', id: fits, req: { type: 'list_tasks' } } as RendererToMain, dock.contentsId)).toBe(true);
    expect(t.wm.admits(who, { type: 'request', id: long, req: { type: 'list_tasks' } } as RendererToMain, dock.contentsId)).toBe(false);
    expect(t.sentTo(dock, 'response')).toEqual([{ channel: 'jarbas:m2r', msg: { type: 'response', id: long, ok: false, error: expect.any(String) } }]);
    const dl = t.byUrl('dialogs.html')!;
    const longPick = 'p'.repeat(64 - `w${dl.contentsId}:`.length + 1);
    expect(t.wm.admits(t.wm.identify(dl.contentsId, URLS.dialogs, true)!, { type: 'pick-folder', id: longPick }, dl.contentsId)).toBe(false);
    expect(t.sentTo(dl, 'response')).toEqual([{ channel: 'jarbas:m2r', msg: { type: 'response', id: longPick, ok: false, error: expect.any(String) } }]);
    // a session window's refused long id is not tracked
    const sw = t.byUrl('session.html?id=s1')!;
    const sid = 'c'.repeat(64 - `w${sw.contentsId}:`.length + 1);
    expect(t.wm.admits(t.wm.identify(sw.contentsId, URLS.session('s1'), true)!, { type: 'request', id: sid, req: { type: 'list_sessions' } } as RendererToMain, sw.contentsId)).toBe(false);
    expect(t.wm.pendingSessionRequests()).toBe(0);
    expect(t.logs.some((l) => l.includes('b'.repeat(10)))).toBe(false);
  });

  it('L4: dock_resize keeps the dock anchored to the nearer edge where the user dropped it (centred stays centred), on the display it is on; a mode switch re-centres it', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('system');
    let dock = t.byUrl('dock.html')!;
    // centred: stays centred as it grows and shrinks
    t.wm.onWindows({ type: 'dock_resize', width: 1000, height: 120 }, dock.contentsId);
    expect(dock.bounds).toEqual(dockBounds(D1.workArea, 1000, 120));
    t.wm.onWindows({ type: 'dock_resize', width: 720, height: 44 }, dock.contentsId);
    expect(dock.bounds).toEqual(dockBounds(D1.workArea, 720, 44));
    // dropped at x=0 (and a bit down): grows and shrinks from the left edge, never drifting
    dock.moveTo(0, 30);
    for (const w of [1000, 720, 1300, 720]) {
      t.wm.onWindows({ type: 'dock_resize', width: w, height: 44 }, dock.contentsId);
      expect(dock.bounds).toEqual({ x: 0, y: 30, w, h: 44 });
    }
    // dragged near the right edge: anchored right
    dock.moveTo(D1.workArea.w - 720 - 10, 0);
    for (const w of [1000, 720, 900]) {
      t.wm.onWindows({ type: 'dock_resize', width: w, height: 44 }, dock.contentsId);
      expect(dock.bounds.x + dock.bounds.w).toBe(D1.workArea.w - 10);
      expect(dock.bounds.w).toBe(w);
    }
    // on the second display: clamped to that display's work area (not the remembered one)
    dock.moveTo(D2.workArea.x + D2.workArea.w - 300, 0);
    t.wm.onWindows({ type: 'dock_resize', width: 1000, height: 44 }, dock.contentsId);
    expect(dock.bounds).toEqual({ x: D2.workArea.x + D2.workArea.w - 1000, y: 0, w: 1000, h: 44 });
    t.wm.onWindows({ type: 'dock_resize', width: 5000, height: 44 }, dock.contentsId);
    expect(dock.bounds).toEqual({ x: D2.workArea.x, y: 0, w: D2.workArea.w, h: 44 });
    await t.wm.setMode('canvas');
    dock.moveTo(0, 0);
    await t.wm.setMode('system');
    dock = t.byUrl('dock.html')!;
    expect(dock.bounds).toEqual(dockBounds(D2.workArea, 5000, 44));
  });

  it('dock_resize remembers the y the user dropped the dock at: a tall menu lifts it to fit, shrinking puts it back (main\'s own moves are not drops)', async () => {
    const t = setup();
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    const area = D1.workArea;
    dock.moveTo(0, area.h - 100); // dropped low on the screen
    t.wm.onWindows({ type: 'dock_resize', width: 600, height: 44 }, dock.contentsId);
    expect(dock.bounds).toEqual({ x: 0, y: area.h - 100, w: 600, h: 44 });
    // the menu opens: 400 px tall does not fit below → lifted to fit the work area
    t.wm.onWindows({ type: 'dock_resize', width: 600, height: 400 }, dock.contentsId);
    expect(dock.bounds).toEqual({ x: 0, y: area.h - 400, w: 600, h: 400 });
    dock.fire('moved'); // a `moved` main's own setBounds may report: not a drop
    // the menu closes: back where the user left it, not stuck where the clamp put it
    t.wm.onWindows({ type: 'dock_resize', width: 600, height: 44 }, dock.contentsId);
    expect(dock.bounds).toEqual({ x: 0, y: area.h - 100, w: 600, h: 44 });
    // a new drop is the new home
    dock.moveTo(0, 200);
    t.wm.onWindows({ type: 'dock_resize', width: 600, height: 400 }, dock.contentsId);
    t.wm.onWindows({ type: 'dock_resize', width: 600, height: 44 }, dock.contentsId);
    expect(dock.bounds).toEqual({ x: 0, y: 200, w: 600, h: 44 });
  });

  it('persists the dock\'s display and y when the user drops it (once per change; main\'s own moves and a drop that changes nothing write nothing)', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    dock.fire('moved'); // main's own placement
    expect(t.dockSaves).toEqual([]);
    dock.moveTo(100, 200);
    expect(t.dockSaves).toEqual([{ displayId: 1, y: 200 }]);
    dock.moveTo(300, 200); // same display, same y: nothing new
    expect(t.dockSaves).toHaveLength(1);
    dock.moveTo(D2.workArea.x + 50, 80);
    expect(t.dockSaves.at(-1)).toEqual({ displayId: 2, y: 80 });
  });

  it('restores last run\'s display and y on the first dock only; a display that is gone falls back to the top of the primary', async () => {
    const t = setup({ displays: [D1, D2], dockPlacement: { displayId: 2, y: 120 } });
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    expect(dock.bounds).toEqual({ ...dockBounds(D2.workArea, DOCK_DEFAULT_WIDTH), y: 120 });
    // a resize grows from the restored y like from a drop
    t.wm.onWindows({ type: 'dock_resize', width: 720, height: 300 }, dock.contentsId);
    t.wm.onWindows({ type: 'dock_resize', width: 720, height: 44 }, dock.contentsId);
    expect(dock.bounds.y).toBe(120);
    // a later dock (mode switch) starts at its display's top again: the file only seeds the first one
    await t.wm.setMode('canvas');
    await t.wm.setMode('system');
    expect(t.byUrl('dock.html')!.bounds).toEqual(dockBounds(D2.workArea, DOCK_DEFAULT_WIDTH));

    const gone = setup({ displays: [D1], dockPlacement: { displayId: 2, y: 120 } });
    await gone.wm.start('system');
    expect(gone.byUrl('dock.html')!.bounds).toEqual(dockBounds(D1.workArea, DOCK_DEFAULT_WIDTH));
    // y without a display match is not applied; and a saved y beyond the work area is clamped inside it
    const low = setup({ dockPlacement: { displayId: 1, y: 99_999 } });
    await low.wm.start('system');
    const b = low.byUrl('dock.html')!.bounds;
    expect(b.y + b.h).toBeLessThanOrEqual(D1.workArea.h);
  });

  it('a dock_resize during a drag (Windows: `moved` only at the end) keeps the position the user is dragging to', async () => {
    const t = setup();
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    t.wm.onWindows({ type: 'dock_resize', width: 600, height: 44 }, dock.contentsId);
    // mid-drag: the window moved, no `moved` yet
    dock.bounds = { ...dock.bounds, x: 0, y: 300 };
    t.wm.onWindows({ type: 'dock_resize', width: 640, height: 44 }, dock.contentsId);
    expect(dock.bounds).toEqual({ x: 0, y: 300, w: 640, h: 44 });
    // and that y is the home a taller dock grows from and comes back to
    t.wm.onWindows({ type: 'dock_resize', width: 640, height: 900 }, dock.contentsId);
    expect(dock.bounds.y).toBe(D1.workArea.h - 900);
    t.wm.onWindows({ type: 'dock_resize', width: 640, height: 44 }, dock.contentsId);
    expect(dock.bounds).toEqual({ x: 0, y: 300, w: 640, h: 44 });
  });

  it('M2: an answer to a previous load of a session page never reaches the new page, even with the same id for another type (list_sessions stays filtered)', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    const sw = t.byUrl('session.html?id=s1')!;
    const who = t.wm.identify(sw.contentsId, URLS.session('s1'), true)!;
    const g0 = t.wm.generation(sw.contentsId);
    expect(t.wm.admits(who, { type: 'request', id: 'state:5', req: { type: 'list_sessions' } } as RendererToMain, sw.contentsId)).toBe(true);
    const oldTag = (tagRequest({ type: 'request', id: 'state:5', req: { type: 'list_sessions' } } as RendererToMain, sw.contentsId, g0) as { id: string }).id;
    sw.fire('loading');
    const g1 = t.wm.generation(sw.contentsId);
    expect(g1).toBe(g0 + 1);
    expect(t.wm.admits(who, { type: 'request', id: 'state:5', req: { type: 'get_autonomy' } } as RendererToMain, sw.contentsId)).toBe(true);
    // the old page's list answer arrives now: dropped (never delivered unfiltered as the get_autonomy answer)
    expect(t.wm.emit({ type: 'response', id: oldTag, ok: true, result: [session('s1'), session('s2', { initialPrompt: 'segredo' })] })).toBe(false);
    expect(t.sentTo(sw, 'response')).toHaveLength(0);
    // the new page's own answer is delivered
    const newTag = (tagRequest({ type: 'request', id: 'state:5', req: { type: 'get_autonomy' } } as RendererToMain, sw.contentsId, g1) as { id: string }).id;
    expect(newTag).not.toBe(oldTag);
    expect(t.wm.emit({ type: 'response', id: newTag, ok: true, result: { level: 'perguntar' } })).toBe(true);
    expect(t.sentTo(sw, 'response')).toEqual([{ channel: 'jarbas:m2r', msg: { type: 'response', id: 'state:5', ok: true, result: { level: 'perguntar' } } }]);
    expect(t.wm.pendingSessionRequests()).toBe(0);
  });

  it('M2: canvas, dock and dialogs pages get a new generation on reload too: old-load answers dropped, new ones routed', async () => {
    const t = setup();
    await t.wm.start('system');
    for (const page of ['dock.html', 'dialogs.html']) {
      const w = t.byUrl(page)!;
      const g0 = t.wm.generation(w.contentsId);
      const old = (tagRequest({ type: 'pick-folder', id: 'ui:1' }, w.contentsId, g0) as { id: string }).id;
      w.reload();
      const fresh = (tagRequest({ type: 'pick-folder', id: 'ui:1' }, w.contentsId, t.wm.generation(w.contentsId)) as { id: string }).id;
      expect(t.wm.emit({ type: 'response', id: old, ok: true })).toBe(false);
      expect(t.wm.emit({ type: 'response', id: fresh, ok: true })).toBe(true);
      expect(t.sentTo(w, 'response')).toHaveLength(1);
    }
    await t.wm.setMode('canvas');
    const c = t.byUrl('index.html')!;
    c.reload();
    expect(t.wm.emit({ type: 'response', id: (tagRequest({ type: 'pick-folder', id: 'ui:2' }, c.contentsId, t.wm.generation(c.contentsId)) as { id: string }).id, ok: true })).toBe(true);
    expect(t.wm.generation(9999)).toBe(0);
  });

  it('M3: hasMainWindow — a canvas or a dock is alive', async () => {
    const t = setup();
    expect(t.wm.hasMainWindow()).toBe(false);
    await t.wm.start('canvas');
    expect(t.wm.hasMainWindow()).toBe(true);
    t.daemon.failCreate = 'dock';
    await expect(t.wm.setMode('system')).rejects.toThrow();
    expect(t.wm.hasMainWindow()).toBe(false);
    await t.wm.setMode('canvas');
    expect(t.wm.hasMainWindow()).toBe(true);
  });

  it('the dock\'s always-on-top is re-asserted after it is created, after the auras are (re)created and whenever an aura is shown — never on another kind', async () => {
    seq.length = 0;
    const t = setup({ displays: [D1, D2], sessions: [session('s1')] });
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    // after the dock exists, and again after the last aura was created
    expect(seq.indexOf('top:dock')).toBeGreaterThan(seq.indexOf('create:dock'));
    expect(seq.lastIndexOf('top:dock')).toBeGreaterThan(seq.lastIndexOf('create:aura'));
    const before = dock.tops;
    // the voice starts listening: the auras show, then the dock goes back on top of them
    seq.length = 0;
    t.wm.emit(voice('listening', 'listening'));
    expect(seq.filter((s) => s === 'show:aura')).toHaveLength(2);
    expect(seq.at(-1)).toBe('top:dock');
    expect(dock.tops).toBe(before + 1);
    // the same state again: nothing new is shown, no re-assertion needed
    t.wm.emit(voice('listening', 'listening'));
    expect(dock.tops).toBe(before + 1);
    // a display change recreates the auras (shown, since the voice is listening): the dock again last
    seq.length = 0;
    t.screen.displays.splice(1, 1);
    t.screen.emit('display-removed');
    expect(seq.lastIndexOf('top:dock')).toBeGreaterThan(seq.lastIndexOf('create:aura'));
    expect(seq.lastIndexOf('top:dock')).toBeGreaterThan(seq.lastIndexOf('show:aura'));
    // only the dock is ever re-asserted
    expect(t.windows.filter((w) => w.spec.kind !== 'dock').every((w) => w.tops === 0)).toBe(true);
    // the canvas mode has no dock and re-asserts nothing
    await t.wm.setMode('canvas');
    t.wm.emit(voice('sleeping', 'watching'));
    expect(t.live().every((w) => w.tops === 0)).toBe(true);
  });

  it('aura bounds: set again after creation to the whole display (Windows shrinks a new window to the work area), on open and after a display change', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('system');
    const auras = t.live('aura');
    expect(auras.map((a) => a.boundsSet)).toEqual([[D1.bounds], [D2.bounds]]);
    const D3: DisplayLike = { id: 3, bounds: { x: -1280, y: 0, w: 1280, h: 1024 }, workArea: { x: -1280, y: 0, w: 1280, h: 984 } };
    t.screen.displays.push(D3);
    t.screen.emit('display-added');
    expect(t.live('aura').map((a) => a.boundsSet)).toEqual([[D1.bounds], [D2.bounds], [D3.bounds]]);
    t.screen.displays[0] = { ...D1, bounds: { x: 0, y: 0, w: 2560, h: 1440 }, workArea: { x: 0, y: 0, w: 2560, h: 1400 } };
    t.screen.emit('display-metrics-changed');
    expect(t.live('aura')[0]!.boundsSet).toEqual([{ x: 0, y: 0, w: 2560, h: 1440 }]);
  });

  it('round 2: setMode(mode, force) reopens the current mode\'s windows when they are gone though nothing failed; without force it is a no-op', async () => {
    const t = setup();
    await t.wm.start('canvas');
    t.byUrl('index.html')!.destroy();
    expect(t.wm.hasMainWindow()).toBe(false);
    await t.wm.setMode('canvas');
    expect(t.wm.hasMainWindow()).toBe(false);
    await t.wm.setMode('canvas', true);
    expect(t.wm.hasMainWindow()).toBe(true);
    expect(t.live('canvas')).toHaveLength(1);
  });

  it('L6: "Cancelar" on the close question holds further questions for that session for the cooldown (a page closing itself repeatedly cannot re-raise it)', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')], ask: 'cancel' });
    await t.wm.start('system');
    expect(CLOSE_ASK_COOLDOWN_MS).toBe(AUTONOMY_COOLDOWN_MS);
    const w1 = t.byUrl('session.html?id=s1')!;
    w1.closeRequest!();
    await vi.waitFor(() => expect(t.askClose).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    w1.closeRequest!();
    w1.closeRequest!();
    await new Promise((r) => setTimeout(r, 0));
    expect(t.askClose).toHaveBeenCalledTimes(1);
    // another session's window is not held
    t.byUrl('session.html?id=s2')!.closeRequest!();
    await vi.waitFor(() => expect(t.askClose).toHaveBeenCalledTimes(2));
    t.advance(CLOSE_ASK_COOLDOWN_MS + 1);
    w1.closeRequest!();
    await vi.waitFor(() => expect(t.askClose).toHaveBeenCalledTimes(3));
    expect(w1.destroyed).toBe(false);
  });

  it('the close-question holds are dropped once expired and when the session window goes away', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')], ask: 'cancel' });
    await t.wm.start('system');
    const w1 = t.byUrl('session.html?id=s1')!;
    w1.closeRequest!();
    await vi.waitFor(() => expect(t.wm.closeHolds).toBe(1));
    // expired: the idle tick prunes it
    t.advance(CLOSE_ASK_COOLDOWN_MS);
    for (const tick of t.ticks) tick();
    expect(t.wm.closeHolds).toBe(0);
    w1.closeRequest!();
    await vi.waitFor(() => expect(t.wm.closeHolds).toBe(1));
    // the window goes (the daemon no longer lists the session)
    t.wm.onSessionsListed([session('s2')]);
    expect(w1.destroyed).toBe(true);
    expect(t.wm.closeHolds).toBe(0);
  });

  it('amendment 15: the dialogs window hides when its page starts loading again (it cannot answer until it re-reports); the focus goes back to the dock', async () => {
    const t = setup();
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    const dialogs = t.byUrl('dialogs.html')!;
    t.wm.onWindows({ type: 'dialog_visible', open: true }, dialogs.contentsId);
    expect(dialogs.visible && dialogs.focused).toBe(true);
    dock.focused = false;
    dialogs.reload();
    expect(dialogs.visible).toBe(false);
    expect(dock.focused).toBe(true);
    // the reloaded page re-reports what it shows
    t.wm.onWindows({ type: 'dialog_visible', open: true }, dialogs.contentsId);
    expect(dialogs.visible).toBe(true);
  });

  it('amendment 5: what onLoaded resends reaches only the window that loaded; responses are still routed', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    const dialogs = t.byUrl('dialogs.html')!;
    const sw = t.byUrl('session.html?id=s1')!;
    t.onLoaded.mockImplementation(() => {
      t.wm.emit({ type: 'conn', state: 'open' });
      t.wm.emit({ type: 'response', id: `w${dialogs.contentsId}:ui:1`, ok: true });
    });
    dock.reload();
    expect(t.sentTo(dock, 'conn')).toHaveLength(1);
    expect(t.sentTo(dialogs, 'conn')).toHaveLength(0);
    expect(t.sentTo(sw, 'conn')).toHaveLength(0);
    expect(t.sentTo(dialogs, 'response')).toHaveLength(1);
    // outside onLoaded the fan-out is back to every window
    t.onLoaded.mockReset();
    t.wm.emit({ type: 'conn', state: 'open' });
    expect(t.sentTo(dialogs, 'conn')).toHaveLength(1);
    expect(t.sentTo(sw, 'conn')).toHaveLength(1);
  });

  it('amendment 8: a routine\'s focus_task in system mode reaches the dialogs page (not the dock), and its dialog_visible shows the window in front', async () => {
    const t = setup();
    await t.wm.start('system');
    const dock = t.byUrl('dock.html')!;
    const dialogs = t.byUrl('dialogs.html')!;
    t.wm.emit({ type: 'focus_task', taskId: 5 });
    expect(t.sentTo(dialogs, 'focus_task')).toHaveLength(1);
    expect(t.sentTo(dock, 'focus_task')).toHaveLength(0);
    // the page opens the task card (dialogs-app.test.tsx) and reports it
    t.wm.onWindows({ type: 'dialog_visible', open: true }, dialogs.contentsId);
    expect(dialogs.visible && dialogs.focused).toBe(true);
  });

  it('answerInvalid: a request that failed the strict parse is still answered (as the Bridge did before main parsed first); anything else is not', async () => {
    const t = setup();
    await t.wm.start('canvas');
    const c = t.byUrl('index.html')!;
    t.wm.answerInvalid({ type: 'request', id: 'ui:9', req: { type: 'not_a_request' } }, c.contentsId);
    expect(t.sentTo(c, 'response')).toEqual([{ channel: 'jarbas:m2r', msg: { type: 'response', id: 'ui:9', ok: false, error: 'pedido não permitido' } }]);
    t.wm.answerInvalid({ type: 'request', id: 'x'.repeat(65), req: {} }, c.contentsId);
    t.wm.answerInvalid({ type: 'request', id: 7, req: {} }, c.contentsId);
    t.wm.answerInvalid({ type: 'layout:save', layout: 1 }, c.contentsId);
    t.wm.answerInvalid('nope', c.contentsId);
    t.wm.answerInvalid({ type: 'request', id: 'ui:10', req: {} }, 9999);
    expect(t.sentTo(c, 'response')).toHaveLength(1);
  });

  it('final review M1: a confirmation for B while the user types in A never takes the keyboard — B comes up inactive, on top, flashing; A keeps the focus', async () => {
    const t = setup({ sessions: [session('a', { title: 'alpha' }), session('b', { title: 'beta' })] });
    await t.wm.start('system');
    const a = t.byUrl('session.html?id=a')!;
    const b = t.byUrl('session.html?id=b')!;
    a.focus();
    const aFocus = a.focusCalls;
    const opened = b.inactiveShows; // opened inactive by the mode start
    t.wm.emit(confirmation('b'));
    expect(b.inactiveShows).toBe(opened + 1);
    expect(b.shows).toBe(0);
    expect(b.moveTops).toBe(1);
    expect(b.flashes).toBe(1);
    expect(b.focusCalls).toBe(0);
    expect(b.restoreCalls).toBe(0);
    expect(b.focused).toBe(false);
    expect(a.focused).toBe(true);
    expect(a.focusCalls).toBe(aFocus);
    // minimized: brought back without restore() (which activates) and without focus
    b.minimize();
    t.wm.emit(confirmation('b'));
    expect(b.minimized).toBe(false);
    expect(b.visible).toBe(true);
    expect(b.restoreCalls).toBe(0);
    expect(b.focusCalls).toBe(0);
    expect(b.flashes).toBe(2);
    // the user-initiated paths still focus: the spoken title and the dock's session_focus
    t.wm.emit({ type: 'voice_utterance', ref: 'r', text: 'abre a beta' });
    expect(b.focusCalls).toBe(1);
    expect(b.flashes).toBe(2);
    a.focus();
    t.wm.onWindows({ type: 'session_focus', sessionId: 'b' }, t.byUrl('dock.html')!.contentsId);
    expect(b.focusCalls).toBe(2);
  });

  it('final review: every session window main opens on its own (mode start, list, session_update) comes up inactive — no show(), no focus; the user keeps the keyboard', async () => {
    const t = setup({ sessions: [session('a'), session('b')] });
    await t.wm.start('system');
    const a = t.byUrl('session.html?id=a')!;
    const b = t.byUrl('session.html?id=b')!;
    for (const w of [a, b]) {
      expect(w.inactiveShows).toBe(1);
      expect(w.shows).toBe(0);
      expect(w.focusCalls).toBe(0);
    }
    a.focus();
    // a new worker appears (spawned by the user, a routine or the brain) while the user types in A
    t.wm.emit(update(session('c')));
    const c = t.byUrl('session.html?id=c')!;
    expect(c.visible).toBe(true);
    expect(c.inactiveShows).toBe(1);
    expect(c.shows).toBe(0);
    expect(c.focusCalls).toBe(0);
    expect(a.focused).toBe(true);
    // the daemon's list (control open) opens a missing one inactive too
    t.wm.onSessionsListed([session('a'), session('b'), session('c'), session('d')]);
    const d = t.byUrl('session.html?id=d')!;
    expect(d.inactiveShows).toBe(1);
    expect(d.shows + d.focusCalls).toBe(0);
    expect(a.focused).toBe(true);
    // the user's own request (a spoken title) still focuses
    t.wm.emit({ type: 'voice_utterance', ref: 'r', text: 'abre a sessão d' });
    expect(d.focusCalls).toBe(1);
  });

  it('final review L2: a close question that fails (the native box rejected) is logged by its error name only, never an unhandled rejection; the window stays', async () => {
    const t = setup({ sessions: [session('s1')], ask: () => Promise.reject(new TypeError('C:\\Users\\x\\segredo')) });
    await t.wm.start('system');
    const w = t.byUrl('session.html?id=s1')!;
    w.closeRequest!();
    await vi.waitFor(() => expect(t.logs).toContain('windows: close question failed'));
    expect(t.logs.some((l) => l.includes('segredo'))).toBe(false);
    expect(w.destroyed).toBe(false);
    // the next close asks again (nothing stuck)
    w.closeRequest!();
    await vi.waitFor(() => expect(t.askClose).toHaveBeenCalledTimes(2));
  });

  it('windowFor: the registered window behind a web contents (a native dialog\'s parent), never the aura', async () => {
    const t = setup();
    await t.wm.start('system');
    const dialogs = t.byUrl('dialogs.html')!;
    expect(t.wm.windowFor(dialogs.contentsId)).toBe(dialogs);
    expect(t.wm.windowFor(t.live('aura')[0]!.contentsId)).toBeUndefined();
    expect(t.wm.windowFor(0)).toBeUndefined();
    dialogs.destroy();
    expect(t.wm.windowFor(dialogs.contentsId)).toBeUndefined();
  });
});

describe('WindowManager: review fixes (round 1)', () => {
  it('H1: a list with a stopped session opens no window for it', async () => {
    const t = setup();
    await t.wm.start('system');
    t.wm.onSessionsListed([session('s1'), session('s2', { status: 'stopped' }), session('s3', { status: 'error' })]);
    expect(t.live('session').map((w) => w.spec.sessionId)).toEqual(['s1']);
  });

  it('H1: a reconnect list (or a mode switch) does not reopen terminal sessions; a window whose session turned terminal stays', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    t.wm.emit(update(session('s1', { status: 'done' })));
    expect(t.byUrl('session.html?id=s1')).toBeDefined();
    t.daemon.sessions = [session('s1', { status: 'done' }), session('s2')];
    await t.wm.setMode('canvas');
    await t.wm.setMode('system');
    expect(t.live('session').map((w) => w.spec.sessionId)).toEqual(['s2']);
    t.wm.onSessionsListed(t.daemon.sessions);
    expect(t.live('session').map((w) => w.spec.sessionId)).toEqual(['s2']);
  });

  it('M1: a window that stays focused is never idle-minimized; once blurred, it is', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('system');
    const w1 = t.byUrl('session.html?id=s1')!;
    w1.focus();
    t.advance(IDLE_MINIMIZE_MS + IDLE_TICK_MS);
    t.ticks[0]!();
    expect(w1.minimized).toBe(false);
    w1.focused = false;
    t.advance(IDLE_MINIMIZE_MS + IDLE_TICK_MS);
    t.ticks[0]!();
    expect(w1.minimized).toBe(true);
  });

  it('M2: the renderer gate — a session window drives only its own session; refused requests get an error answer and a log naming the type only; other kinds unchanged', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    const sw = t.byUrl('session.html?id=s1')!;
    const who = t.wm.identify(sw.contentsId, URLS.session('s1'), true)!;
    let n = 0;
    const req = (r: unknown) => ({ type: 'request', id: `ui:${++n}`, req: r }) as RendererToMain;
    expect(t.wm.admits(who, req({ type: 'send_keys', sessionId: 's1', data: 'ls' }), sw.contentsId)).toBe(true);
    expect(t.wm.admits(who, req({ type: 'send_keys', sessionId: 's2', data: 'segredo' }), sw.contentsId)).toBe(false);
    expect(t.sentTo(sw, 'response')).toEqual([{ channel: 'jarbas:m2r', msg: { type: 'response', id: 'ui:2', ok: false, error: expect.any(String) } }]);
    expect(t.logs.some((l) => l.includes('segredo') || l.includes('s2'))).toBe(false);
    expect(t.logs.some((l) => l.includes('send_keys'))).toBe(true);
    for (const r of [{ type: 'brain_confirm', requestId: 'r', approve: true }, { type: 'spawn_session', projectRoot: 'C:\\p', preset: 'shell' }, { type: 'set_rules', projectRoot: 'C:\\p', rules: '' }, { type: 'list_messages' }]) {
      expect(t.wm.admits(who, req(r), sw.contentsId), r.type).toBe(false);
    }
    expect(t.wm.admits(who, req({ type: 'list_sessions' }), sw.contentsId)).toBe(true);
    expect(t.wm.admits(who, { type: 'output:sync' }, sw.contentsId)).toBe(true);
    expect(t.wm.admits(who, { type: 'dock_resize', width: 300, height: 44 }, sw.contentsId)).toBe(false);
    // a window kind's allowlist still applies to non-request messages; the dock has its own request list, dialogs may request anything
    const dock = t.byUrl('dock.html')!;
    const dw = t.wm.identify(dock.contentsId, URLS.dock, true)!;
    expect(t.wm.admits(dw, req({ type: 'brain_confirm', requestId: 'r', approve: true }), dock.contentsId)).toBe(true);
    expect(t.wm.admits(dw, req({ type: 'send_keys', sessionId: 's2', data: 'x' }), dock.contentsId)).toBe(false);
    expect(t.wm.admits(dw, { type: 'layout:load' }, dock.contentsId)).toBe(false);
    const dl = t.byUrl('dialogs.html')!;
    expect(t.wm.admits(t.wm.identify(dl.contentsId, URLS.dialogs, true)!, req({ type: 'list_messages' }), dl.contentsId)).toBe(true);
    await t.wm.setMode('canvas');
    const c = t.byUrl('index.html')!;
    expect(t.wm.admits(t.wm.identify(c.contentsId, URLS.canvas, true)!, req({ type: 'set_rules', projectRoot: 'C:\\p', rules: '' }), c.contentsId)).toBe(true);
  });

  it('L1: an older list snapshot does not overwrite a newer session_update received meanwhile', async () => {
    const t = setup({ sessions: [session('s1', { title: 'velha', updatedAt: 1 })] });
    await t.wm.start('system');
    const w1 = t.byUrl('session.html?id=s1')!;
    t.wm.emit(update(session('s1', { title: 'nova', updatedAt: 5 })));
    t.wm.onSessionsListed([session('s1', { title: 'velha', updatedAt: 1 })]);
    w1.focused = false;
    t.wm.emit({ type: 'voice_utterance', ref: 'r', text: 'abre a nova' });
    expect(w1.focused).toBe(true);
  });

  it('L1: a list_sessions that throws on a mode open keeps the known sessions (no window closed or lost)', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    await t.wm.setMode('canvas');
    t.daemon.listThrows = true;
    await t.wm.setMode('system');
    expect(t.live('session').map((w) => w.spec.sessionId)).toEqual(['s1', 's2']);
  });

  it('L2: a switch that failed mid-way is retried by the next setMode to the same mode', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('canvas');
    t.daemon.failCreate = 'dock';
    await expect(t.wm.setMode('system')).rejects.toThrow();
    await t.wm.setMode('system');
    expect(t.live().map((w) => w.spec.kind).sort()).toEqual(['aura', 'dialogs', 'dock', 'session']);
    expect(t.wm.mode).toBe('system');
  });

  it('L3: "Parar a sessão" still stops the session when its window was destroyed while the question was open', async () => {
    let answer!: (a: Answer) => void;
    const t = setup({ sessions: [session('s1')], ask: () => new Promise<Answer>((r) => (answer = r)) });
    await t.wm.start('system');
    t.byUrl('session.html?id=s1')!.closeRequest!();
    await vi.waitFor(() => expect(t.askClose).toHaveBeenCalledTimes(1));
    await t.wm.setMode('canvas');
    answer('stop');
    await vi.waitFor(() => expect(t.stopSession).toHaveBeenCalledWith('s1'));
  });

  it('L4: the display the dock was dropped on is reused by later system-mode opens while it exists; else the primary', async () => {
    const t = setup({ displays: [D1, D2], sessions: [session('s1')] });
    await t.wm.start('system');
    t.byUrl('dock.html')!.moveTo(2000, 0);
    await t.wm.setMode('canvas');
    await t.wm.setMode('system');
    expect(t.byUrl('dock.html')!.bounds).toEqual(dockBounds(D2.workArea, DOCK_DEFAULT_WIDTH));
    expect(t.byUrl('session.html?id=s1')!.bounds.x).toBeGreaterThanOrEqual(D2.workArea.x);
    await t.wm.setMode('canvas');
    t.screen.displays.splice(1, 1);
    await t.wm.setMode('system');
    expect(t.byUrl('dock.html')!.bounds).toEqual(dockBounds(D1.workArea, DOCK_DEFAULT_WIDTH));
  });

  describe('the canvas window remembers where it was (Lote F)', () => {
    it('no saved state: the factory default (no bounds in the spec), nothing maximized', async () => {
      const t = setup();
      await t.wm.start('canvas');
      expect(t.live('canvas')[0]!.spec.bounds).toBeUndefined();
      expect(t.live('canvas')[0]!.maximized).toBe(false);
    });

    it('a saved window comes back at its bounds (and maximized when it was)', async () => {
      const t = setup({ canvasWindow: { x: 100, y: 60, w: 1100, h: 700, maximized: true } });
      await t.wm.start('canvas');
      const c = t.live('canvas')[0]!;
      expect(c.spec.bounds).toEqual({ x: 100, y: 60, w: 1100, h: 700 });
      expect(c.maximized).toBe(true);
    });

    it('the monitor it was on is gone: it opens clamped onto the display that exists', async () => {
      const t = setup({ displays: [D1], canvasWindow: { x: 2100, y: 40, w: 900, h: 600, maximized: false } });
      await t.wm.start('canvas');
      const b = t.live('canvas')[0]!.spec.bounds!;
      expect(b.x + b.w).toBeLessThanOrEqual(D1.workArea.w);
      expect(b.x).toBeGreaterThanOrEqual(0);
    });

    it('moving, resizing and (un)maximizing save the normal bounds and the flag, debounced into one write', async () => {
      vi.useFakeTimers();
      try {
        const t = setup();
        await t.wm.start('canvas');
        const c = t.live('canvas')[0]!;
        c.bounds = { x: 50, y: 40, w: 1000, h: 650 };
        c.fire('moved');
        c.fire('resized');
        expect(t.canvasSaves).toEqual([]);
        vi.advanceTimersByTime(CANVAS_SAVE_MS + 1);
        expect(t.canvasSaves).toEqual([{ x: 50, y: 40, w: 1000, h: 650, maximized: false }]);
        c.maximized = true;
        c.fire('maximized');
        vi.advanceTimersByTime(CANVAS_SAVE_MS + 1);
        expect(t.canvasSaves.at(-1)).toEqual({ x: 50, y: 40, w: 1000, h: 650, maximized: true });
        c.destroy();
        c.fire('moved');
        vi.advanceTimersByTime(CANVAS_SAVE_MS + 1);
        expect(t.canvasSaves).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('WindowManager: island mode ("recolhido")', () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const visible = (t: ReturnType<typeof setup>) => t.live().filter((w) => w.visible && !w.minimized).map((w) => w.spec.kind);
  const msg = (t: ReturnType<typeof setup>, w: FakeWindow, m: unknown) => t.wm.onWindows(m as never, w.contentsId);

  it('canvas: collapse hides the canvas and shows a click-through island without taking the focus; restore brings it back', async () => {
    const t = setup();
    await t.wm.start('canvas');
    const canvas = t.byUrl('index.html')!;
    canvas.visible = true;
    t.wm.collapse();
    expect(t.wm.collapsed).toBe(true);
    expect(visible(t)).toEqual(['island']);
    const island = t.live('island')[0]!;
    expect(island.ignoreMouse).toBe(true);
    expect(island.focusCalls).toBe(0);
    expect(island.bounds).toMatchObject({ x: 710, y: 0, w: 500 });
    expect(t.island.onChange).toHaveBeenLastCalledWith(true);
    t.wm.restore();
    expect(t.wm.collapsed).toBe(false);
    expect(visible(t)).toEqual(['canvas']);
    expect(island.destroyed).toBe(true);
    expect(t.island.onChange).toHaveBeenLastCalledWith(false);
  });

  it('system: only what was on screen comes back (a minimized session window and the hidden dialogs stay as they were)', async () => {
    const t = setup({ sessions: [session('s1'), session('s2')] });
    await t.wm.start('system');
    const [s1, s2] = t.live('session') as [FakeWindow, FakeWindow];
    s2.minimize();
    t.wm.collapse();
    expect(visible(t)).toEqual(['island']);
    expect(s2.minimized).toBe(true);
    t.wm.restore();
    expect(t.byUrl('dock.html')!.visible).toBe(true);
    expect(s1.visible).toBe(true);
    expect(s2.minimized).toBe(true);
    expect(s2.restoreCalls).toBe(0);
    expect(t.byUrl('dialogs.html')!.visible).toBe(false);
  });

  it('nothing shows or takes the focus while collapsed: a wake, a new session window and the voice aura wait for the restore', async () => {
    const t = setup({ displays: [D1] });
    await t.wm.start('system');
    t.wm.collapse();
    const focusBefore = t.byUrl('dock.html')!.focusCalls;
    t.wm.focusMain();
    t.wm.emit(update(session('s9')));
    t.wm.emit(voice('listening', 'listening'));
    await settle();
    expect(visible(t)).toEqual(['island']);
    expect(t.byUrl('dock.html')!.focusCalls).toBe(focusBefore);
    t.wm.restore();
    expect(t.byUrl('session.html?id=s9')!.visible).toBe(true);
    expect(t.live('aura')[0]!.visible).toBe(true);
    // an aura that stopped while collapsed does not come back
    t.wm.collapse();
    t.wm.emit(voice('off', 'off'));
    t.wm.restore();
    expect(t.live('aura')[0]!.visible).toBe(false);
  });

  it('the hiding is no user minimize, and the time collapsed does not minimize the session windows', async () => {
    const t = setup({ sessions: [session('s1')] });
    await t.wm.start('system');
    t.wm.collapse();
    t.advance(IDLE_MINIMIZE_MS * 2);
    for (const tick of t.ticks) tick();
    t.wm.restore();
    for (const tick of t.ticks) tick();
    const w = t.live('session')[0]!;
    expect(w.minimized).toBe(false);
    expect(w.visible).toBe(true);
  });

  it('the canvas minimize button collapses when the preference is on, and minimizes when it is off', async () => {
    for (const onMinimize of [true, false]) {
      // (the other tests keep it off: frame_control minimizes, as before island mode)
      const t = setup({ onMinimize });
      await t.wm.start('canvas');
      const canvas = t.byUrl('index.html')!;
      canvas.visible = true;
      msg(t, canvas, { type: 'frame_control', action: 'minimize' });
      expect(t.wm.collapsed).toBe(onMinimize);
      expect(canvas.minimized).toBe(!onMinimize);
    }
  });

  it('a canvas closed to the tray stays hidden on restore, unless the user asks for the Jarbas', async () => {
    const t = setup();
    await t.wm.start('canvas');
    const canvas = t.byUrl('index.html')!;
    canvas.visible = false;
    t.wm.collapse();
    t.wm.restore();
    expect(canvas.visible).toBe(false);
    t.wm.collapse();
    t.wm.restore({ open: true });
    expect(canvas.visible).toBe(true);
    expect(canvas.focused).toBe(true);
  });

  it('island_restore, island_hit, island_size and island_drag come from the island only', async () => {
    const t = setup();
    await t.wm.start('canvas');
    const canvas = t.byUrl('index.html')!;
    canvas.visible = true;
    t.wm.collapse();
    const island = t.live('island')[0]!;
    msg(t, canvas, { type: 'island_restore' });
    msg(t, canvas, { type: 'island_hit', on: true });
    expect(t.wm.collapsed).toBe(true);
    expect(canvas.ignoreMouse).toBe(false);
    msg(t, island, { type: 'island_hit', on: true });
    expect(island.ignoreMouse).toBe(false);
    msg(t, island, { type: 'island_size', height: 400 });
    expect(island.bounds).toMatchObject({ x: 710, y: 0, w: 500, h: 400 });
    msg(t, island, { type: 'island_size', height: 40 });
    expect(island.bounds.h).toBe(264);
    msg(t, island, { type: 'island_drag', dx: -5000, done: false });
    expect(island.bounds.x).toBe(0);
    expect(t.island.save).not.toHaveBeenCalled();
    msg(t, island, { type: 'island_drag', dx: 0, done: true });
    expect(t.island.save).toHaveBeenCalledWith({ '1': 250 / 1920 });
    // the position is kept for the next collapse
    msg(t, island, { type: 'island_restore' });
    t.wm.collapse();
    expect(t.live('island')[0]!.bounds.x).toBe(0);
  });

  it('a click on a session in the island brings everything back and shows that session; an unknown one does nothing', async () => {
    const t = setup();
    await t.wm.start('canvas');
    const canvas = t.byUrl('index.html')!;
    canvas.visible = true;
    t.wm.emit(push({ type: 'session_update', session: session('s1') }));
    t.wm.collapse();
    const island = t.live('island')[0]!;
    msg(t, island, { type: 'session_focus', sessionId: 'nope' });
    expect(t.wm.collapsed).toBe(true);
    msg(t, island, { type: 'session_focus', sessionId: 's1' });
    expect(t.wm.collapsed).toBe(false);
    expect(canvas.visible).toBe(true);
    expect(t.sentTo(canvas, 'focus_session').map((m) => (m as { msg: unknown }).msg)).toEqual([{ type: 'focus_session', sessionId: 's1' }]);
  });

  it('the island\'s "Menu" restores and then asks the main window to open it', async () => {
    const t = setup();
    await t.wm.start('canvas');
    const canvas = t.byUrl('index.html')!;
    canvas.visible = true;
    t.wm.collapse();
    msg(t, t.live('island')[0]!, { type: 'island_restore', then: 'menu' });
    expect(t.wm.collapsed).toBe(false);
    expect(t.sentTo(canvas, 'open_menu')).toHaveLength(1);
  });

  it('a mode change, a brain "open this screen" and an island that dies all leave island mode', async () => {
    const t = setup();
    await t.wm.start('canvas');
    t.byUrl('index.html')!.visible = true;
    t.wm.collapse();
    t.wm.emit(push({ type: 'open_screen', screen: 'memories' }));
    expect(t.wm.collapsed).toBe(false);
    t.wm.collapse();
    t.live('island')[0]!.destroy();
    expect(t.wm.collapsed).toBe(false);
    expect(t.byUrl('index.html')!.visible).toBe(true);
    t.wm.collapse();
    t.wm.setMode('system');
    await settle();
    expect(t.wm.collapsed).toBe(false);
    expect(t.live('island')).toEqual([]);
  });

  it('the island is admitted only its own requests, and no voice setting but the mute', async () => {
    const t = setup();
    await t.wm.start('canvas');
    t.byUrl('index.html')!.visible = true;
    t.wm.collapse();
    const island = t.live('island')[0]!;
    const admits = (m: unknown) => t.wm.admits({ kind: 'island' }, m as RendererToMain, island.contentsId);
    expect(admits({ type: 'voice_set', muted: true })).toBe(true);
    expect(admits({ type: 'voice_set', enabled: true })).toBe(false);
    expect(admits({ type: 'voice_set', muted: false, enabled: true })).toBe(false);
    expect(admits({ type: 'request', id: 'a', req: { type: 'brain_confirm' } })).toBe(true);
    for (const type of ['create_session', 'send_message', 'set_autonomy', 'answer_rule_suggestion', 'kill_session']) {
      expect(admits({ type: 'request', id: 'b', req: { type } }), type).toBe(false);
    }
  });
});
