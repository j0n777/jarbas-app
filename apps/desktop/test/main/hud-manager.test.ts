import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SessionInfo } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { HudPrefs } from '../../src/main/hud/logic';
import { type Rect, overlaps } from '../../src/main/windows/tiling';
import { type DisplayLike, type WindowEvent, type WindowLike, WindowManager, type WindowSpec } from '../../src/main/windows/window-manager';
import type { MainToRenderer, RendererToMain } from '../../src/shared/ipc';

let nextId = 1000;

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
  }
  /** Like Windows' SW_SHOWNOACTIVATE: visible (a minimized window restored) without taking the focus. */
  showInactive() {
    this.visible = true;
    this.inactiveShows++;
    if (this.minimized) {
      this.minimized = false;
      this.fire('restore');
    }
  }
  moveTop() {
    this.moveTops++;
  }
  keepOnTop() {
    this.tops++;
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
  moveTo(x: number, y: number) {
    this.bounds = { ...this.bounds, x, y };
    this.fire('moved');
  }
}

const D1: DisplayLike = { id: 1, bounds: { x: 0, y: 0, w: 1920, h: 1080 }, workArea: { x: 0, y: 0, w: 1920, h: 1040 } };
const D2: DisplayLike = { id: 2, bounds: { x: 1920, y: 0, w: 1280, h: 720 }, workArea: { x: 1920, y: 0, w: 1280, h: 700 } };
const D3: DisplayLike = { id: 3, bounds: { x: 3200, y: 0, w: 1920, h: 1080 }, workArea: { x: 3200, y: 0, w: 1920, h: 1040 } };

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
const pageOf = (p: string) => pathToFileURL(path.resolve('/r', p)).href;
const URLS = { canvas: pageOf('index.html'), crash: pageOf('crash.html'), dock: pageOf('dock.html'), aura: pageOf('aura.html'), dialogs: pageOf('dialogs.html'), hud: pageOf('hud.html'), session: (id: string) => `${pageOf('session.html')}?id=${id}` };

function setup(o: { displays?: DisplayLike[]; prefs?: HudPrefs; sessions?: SessionInfo[]; noHud?: boolean } = {}) {
  const windows: FakeWindow[] = [];
  const screen = fakeScreen(o.displays ?? [D1]);
  const saves: HudPrefs[] = [];
  const stats = { start: vi.fn(), stop: vi.fn() };
  const logs: string[] = [];
  const sessions = o.sessions ?? [];
  const wm = new WindowManager({
    createWindow: (spec: WindowSpec) => {
      const w = new FakeWindow(spec);
      windows.push(w);
      return w;
    },
    screen,
    shortcuts: { register: () => true, unregisterAll: () => {} },
    urls: o.noHud ? { ...URLS, hud: undefined } : URLS,
    askClose: async () => 'cancel',
    stopSession: async () => {},
    listSessions: async () => sessions,
    onQuitRequest: () => {},
    onLoaded: () => {},
    saveDockPlacement: () => {},
    saveCanvasWindow: () => {},
    now: () => 1_000_000,
    setInterval: () => () => {},
    log: (m: string) => logs.push(m),
    ...(o.noHud ? {} : { hud: { prefs: o.prefs ?? { display: 'auto' }, save: (p: HudPrefs) => void saves.push(p), stats } }),
  } as never);
  const live = (kind?: string) => windows.filter((w) => !w.destroyed && (kind === undefined || w.spec.kind === kind));
  const hud = () => live('hud')[0];
  const sentTo = (w: FakeWindow, type: string) => w.sent.filter((s) => (s.msg as { type: string }).type === type).map((s) => s.msg as Record<string, unknown>);
  return { wm, windows, live, hud, sentTo, screen, saves, stats, logs };
}

describe("WindowManager: the HUD list and pushes carry no initialPrompt field (list hygiene, not confidentiality)", () => {
  it('a list_sessions answer to the HUD keeps every session but drops initialPrompt; the canvas still gets it', async () => {
    const t = setup({ displays: [D1, D2], sessions: [session('s1'), session('s2')] });
    await t.wm.start('canvas');
    const h = t.hud()!;
    const canvas = t.live('canvas')[0]!;
    const full = [session('s1', { initialPrompt: 'segredo 1' }), session('s2', { initialPrompt: 'segredo 2' })];
    expect(t.wm.emit({ type: 'response', id: `w${h.contentsId}:hud:1`, ok: true, result: full })).toBe(true);
    expect(t.wm.emit({ type: 'response', id: `w${canvas.contentsId}:ui:1`, ok: true, result: full })).toBe(true);
    const got = t.sentTo(h, 'response')[0]!.result as Record<string, unknown>[];
    expect(got.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(JSON.stringify(got)).not.toContain('segredo');
    expect(JSON.stringify(got)).not.toContain('initialPrompt');
    expect(t.sentTo(canvas, 'response')[0]!.result).toEqual(full);
    // an error answer passes as is
    t.wm.emit({ type: 'response', id: `w${h.contentsId}:hud:2`, ok: false, error: 'falhou' });
    expect(t.sentTo(h, 'response').at(-1)).toEqual({ type: 'response', id: 'hud:2', ok: false, error: 'falhou' });
  });
  it('a session_update push to the HUD carries no initialPrompt; the canvas gets the session whole', async () => {
    const t = setup({ displays: [D1, D2], sessions: [session('s1')] });
    await t.wm.start('canvas');
    const h = t.hud()!;
    const canvas = t.live('canvas')[0]!;
    t.wm.emit({ type: 'push', msg: { type: 'session_update', session: session('s1', { initialPrompt: 'segredo 1' }) } } as never);
    const hudPush = t.sentTo(h, 'push').at(-1) as { msg: { session: Record<string, unknown> } };
    expect(hudPush.msg.session.id).toBe('s1');
    expect('initialPrompt' in hudPush.msg.session).toBe(false);
    const canvasPush = t.sentTo(canvas, 'push').at(-1) as { msg: { session: Record<string, unknown> } };
    expect(canvasPush.msg.session.initialPrompt).toBe('segredo 1');
  });
});

describe('WindowManager: the HUD window follows the display plan', () => {
  it('two displays: it fills the display without the canvas, never takes the focus, and the stats start', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('canvas');
    const h = t.hud()!;
    expect(h.spec.kind).toBe('hud');
    expect(h.url).toBe(URLS.hud);
    expect(h.bounds).toEqual(D2.bounds);
    expect(h.spec.hudOverlay).toBe(false);
    expect(h.inactiveShows).toBe(1);
    expect(h.shows).toBe(0);
    expect(h.focusCalls).toBe(0);
    expect(t.stats.start).toHaveBeenCalledTimes(1);
  });
  it('one display: no HUD, no stats timer', async () => {
    const t = setup({ displays: [D1] });
    await t.wm.start('canvas');
    expect(t.hud()).toBeUndefined();
    expect(t.stats.start).not.toHaveBeenCalled();
    expect(t.wm.hudState()).toMatchObject({ single: true, enabled: false, visible: false });
  });
  it('the shortcut on one display opens a focused, always-on-top overlay over the display; again (or hud_close) closes it and stops the stats; nothing is saved', async () => {
    const t = setup({ displays: [D1] });
    await t.wm.start('canvas');
    t.wm.toggleHud();
    const h = t.hud()!;
    expect(h.spec.hudOverlay).toBe(true);
    expect(h.bounds).toEqual(D1.bounds);
    expect(h.tops).toBeGreaterThan(0);
    expect(h.focusCalls).toBe(1);
    expect(t.stats.start).toHaveBeenCalledTimes(1);
    t.wm.onWindows({ type: 'hud_close' }, h.contentsId);
    expect(t.hud()).toBeUndefined();
    expect(t.stats.stop).toHaveBeenCalled();
    t.wm.toggleHud();
    expect(t.hud()).toBeDefined();
    t.wm.toggleHud();
    expect(t.hud()).toBeUndefined();
    expect(t.saves).toEqual([]);
  });
  it('hud_close from a HUD that fills its own display does nothing (it has no focus to press Esc in)', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('canvas');
    t.wm.onWindows({ type: 'hud_close' }, t.hud()!.contentsId);
    expect(t.hud()).toBeDefined();
  });
  it('hud_close only counts from the HUD itself', async () => {
    const t = setup({ displays: [D1] });
    await t.wm.start('canvas');
    t.wm.toggleHud();
    t.wm.onWindows({ type: 'hud_close' }, t.live('canvas')[0]!.contentsId);
    expect(t.hud()).toBeDefined();
  });
  it('the saved off keeps it away with two displays; the toggle flips the saved choice', async () => {
    const t = setup({ displays: [D1, D2], prefs: { enabled: false, display: 'auto' } });
    await t.wm.start('canvas');
    expect(t.hud()).toBeUndefined();
    t.wm.toggleHud();
    expect(t.hud()).toBeDefined();
    expect(t.saves.at(-1)).toEqual({ enabled: true, display: 'auto' });
    t.wm.toggleHud();
    expect(t.hud()).toBeUndefined();
    expect(t.saves.at(-1)).toEqual({ enabled: false, display: 'auto' });
  });
  it('a second display plugged in opens it; the HUD display unplugged closes it; the canvas display moving swaps the HUD to the other display', async () => {
    const t = setup({ displays: [D1] });
    await t.wm.start('canvas');
    expect(t.hud()).toBeUndefined();
    t.screen.displays.push(D2);
    t.screen.emit('display-added');
    expect(t.hud()?.bounds).toEqual(D2.bounds);
    t.screen.displays.splice(1, 1);
    t.screen.emit('display-removed');
    expect(t.hud()).toBeUndefined();
    expect(t.stats.stop).toHaveBeenCalled();
    t.screen.displays.push(D2);
    t.screen.emit('display-added');
    // the user drags the canvas onto the second display: the HUD takes the first one
    t.live('canvas')[0]!.moveTo(2000, 100);
    expect(t.hud()?.bounds).toEqual(D1.bounds);
  });
  it('three displays: the saved display is used; one that does not exist is refused and the state is sent back', async () => {
    const t = setup({ displays: [D1, D2, D3] });
    await t.wm.start('canvas');
    expect(t.hud()?.bounds).toEqual(D2.bounds);
    const canvas = t.live('canvas')[0]!;
    t.wm.onWindows({ type: 'hud_set', display: 3 }, canvas.contentsId);
    expect(t.hud()?.bounds).toEqual(D3.bounds);
    expect(t.saves.at(-1)).toEqual({ display: 3 });
    const before = t.saves.length;
    t.wm.onWindows({ type: 'hud_set', display: 99 }, canvas.contentsId);
    expect(t.saves).toHaveLength(before);
    expect(t.hud()?.bounds).toEqual(D3.bounds);
    expect(t.logs.some((l) => l.includes('does not exist'))).toBe(true);
  });
  it('hud_set and hud_toggle are only accepted from the canvas and the dialogs windows (never from the HUD)', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('canvas');
    t.wm.onWindows({ type: 'hud_set', enabled: false }, t.hud()!.contentsId);
    t.wm.onWindows({ type: 'hud_toggle' }, t.hud()!.contentsId);
    expect(t.saves).toEqual([]);
    expect(t.hud()).toBeDefined();
    t.wm.onWindows({ type: 'hud_set', enabled: false }, t.live('canvas')[0]!.contentsId);
    expect(t.hud()).toBeUndefined();
  });
  it('the system mode: the HUD goes to the display without the dock, and survives the mode switch', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('system');
    expect(t.hud()?.bounds).toEqual(D2.bounds);
    await t.wm.setMode('canvas');
    expect(t.hud()?.bounds).toEqual(D2.bounds);
    expect(t.live('hud')).toHaveLength(1);
  });
  it('the HUD window\'s own close request: on its display it turns the saved switch off; the overlay just hides', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('canvas');
    t.hud()!.closeRequest!();
    expect(t.hud()).toBeUndefined();
    expect(t.saves.at(-1)).toEqual({ enabled: false, display: 'auto' });
    const u = setup({ displays: [D1] });
    await u.wm.start('canvas');
    u.wm.toggleHud();
    u.hud()!.closeRequest!();
    expect(u.hud()).toBeUndefined();
    expect(u.saves).toEqual([]);
  });
  it('the stats run only while the HUD is on screen: minimize stops, restore starts, closing the app stops', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('canvas');
    const h = t.hud()!;
    h.minimize();
    expect(t.stats.stop).toHaveBeenCalledTimes(1);
    h.restore();
    expect(t.stats.start).toHaveBeenCalledTimes(2);
    t.wm.close();
    expect(t.stats.stop.mock.calls.length).toBeGreaterThan(1);
  });
  it('without the hud option or its page, there is no HUD at all', async () => {
    const a = setup({ displays: [D1, D2], noHud: true });
    await a.wm.start('canvas');
    expect(a.hud()).toBeUndefined();
    a.wm.toggleHud();
    expect(a.hud()).toBeUndefined();
  });
});

describe('WindowManager: the HUD talks only through its allowlist', () => {
  it('the dialog gets hud_state with the displays; the HUD does not', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('canvas');
    const canvas = t.live('canvas')[0]!;
    t.wm.emitHudState();
    const st = t.sentTo(canvas, 'hud_state').at(-1)!.state as { enabled: boolean; visible: boolean; single: boolean; displays: { id: number; label: string; primary: boolean }[] };
    expect(st).toMatchObject({ enabled: true, visible: true, single: false });
    expect(st.displays).toEqual([
      { id: 1, label: 'Tela 1 · 1920×1080 (principal)', primary: true },
      { id: 2, label: 'Tela 2 · 1280×720', primary: false },
    ]);
    expect(t.sentTo(t.hud()!, 'hud_state')).toEqual([]);
  });
  it('requests from the HUD: only the reads go through; a mutating one is refused', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('canvas');
    const h = t.hud()!;
    const who = t.wm.identify(h.contentsId, URLS.hud, true)!;
    const req = (type: string) => ({ type: 'request', id: 'r1', req: { type } }) as unknown as RendererToMain;
    expect(t.wm.admits(who, req('list_sessions'), h.contentsId)).toBe(true);
    expect(t.wm.admits(who, req('list_tasks'), h.contentsId)).toBe(true);
    expect(t.wm.admits(who, req('stop_session'), h.contentsId)).toBe(false);
    expect(t.wm.admits(who, req('spawn_session'), h.contentsId)).toBe(false);
  });
});

describe('WindowManager: a click on a session panel', () => {
  it('canvas mode: the canvas comes forward and is told which session to show', async () => {
    const t = setup({ displays: [D1, D2], sessions: [session('s1')] });
    await t.wm.start('canvas');
    const canvas = t.live('canvas')[0]!;
    t.wm.emit({ type: 'push', msg: { type: 'session_update', session: session('s1') } } as MainToRenderer);
    t.wm.onWindows({ type: 'session_focus', sessionId: 's1' }, t.hud()!.contentsId);
    expect(t.sentTo(canvas, 'focus_session')).toEqual([{ type: 'focus_session', sessionId: 's1' }]);
  });
  it('the overlay gets out of the way first, so the canvas is visible', async () => {
    const t = setup({ displays: [D1], sessions: [session('s1')] });
    await t.wm.start('canvas');
    t.wm.emit({ type: 'push', msg: { type: 'session_update', session: session('s1') } } as MainToRenderer);
    t.wm.toggleHud();
    t.wm.onWindows({ type: 'session_focus', sessionId: 's1' }, t.hud()!.contentsId);
    expect(t.hud()).toBeUndefined();
  });
  it('an unknown session or the brain is ignored', async () => {
    const t = setup({ displays: [D1, D2] });
    await t.wm.start('canvas');
    const canvas = t.live('canvas')[0]!;
    t.wm.onWindows({ type: 'session_focus', sessionId: 'nope' }, t.hud()!.contentsId);
    expect(t.sentTo(canvas, 'focus_session')).toEqual([]);
  });
});
