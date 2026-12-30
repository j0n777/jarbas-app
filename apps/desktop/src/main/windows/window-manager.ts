import { sanitize } from '@jarbas/client';
import type { SessionInfo, VoiceState } from '@jarbas/protocol';
import { type AuraState, IPC_MAIN_TO_AURA } from '../../shared/aura-ipc';
import { type AppearanceMode, type HudState, IPC_MAIN_TO_RENDERER, type MainToRenderer, type RendererToMain, type WindowsRendererMessage } from '../../shared/ipc';
import { isRendererUrl } from '../config';
import type { DockPlacement } from '../dock-placement';
import type { Log } from '../layout-store';
import { type PolicyAction, type PolicyEvent, type SessionWin, applyPolicy, auraVisible, voiceTargets } from './policy';
import { type HudPlan, type HudPrefs, displayLabel, hudEnabled, planHud, samePlan } from '../hud/logic';
import { MAX_TAGGED_ID, RENDERER_TYPES_FOR, type WindowKind, allowsDockRequest, allowsHudRequest, allowsIslandRequest, allowsMessage, allowsSessionRequest, hudPush, hudSessionList, ownSessionList, routeResponse, tagFits, tagRequest } from './routing';
import { fitToDisplays } from '../window-state';
import { ISLAND_BASE_H, type CollapseGate, dragIsland, gateWindow, islandBounds } from './island';
import { DOCK_HEIGHT, type Rect, TILE_GAP, clampToArea, dockBounds, overlaps, sessionArea, tileRects } from './tiling';

/** The canvas window's state is saved this long after the last move, resize or maximize. */
export const CANVAS_SAVE_MS = 300;

/*
 * Plan 3E: the owner of the windows and of the mode (spec §1). Electron reaches it only through the injected facades
 * (createWindow, screen, shortcuts), so every rule here runs under vitest with fakes. Pure decisions live in
 * tiling.ts, policy.ts and routing.ts; this class applies them.
 */

export interface DisplayLike {
  id: number;
  bounds: Rect;
  workArea: Rect;
}
export type DisplayEvent = 'display-added' | 'display-removed' | 'display-metrics-changed';
export interface ScreenLike {
  getAllDisplays(): DisplayLike[];
  getPrimaryDisplay(): DisplayLike;
  getDisplayMatching(r: Rect): DisplayLike;
  on(event: DisplayEvent, cb: () => void): void;
  off(event: DisplayEvent, cb: () => void): void;
}
export interface ShortcutsLike {
  register(accelerator: string, cb: () => void): boolean;
  unregisterAll(): void;
}
/** `loading`: the page started (re)loading (did-start-loading); `loaded`: it finished (did-finish-load). */
/** `resized` / `maximized` (also on leaving it): the canvas window's size or maximize state changed (its saved state). */
export type WindowEvent = 'closed' | 'moved' | 'resized' | 'maximized' | 'minimize' | 'restore' | 'focus' | 'loading' | 'loaded';
export interface WindowLike {
  readonly contentsId: number;
  load(url: string): void;
  show(): void;
  /** Shows it (a minimized one restored) without activating it: the keyboard focus stays where it is. */
  showInactive(): void;
  /** Raises it to the top of its z-order band without activating it. */
  moveTop(): void;
  hide(): void;
  focus(): void;
  minimize(): void;
  restore(): void;
  /** Maximizes it, or restores it when it already is maximized (the frameless canvas window's own button). */
  toggleMaximize(): void;
  /** Asks it to close (the 'close' event, which the canvas guards); not `destroy()`. */
  close(): void;
  isMinimized(): boolean;
  isMaximized(): boolean;
  /** The bounds the window has (or returns to) when not maximized or minimized. */
  getNormalBounds(): Rect;
  isVisible(): boolean;
  isFocused(): boolean;
  isDestroyed(): boolean;
  setBounds(r: Rect): void;
  getBounds(): Rect;
  setIgnoreMouseEvents(on: boolean): void;
  /**
   * Re-asserts the window's always-on-top band and puts it at the top of it (only the dock and the aura have one; a
   * no-op for the other kinds). The manager calls it on the dock after the auras appear, so the dock stays above them.
   */
  keepOnTop(): void;
  flashFrame(on: boolean): void;
  setTitle(title: string): void;
  send(channel: string, msg: unknown): void;
  /** Really closes it (mode switch, dismissal, quit); `isDestroyed()` is true right after. Never `close()`. */
  destroy(): void;
  /** Reloads the page (a restore replaced the files; the crash limiter). */
  reload(): void;
  on(event: WindowEvent, cb: () => void): void;
  /**
   * The user asked to close it (Alt+F4, the title bar): the manager decides — the adapter cancels the native close
   * (`preventDefault`) before calling back; only `destroy()` (mode switch, quit) really closes the window.
   */
  onCloseRequest(cb: () => void): void;
}
export interface WindowSpec {
  kind: WindowKind;
  url: string;
  /** Absent: the factory's default for the kind (the canvas: 1400×900). */
  bounds?: Rect;
  parent?: WindowLike;
  sessionId?: string;
  title?: string;
  displayId?: number;
  /** The HUD on a single display: an overlay over the canvas (focusable, always on top; Esc closes it). Absent: the HUD that fills a display of its own and never takes the focus. */
  hudOverlay?: boolean;
}
export interface WindowManagerOptions {
  createWindow(spec: WindowSpec): WindowLike;
  screen: ScreenLike;
  shortcuts: ShortcutsLike;
  urls: { canvas: string; crash: string; dock: string; aura: string; dialogs: string; hud?: string; island?: string; session(sessionId: string): string };
  /**
   * "Painel (HUD)": the saved choice (hud.json), where to save it, the CPU/memory service (started only while the HUD is on
   * screen) and, for tests, the displays the HUD plans with (default: the screen's). Absent: no HUD at all.
   */
  hud?: { prefs: HudPrefs; save(p: HudPrefs): void; stats: { start(): void; stop(): void }; displays?(): DisplayLike[] };
  /**
   * Island mode ("recolhido"): the saved horizontal position per display, where to save it, the "minimizar recolhe"
   * choice and a hook for what follows the state (the tray, the Computador bar). Absent: no island mode.
   */
  island?: { centers: Record<string, number>; save(centers: Record<string, number>): void; onMinimize(): boolean; onChange(collapsed: boolean): void };
  /** The native "Parar a sessão ou só fechar a janela?" (serialized by the caller). */
  askClose(title: string, parent: WindowLike): Promise<'stop' | 'close' | 'cancel'>;
  stopSession(sessionId: string): Promise<void>;
  listSessions(): Promise<readonly SessionInfo[]>;
  /** The dock's close: the app quits (like the canvas window). */
  onQuitRequest(): void;
  /**
   * The canvas page's own X button (frame_control close). True when it was handled (hidden to the tray); false: the
   * window closes as before. Native close requests (Alt+F4, taskkill) never come here: they quit.
   */
  onCloseButton?(w: WindowLike): boolean;
  /** Where the user left the canvas window last run (canvas-window.json): applied to the canvas window, fitted to the displays that exist now. */
  canvasWindow?: { x: number; y: number; w: number; h: number; maximized: boolean };
  /** The canvas window moved, was resized or (un)maximized: persist its state (fire and forget; the caller logs failures). */
  saveCanvasWindow?(s: { x: number; y: number; w: number; h: number; maximized: boolean }): void;
  /** Where the user left the dock last run (dock-placement.json); applied to the first dock only, if that display still exists. */
  dockPlacement?: DockPlacement;
  /** The user dropped the dock (or its display changed): persist the new placement (fire and forget; the caller logs failures). */
  saveDockPlacement?(p: DockPlacement): void;
  /** A canvas or dock "Mundo" view opened or went away (also when its page reloads or its window closes). */
  onWorldWatch?(viewer: 'canvas' | 'dock', on: boolean): void;
  /** A window finished loading: the caller resends the states (bridge, voice, routines, backup, external, appearance). */
  onLoaded(kind: WindowKind, w: WindowLike): void;
  now?(): number;
  setInterval?(fn: () => void, ms: number): () => void;
  log: Log;
}

export const SHORTCUT_FOCUS_DOCK = 'CommandOrControl+Shift+J';
export const IDLE_TICK_MS = 60_000;
export const DOCK_DEFAULT_WIDTH = 720;
const DIALOGS_W = 760;
const DIALOGS_H = 600;
const TITLE_MAX = 200;
/** Unanswered requests one session window may have in flight; past it new ones are refused (never evicted). */
export const MAX_PENDING_SESSION_REQUESTS = 256;
/** A dock within this many px of its display's centre counts as centred (stays centred as it resizes). */
const DOCK_CENTRED_PX = 4;
/**
 * After "Cancelar" on a session window's close question, that window's further close requests are ignored this long
 * (the autonomy confirmation's cooldown): a page closing itself in a loop cannot keep raising the native box.
 */
export const CLOSE_ASK_COOLDOWN_MS = 10_000;
const TERMINAL = new Set(['done', 'stopped', 'error']);
const DISPLAY_EVENTS: readonly DisplayEvent[] = ['display-added', 'display-removed', 'display-metrics-changed'];
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const realInterval = (fn: () => void, ms: number) => {
  const t = setInterval(fn, ms);
  return () => clearInterval(t);
};

interface Entry {
  kind: WindowKind;
  w: WindowLike;
  url: string;
  sessionId?: string;
  /** The page load: bumped when the page starts loading again; carried in every request tag (routing.ts). */
  gen: number;
}

export class WindowManager {
  readonly #o: WindowManagerOptions;
  #mode: AppearanceMode = 'canvas';
  readonly #wins = new Map<number, Entry>();
  /** The daemon's sessions as last seen (list or push): titles for voice targets, liveness for whoami/close. */
  #sessions = new Map<string, SessionInfo>();
  /**
   * The focus policy's view: one entry per live session window, plus the dismissed sessions ("Só fechar a janela"),
   * which survive mode switches until the daemon stops listing them.
   */
  #policy: SessionWin[] = [];
  #dockDisplayId: number | undefined;
  /** Last run's placement, consumed by the first dock that opens (later docks follow this run's drops). */
  #restoreDock: DockPlacement | undefined;
  /** The placement last handed to `saveDockPlacement` (an unchanged one is not written again). */
  #savedDock: string | undefined;
  #dockSize = { w: DOCK_DEFAULT_WIDTH, h: DOCK_HEIGHT };
  /** The dock's y as the user left it (undefined: where main put it); dock_resize grows from it and comes back to it. */
  #dockUserY: number | undefined;
  /** Main's own last dock_resize placement (a `moved` that lands exactly there is not the user's). */
  #dockSet: Rect | undefined;
  #lastAura: AuraState | undefined;
  /** "Painel (HUD)": the saved choice, the single-display overlay (never saved) and the plan the HUD window follows. */
  #hudPrefs: HudPrefs;
  #hudOverlay = false;
  #hudPlan: HudPlan = { kind: 'off' };
  #switching: Promise<void> = Promise.resolve();
  /** The last open of `#mode` failed mid-way: the next setMode to the same mode retries it. */
  #broken = false;
  #closed = false;
  readonly #asking = new Set<string>();
  /** Per session: no close question before this instant (set by "Cancelar"). */
  readonly #closeHeldUntil = new Map<string, number>();
  /**
   * Per session window (contents id): every request its gate let through and not yet answered, tagged id → request
   * type. An answer not in here never reaches the window; a `list_sessions` answer is filtered (ownSessionList).
   */
  readonly #sessionPending = new Map<number, Map<string, string>>();
  /** While a page's onLoaded runs: the fan-out reaches only that window (the others already have every state). */
  #only: number | undefined;
  readonly #stopTick: () => void;
  readonly #onDisplays = () => this.#displaysChanged();

  /** Island mode: on, and what comes back on restore (island.ts). */
  #collapsed = false;
  readonly #held = new Set<WindowLike>();
  readonly #gate: CollapseGate = { collapsed: () => this.#collapsed, held: this.#held };
  #islandDisplayId: number | undefined;
  #islandHeight = ISLAND_BASE_H;
  #islandCenters: Record<string, number>;

  constructor(o: WindowManagerOptions) {
    this.#o = o;
    this.#islandCenters = { ...o.island?.centers };
    this.#hudPrefs = o.hud?.prefs ?? { display: 'auto' };
    this.#restoreDock = o.dockPlacement;
    this.#savedDock = o.dockPlacement ? JSON.stringify(o.dockPlacement) : undefined;
    for (const ev of DISPLAY_EVENTS) o.screen.on(ev, this.#onDisplays);
    this.#stopTick = (o.setInterval ?? realInterval)(() => this.#tick(), IDLE_TICK_MS);
  }

  /** Sessions whose close question is held right now (tests: the holds must not pile up). */
  get closeHolds(): number {
    return this.#closeHeldUntil.size;
  }

  get mode(): AppearanceMode {
    return this.#mode;
  }

  /** The first windows, of the saved mode. */
  start(mode: AppearanceMode): Promise<void> {
    return this.#run(() => this.#enter(mode));
  }

  /**
   * Runtime switch (spec §1): the other mode's windows go, this mode's come; the daemon's sessions are untouched.
   * `force`: reopen even the current mode's windows (they are gone though no open failed: a second instance asks).
   */
  setMode(mode: AppearanceMode, force = false): Promise<void> {
    return this.#run(async () => {
      if (this.#closed || (mode === this.#mode && !this.#broken && !force)) return;
      // choosing a mode is asking to see it: out of island mode first
      this.restore();
      this.#closeAll();
      await this.#enter(mode);
    });
  }

  async #enter(mode: AppearanceMode): Promise<void> {
    this.#mode = mode;
    this.#broken = true;
    await this.#open(mode);
    this.#broken = false;
    // the HUD does not belong to a mode: it comes back after every switch (a switch closes every window)
    this.#hudSync();
  }

  #run(fn: () => Promise<void>): Promise<void> {
    const p = this.#switching.then(fn);
    this.#switching = p.catch((e) => this.#o.log('windows: switch failed', { error: errText(e) }));
    return p;
  }

  async #open(mode: AppearanceMode): Promise<void> {
    if (this.#closed) return;
    if (mode === 'canvas') {
      const saved = this.#o.canvasWindow;
      const bounds = saved ? fitToDisplays(saved, this.#o.screen.getAllDisplays().map((d) => d.workArea), this.#o.screen.getPrimaryDisplay().workArea) : undefined;
      const c = this.#add({ kind: 'canvas', url: this.#o.urls.canvas, ...(bounds ? { bounds } : {}) });
      if (saved?.maximized && !c.w.isMaximized()) c.w.toggleMaximize();
      this.#trackCanvasWindow(c.w);
      // the HUD fills the display that does NOT hold the canvas: it follows the canvas when it is moved to another display
      c.w.on('moved', () => this.#hudSync());
      c.w.show();
      return;
    }
    // where the user last dropped the dock (this process, else the last run's file), while that display exists; else the primary
    const saved = this.#restoreDock;
    this.#restoreDock = undefined;
    if (saved && this.#dockDisplayId === undefined) this.#dockDisplayId = saved.displayId;
    const home = this.#dockDisplay();
    this.#dockDisplayId = home.id;
    // a new dock starts at its display's top; the first one of a run returns to the y it was left at (that display only)
    this.#dockUserY = saved && saved.displayId === home.id ? saved.y : undefined;
    let place = dockBounds(home.workArea, this.#dockSize.w, this.#dockSize.h);
    if (this.#dockUserY !== undefined) place = clampToArea({ ...place, y: this.#dockUserY }, home.workArea);
    const dock = this.#add({ kind: 'dock', url: this.#o.urls.dock, bounds: place });
    this.#dockSet = dock.w.getBounds(); // where main put it: not a user's drop
    dock.w.on('moved', () => this.#dockMoved());
    dock.w.onCloseRequest(() => this.#o.onQuitRequest());
    dock.w.keepOnTop();
    dock.w.show();
    this.#openAuras();
    const dlg = this.#add({ kind: 'dialogs', url: this.#o.urls.dialogs, bounds: this.#dialogBounds(home.workArea), parent: dock.w });
    // The X only asks the page (Esc on its topmost dialog: busy and the pairing stay); the window is hidden solely on
    // the page's dialog_visible {open:false} — never here, or a modal it keeps would be stranded in a hidden window.
    dlg.w.onCloseRequest(() => dlg.w.send(IPC_MAIN_TO_RENDERER, { type: 'close_dialog' } satisfies MainToRenderer));
    if (!this.#o.shortcuts.register(SHORTCUT_FOCUS_DOCK, () => this.focusDock())) this.#o.log('windows: global shortcut unavailable');
    let list: readonly SessionInfo[] | undefined;
    try {
      list = await this.#o.listSessions();
    } catch (e) {
      this.#o.log('windows: list_sessions failed; windows open as sessions arrive', { error: errText(e) });
    }
    if (this.#closed || this.#mode !== 'system') return;
    // a list that threw keeps the sessions already known (no window lost to a transient failure)
    if (list) this.#setSessions(list);
    this.#openMissing();
    this.#retile();
  }

  /** A window for every live worker that has none and was not dismissed (history — done/stopped/error — gets none). */
  #openMissing(): void {
    for (const s of this.#workers()) if (!TERMINAL.has(s.status) && !this.#bySession(s.id) && !this.#dismissed(s.id)) this.#openSession(s);
  }

  /** Persists the canvas window's bounds and maximize state a moment after each change (moved + resized arrive together). */
  #trackCanvasWindow(w: WindowLike): void {
    const save = this.#o.saveCanvasWindow;
    if (!save) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      if (w.isDestroyed()) return;
      const b = w.getNormalBounds();
      if (b.w < 200 || b.h < 150) return;
      save({ x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h), maximized: w.isMaximized() });
    };
    const soon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, CANVAS_SAVE_MS);
    };
    for (const ev of ['moved', 'resized', 'maximized'] as const) w.on(ev, soon);
    w.on('closed', () => timer && clearTimeout(timer));
  }

  #add(spec: WindowSpec): Entry {
    const w = this.#o.createWindow(spec);
    if (spec.kind !== 'island') gateWindow(w, this.#gate);
    const e: Entry = { kind: spec.kind, w, url: spec.url, gen: 0, ...(spec.sessionId !== undefined ? { sessionId: spec.sessionId } : {}) };
    this.#wins.set(w.contentsId, e);
    w.on('closed', () => {
      if (this.#wins.get(w.contentsId) === e) {
        this.#wins.delete(w.contentsId);
        this.#sessionPending.delete(w.contentsId);
      }
      this.#unwatchWorld(spec.kind);
    });
    w.on('loading', () => {
      // the page starts over: a new load generation, so its old requests' answers never match the new page's tags
      // (the same ids — state:1, ui:1 — possibly for another request type); their tracking goes too
      e.gen++;
      this.#sessionPending.delete(w.contentsId);
      this.#unwatchWorld(spec.kind);
      // never a dialogs window on screen over a page that cannot answer yet (the new page re-reports dialog_visible)
      if (spec.kind === 'dialogs' && w.isVisible()) this.#hideDialogs(w);
    });
    w.on('loaded', () => {
      if (spec.kind === 'aura' && this.#lastAura) w.send(IPC_MAIN_TO_AURA, this.#lastAura);
      // what the caller resends goes to this page only
      const prev = this.#only;
      this.#only = w.contentsId;
      try {
        this.#o.onLoaded(spec.kind, w);
      } finally {
        this.#only = prev;
      }
    });
    if (spec.title !== undefined) w.setTitle(spec.title);
    w.load(spec.url);
    return e;
  }

  #closeAll(): void {
    this.#o.shortcuts.unregisterAll();
    this.#held.clear();
    if (this.#collapsed) {
      this.#collapsed = false;
      this.#o.island?.onChange(false);
    }
    for (const e of [...this.#wins.values()]) e.w.destroy();
    this.#wins.clear();
    this.#sessionPending.clear();
    this.#hudPlan = { kind: 'off' };
    this.#o.hud?.stats.stop();
    // the windows are gone: only the dismissals outlive the switch (no tick against a dead window)
    this.#policy = this.#policy.filter((p) => p.dismissed);
    this.#asking.clear();
    this.#closeHeldUntil.clear();
  }

  #byKind(kind: WindowKind): Entry[] {
    return [...this.#wins.values()].filter((e) => e.kind === kind && !e.w.isDestroyed());
  }

  #bySession(sessionId: string): Entry | undefined {
    return this.#byKind('session').find((e) => e.sessionId === sessionId);
  }

  // ---- aura ----

  #openAuras(): void {
    for (const d of this.#o.screen.getAllDisplays()) {
      const e = this.#add({ kind: 'aura', url: this.#o.urls.aura, bounds: d.bounds, displayId: d.id });
      // the whole display, taskbar included (spec §3): Windows shrinks a new window to the work area, so the bounds
      // are set again once it exists (every aura comes from here: first open and every display change)
      e.w.setBounds(d.bounds);
      e.w.setIgnoreMouseEvents(true);
      if (this.#lastAura && auraVisible(this.#lastAura)) e.w.show();
    }
    this.#dockOnTop();
  }

  /** The dock back on top of the always-on-top band: above the auras (the newest topmost window wins on Windows). */
  #dockOnTop(): void {
    this.#byKind('dock')[0]?.w.keepOnTop();
  }

  #aura(state: VoiceState): void {
    this.#lastAura = { type: 'aura_state', phase: state.phase, mic: state.mic };
    const visible = auraVisible(this.#lastAura);
    let shown = false;
    for (const e of this.#byKind('aura')) {
      if (visible && !e.w.isVisible()) {
        e.w.show();
        shown = true;
      } else if (!visible && e.w.isVisible()) e.w.hide();
      e.w.send(IPC_MAIN_TO_AURA, this.#lastAura);
    }
    if (shown) this.#dockOnTop();
  }

  // ---- main → renderer ----

  /** Fan-out by window kind; a `response` goes only to the window whose tag it carries. */
  emit(msg: MainToRenderer): boolean {
    const routed = routeResponse(msg);
    if (routed) {
      const e = this.#wins.get(routed.to);
      if (!e || e.w.isDestroyed()) {
        this.#sessionPending.get(routed.to)?.delete(msg.type === 'response' ? msg.id : '');
        this.#o.log('windows: response for a closed window dropped');
        return false;
      }
      if (routed.gen !== e.gen) {
        this.#o.log('windows: response for a previous load of the page dropped');
        return false;
      }
      let out = routed.msg;
      if (e.kind === 'session') {
        // Fail closed: a session window gets only answers to requests its gate let through, each exactly once.
        const pending = this.#sessionPending.get(routed.to);
        const reqType = msg.type === 'response' ? pending?.get(msg.id) : undefined;
        if (reqType === undefined || e.sessionId === undefined || msg.type !== 'response') {
          this.#o.log('windows: untracked response for a session window dropped');
          return false;
        }
        pending!.delete(msg.id);
        // A list: only its own session (by the registry id, never the page's word), no initialPrompt.
        if (reqType === 'list_sessions' && out.type === 'response' && out.ok) out = { ...out, result: ownSessionList(out.result, e.sessionId) };
      }
      // The HUD and the island list every session without the initialPrompt field (list hygiene).
      if ((e.kind === 'hud' || e.kind === 'island') && out.type === 'response' && out.ok) out = { ...out, result: hudSessionList(out.result) };
      e.w.send(IPC_MAIN_TO_RENDERER, out);
      return true;
    }
    if (msg.type === 'response') {
      this.#o.log('windows: untagged response dropped');
      return false;
    }
    this.#observe(msg);
    // the brain was asked to show a screen: it has to be on screen
    if (msg.type === 'push' && msg.msg.type === 'open_screen') this.restore();
    let sent = false;
    for (const e of [...this.#wins.values()]) {
      if (e.kind === 'aura' || e.w.isDestroyed()) continue;
      if (this.#only !== undefined && e.w.contentsId !== this.#only) continue;
      if (!allowsMessage(e.kind, msg, e.sessionId)) continue;
      e.w.send(IPC_MAIN_TO_RENDERER, e.kind === 'hud' || e.kind === 'island' ? hudPush(msg) : msg);
      sent = true;
    }
    return sent;
  }

  /** What the manager itself learns from the stream: the voice (aura, targets) and the sessions (windows, policy). */
  #observe(msg: MainToRenderer): void {
    if (msg.type === 'voice_state') return this.#aura(msg.state);
    if (msg.type === 'voice_utterance') {
      // outside the system mode nothing comes to the front, and a dismissal must not be silently cleared
      if (this.#mode !== 'system') return;
      for (const id of voiceTargets(msg.text, [...this.#sessions.values()])) this.#apply({ type: 'voice_target', sessionId: id, at: this.#now() });
      return;
    }
    if (msg.type !== 'push') return;
    const m = msg.msg;
    if (m.type === 'session_update') return this.#sessionUpdate(m.session);
    if (m.type === 'event') return this.#apply({ type: 'activity', sessionId: m.stored.sessionId, at: this.#now() });
    if (m.type === 'brain_request' && m.request.sessionId !== undefined && this.#mode === 'system') {
      this.#apply({ type: 'confirmation', sessionId: m.request.sessionId, at: this.#now() });
    }
  }

  // ---- sessions ----

  /** The daemon's whole list (control open, mode start): windows for the live workers, none for what is gone. */
  onSessionsListed(list: readonly SessionInfo[]): void {
    this.#setSessions(list);
    if (this.#mode !== 'system') return;
    for (const e of this.#byKind('session')) if (e.sessionId !== undefined && !this.#sessions.has(e.sessionId)) e.w.destroy();
    this.#openMissing();
    this.#retile();
  }

  /**
   * A fresh list from the daemon: ids it no longer lists go (from the policy too, dismissals included); for the rest the
   * newer of the list entry and a session_update received meanwhile wins (an older snapshot never overwrites it).
   */
  #setSessions(list: readonly SessionInfo[]): void {
    const next = new Map<string, SessionInfo>();
    for (const s of list) {
      const cur = this.#sessions.get(s.id);
      next.set(s.id, cur && cur.updatedAt > s.updatedAt ? cur : s);
    }
    this.#sessions = next;
    this.#policy = this.#policy.filter((p) => this.#sessions.has(p.sessionId));
  }

  #workers(): SessionInfo[] {
    return [...this.#sessions.values()].filter((s) => s.role === 'worker').sort((a, b) => a.createdAt - b.createdAt);
  }

  #dismissed(sessionId: string): boolean {
    return this.#policy.some((w) => w.sessionId === sessionId && w.dismissed);
  }

  #sessionUpdate(s: SessionInfo): void {
    this.#sessions.set(s.id, s);
    if (this.#mode !== 'system' || s.role !== 'worker') return;
    const e = this.#bySession(s.id);
    if (e) {
      e.w.setTitle(cleanTitle(s.title));
      this.#apply({ type: 'activity', sessionId: s.id, at: this.#now() });
      return;
    }
    if (TERMINAL.has(s.status) || this.#dismissed(s.id)) return;
    this.#openSession(s);
    this.#retile();
  }

  /** The only place a session window is created, and so the only place `opened` (which clears a dismissal) is applied. */
  /**
   * Main opens it on its own (mode start, the daemon's list, a session_update, a confirmation): always inactive — never
   * the keyboard (the user may be typing in another terminal). Only the user's own requests (a spoken title, the dock's
   * session_focus) then focus it, in #act.
   */
  #openSession(s: SessionInfo): Entry {
    const e = this.#add({ kind: 'session', url: this.#o.urls.session(s.id), sessionId: s.id, title: cleanTitle(s.title) });
    e.w.on('minimize', () => this.#apply({ type: 'minimized', sessionId: s.id }));
    e.w.on('restore', () => this.#apply({ type: 'restored', sessionId: s.id, at: this.#now() }));
    // a window the user is reading is not idle
    e.w.on('focus', () => this.#apply({ type: 'activity', sessionId: s.id, at: this.#now() }));
    e.w.on('closed', () => this.#forget(s.id));
    // a native box that fails (rejects) is logged by its error name only, never an unhandled rejection
    e.w.onCloseRequest(() => void this.#askClose(e).catch((err) => this.#o.log('windows: close question failed', { error: err instanceof Error ? err.name : 'unknown' })));
    this.#apply({ type: 'opened', sessionId: s.id, at: this.#now() });
    e.w.showInactive();
    return e;
  }

  /** A session window is gone: its policy entry goes too, unless it was dismissed or another window took its place. */
  #forget(sessionId: string): void {
    if (this.#bySession(sessionId)) return;
    this.#closeHeldUntil.delete(sessionId);
    this.#policy = this.#policy.filter((p) => p.sessionId !== sessionId || p.dismissed);
  }

  /** "Parar a sessão ou só fechar a janela?" — a finished session just closes; one question per window at a time. */
  async #askClose(e: Entry): Promise<void> {
    const id = e.sessionId;
    if (id === undefined) return;
    const s = this.#sessions.get(id);
    if (!s || TERMINAL.has(s.status)) return this.#dismiss(e);
    if (this.#asking.has(id)) return;
    if (this.#now() < (this.#closeHeldUntil.get(id) ?? 0)) return this.#o.log('windows: close question held (cooldown after Cancelar)');
    this.#asking.add(id);
    try {
      const r = await this.#o.askClose(cleanTitle(s.title), e.w);
      if (r === 'cancel') {
        this.#closeHeldUntil.set(id, this.#now() + CLOSE_ASK_COOLDOWN_MS);
        return;
      }
      // the user's "Parar" stands even if the window went meanwhile (mode switch, list)
      if (r === 'stop') await this.#o.stopSession(id).catch((err) => this.#o.log('windows: stop_session failed', { error: errText(err) }));
      if (!e.w.isDestroyed()) this.#dismiss(e);
    } finally {
      this.#asking.delete(id);
    }
  }

  #dismiss(e: Entry): void {
    if (e.sessionId !== undefined) this.#apply({ type: 'dismissed', sessionId: e.sessionId });
    e.w.destroy();
    this.#retile();
  }

  #retile(): void {
    if (this.#mode !== 'system') return;
    const area = sessionArea(this.#dockDisplay().workArea, true);
    const order = new Map(this.#workers().map((s, i) => [s.id, i]));
    const entries = this.#byKind('session').sort((a, b) => (order.get(a.sessionId ?? '') ?? 0) - (order.get(b.sessionId ?? '') ?? 0));
    const rects = tileRects(area, entries.length);
    entries.forEach((e, i) => e.w.setBounds(rects[i]!));
  }

  // ---- policy ----

  #apply(ev: PolicyEvent): void {
    const r = applyPolicy(this.#policy, ev);
    this.#policy = r.wins;
    for (const a of r.actions) this.#act(a);
  }

  #act(a: PolicyAction): void {
    if (this.#mode !== 'system') return;
    if (a.kind === 'minimize') return void this.#bySession(a.sessionId)?.w.minimize();
    // A confirmation (flash) is not the user's doing: the window comes up WITHOUT taking the keyboard (the user may be
    // typing in another session's terminal: the rest of a command and its Enter must never land in this one) — shown
    // inactive (on Windows that also restores a minimized window without activating it; restore() would activate),
    // raised, flashing. Only the user's own requests (a spoken title, the dock's session_focus) focus it.
    const quiet = a.flash;
    let e = this.#bySession(a.sessionId);
    if (!e) {
      const s = this.#sessions.get(a.sessionId);
      if (!s || s.role !== 'worker' || TERMINAL.has(s.status)) return;
      e = this.#openSession(s);
      this.#retile();
    }
    if (quiet) {
      e.w.showInactive();
      e.w.moveTop();
      e.w.flashFrame(true);
      return;
    }
    if (e.w.isMinimized()) e.w.restore();
    e.w.show();
    e.w.focus();
  }

  #tick(): void {
    for (const [id, until] of this.#closeHeldUntil) if (this.#now() >= until) this.#closeHeldUntil.delete(id);
    // hidden by island mode is not idle
    if (this.#collapsed) return;
    const now = this.#now();
    // a window the user is in right now is not idle, however long they have been reading it
    for (const e of this.#byKind('session')) if (e.sessionId !== undefined && e.w.isFocused()) this.#apply({ type: 'activity', sessionId: e.sessionId, at: now });
    this.#apply({ type: 'tick', now });
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  /** Diagnostics (and tests): the sessions the focus policy currently tracks. */
  trackedSessions(): readonly string[] {
    return this.#policy.map((p) => p.sessionId);
  }

  // ---- renderer → main (window messages) ----

  onWindows(msg: WindowsRendererMessage, contentsId: number): void {
    const e = this.#wins.get(contentsId);
    if (!e || e.w.isDestroyed()) return;
    switch (msg.type) {
      case 'dialog_open': {
        if (e.kind !== 'dock') return;
        // the kind (and a tab of the closed list) only: no path or id is relayed from the dock to the dialogs page
        this.#byKind('dialogs')[0]?.w.send(IPC_MAIN_TO_RENDERER, { type: 'open_dialog', kind: msg.kind, ...(msg.tab !== undefined ? { tab: msg.tab } : {}) } satisfies MainToRenderer);
        return;
      }
      case 'dialog_visible': {
        if (e.kind !== 'dialogs') return;
        if (!msg.open) return this.#hideDialogs(e.w);
        e.w.setBounds(this.#dialogBounds(this.#dockDisplay().workArea));
        e.w.show();
        e.w.focus();
        return;
      }
      case 'dock_resize': {
        if (e.kind !== 'dock') return;
        this.#dockSize = { w: msg.width, h: msg.height };
        // where the user left it, on the display it is on: anchored to the nearer edge (a dock dropped at the left
        // grows rightwards, one at the right leftwards), centred if it was centred, kept at its top, inside the work
        // area — re-centred only by a mode switch or a display change
        const cur = e.w.getBounds();
        const area = this.#o.screen.getDisplayMatching(cur).workArea;
        const size = dockBounds(area, msg.width, msg.height);
        const offCentre = cur.x + cur.w / 2 - (area.x + area.w / 2);
        const x = Math.abs(offCentre) <= DOCK_CENTRED_PX ? size.x : offCentre < 0 ? cur.x : cur.x + cur.w - size.w;
        // the y the user chose (not the one a tall menu or card list pushed up to fit): growing may lift the dock,
        // shrinking puts it back where it was dropped
        // a position main did not set is the user's, even before `moved` arrives (on Windows it fires only when a drag
        // ends: a resize during the drag must not snap the dock back)
        if (!this.#isDockSet(cur)) this.#dockUserY = cur.y;
        const next = clampToArea({ x, y: this.#dockUserY ?? cur.y, w: size.w, h: size.h }, area);
        this.#dockSet = next;
        e.w.setBounds(next);
        return;
      }
      case 'session_focus':
        // the dock's session list, or "Ver sessão" in a task's card (the dialogs window)
        if ((e.kind === 'dock' || e.kind === 'dialogs') && this.#mode === 'system') this.#apply({ type: 'voice_target', sessionId: msg.sessionId, at: this.#now() });
        else if (e.kind === 'hud') this.#hudFocusSession(msg.sessionId);
        else if (e.kind === 'island') this.#islandFocusSession(msg.sessionId);
        return;
      case 'hud_set':
        if (e.kind === 'canvas' || e.kind === 'dialogs') this.#hudSet(msg);
        return;
      case 'hud_toggle':
        if (e.kind === 'canvas' || e.kind === 'dialogs') this.toggleHud();
        return;
      case 'hud_close':
        // the overlay's own Esc (a HUD that fills its own display has no focus to press it in)
        if (e.kind === 'hud' && this.#hudOverlay) {
          this.#hudOverlay = false;
          this.#hudSync();
        }
        return;
      case 'frame_control': {
        // the canvas window has no native title bar: its page draws the buttons (no other kind sends this)
        if (e.kind !== 'canvas') return;
        if (msg.action === 'minimize') {
          if (this.#o.island?.onMinimize()) this.collapse();
          else e.w.minimize();
        }
        else if (msg.action === 'toggle_maximize') e.w.toggleMaximize();
        else if (!this.#o.onCloseButton?.(e.w)) e.w.close();
        return;
      }
      case 'island_collapse':
        if (e.kind === 'canvas' || e.kind === 'dock' || e.kind === 'hud') this.collapse();
        return;
      case 'island_restore': {
        if (e.kind !== 'island') return;
        this.restore({ open: true });
        if (msg.then === 'menu') this.emit({ type: 'open_menu' });
        else if (msg.then === 'hud') this.showHud();
        return;
      }
      case 'island_size': {
        if (e.kind !== 'island') return;
        this.#islandHeight = msg.height;
        this.#placeIsland();
        return;
      }
      case 'world_watch':
        if (e.kind === 'canvas' || e.kind === 'dock') this.#o.onWorldWatch?.(e.kind, msg.on);
        return;
      case 'island_hit':
        // the transparent area around the pill lets the mouse through; over the pill it takes it
        if (e.kind === 'island') e.w.setIgnoreMouseEvents(!msg.on);
        return;
      case 'island_drag': {
        if (e.kind !== 'island') return;
        const d = this.#islandDisplay();
        const next = dragIsland(d.workArea, e.w.getBounds(), msg.dx);
        this.#islandCenters = { ...this.#islandCenters, [String(d.id)]: next.center };
        e.w.setBounds(next.bounds);
        if (msg.done) this.#o.island?.save(this.#islandCenters);
        return;
      }
      case 'app_quit':
        // "Sair do Jarbas": only the canvas and the dock offer it (routing.ts); the quit is graceful (before-quit in main)
        if (e.kind === 'canvas' || e.kind === 'dock') this.#o.onQuitRequest();
        return;
      case 'session:whoami': {
        if (e.kind !== 'session' || e.sessionId === undefined) return;
        if (!this.#sessions.has(e.sessionId)) {
          this.#o.log('windows: whoami for a session the daemon no longer lists; closing');
          e.w.destroy();
          return;
        }
        e.w.send(IPC_MAIN_TO_RENDERER, { type: 'session_id', sessionId: e.sessionId } satisfies MainToRenderer);
        return;
      }
    }
  }

  /** The sender filter: a registered window's own main frame, showing that window's page (query/hash ignored). */
  identify(contentsId: number, frameUrl: string, isMainFrame: boolean): { kind: WindowKind; sessionId?: string } | undefined {
    const e = this.#wins.get(contentsId);
    if (!e || e.w.isDestroyed() || !isMainFrame || e.kind === 'aura') return undefined;
    if (!isRendererUrl(frameUrl, e.url)) return undefined;
    return { kind: e.kind, ...(e.sessionId !== undefined ? { sessionId: e.sessionId } : {}) };
  }

  accepts(kind: WindowKind, type: RendererToMain['type']): boolean {
    return RENDERER_TYPES_FOR[kind].has(type);
  }

  /**
   * The renderer gate, after `identify` and the strict parse, before `tagRequest` and the Bridge: the kind's allowlist,
   * and for a session window each daemon request checked against its registry session (allowsSessionRequest). A refused
   * request is answered with an error so the page's promise settles; the log names the type only, never the content.
   */
  admits(who: { kind: WindowKind; sessionId?: string }, msg: RendererToMain, contentsId: number): boolean {
    if (!this.accepts(who.kind, msg.type)) {
      this.#o.log('windows: message not allowed for this window kind', { kind: who.kind });
      return false;
    }
    // an id too long to carry its window's tag would fail the Bridge's own parse unanswered: refused here, answered
    const gen = this.generation(contentsId);
    if ((msg.type === 'request' || msg.type === 'pick-folder') && !tagFits(msg, contentsId, gen)) {
      return this.#refuse(contentsId, msg.id, 'windows: request refused (its id is too long to carry the window tag)');
    }
    // the HUD only reads: its lists, nothing that changes the daemon (the answer to an allowed one goes back by its tag)
    if (who.kind === 'hud' && msg.type === 'request') {
      if (allowsHudRequest(msg.req.type)) return true;
      return this.#refuse(contentsId, msg.id, `windows: request ${msg.req.type} refused for the HUD`);
    }
    if (who.kind === 'island') {
      // the island's only voice setting is the microphone's mute
      if (msg.type === 'voice_set' && Object.keys(msg).some((k) => k !== 'type' && k !== 'muted')) {
        this.#o.log('windows: voice_set other than the mute refused for the island');
        return false;
      }
      if (msg.type === 'request') {
        if (allowsIslandRequest(msg.req.type)) return true;
        return this.#refuse(contentsId, msg.id, `windows: request ${msg.req.type} refused for the island`);
      }
    }
    if (who.kind === 'dock' && msg.type === 'request') {
      if (allowsDockRequest(msg.req.type)) return true;
      return this.#refuse(contentsId, msg.id, `windows: request ${msg.req.type} refused for the dock`);
    }
    if (who.kind !== 'session' || msg.type !== 'request') return true;
    const req = msg.req as { type: string; sessionId?: unknown };
    const scoped = { type: req.type, ...(typeof req.sessionId === 'string' ? { sessionId: req.sessionId } : {}) };
    if (who.sessionId !== undefined && allowsSessionRequest(who.sessionId, scoped)) {
      // Fail closed: every admitted request is tracked; an id already pending (any type) or a full table is refused.
      const tagged = tagRequest(msg, contentsId, gen);
      const pending = this.#sessionPending.get(contentsId) ?? new Map<string, string>();
      if (tagged.type !== 'request' || pending.has(tagged.id)) return this.#refuse(contentsId, msg.id, `windows: request ${req.type} refused for a session window (id already pending)`);
      if (pending.size >= MAX_PENDING_SESSION_REQUESTS) return this.#refuse(contentsId, msg.id, `windows: request ${req.type} refused for a session window (too many pending)`);
      pending.set(tagged.id, req.type);
      this.#sessionPending.set(contentsId, pending);
      return true;
    }
    return this.#refuse(contentsId, msg.id, `windows: request ${req.type} refused for a session window`);
  }

  /** The dialogs window goes off screen; the focus goes back to the dock only if it had it (never stolen from another window). */
  #hideDialogs(w: WindowLike): void {
    const hadFocus = w.isFocused();
    w.hide();
    if (hadFocus) this.focusDock();
  }

  /** A refused session-window request: logged (type only) and answered with an error so the page's promise settles. */
  #refuse(contentsId: number, id: string, log: string, error = 'pedido não permitido nesta janela'): false {
    this.#o.log(log);
    const e = this.#wins.get(contentsId);
    if (e && !e.w.isDestroyed()) e.w.send(IPC_MAIN_TO_RENDERER, { type: 'response', id, ok: false, error } satisfies MainToRenderer);
    return false;
  }

  /**
   * A message from a registered window that failed the strict parse (main parses before the gate): a request with a
   * usable id is still answered, so the page's promise settles — the Bridge's own answer when it parsed first.
   */
  answerInvalid(raw: unknown, contentsId: number): void {
    const r = raw as { type?: unknown; id?: unknown } | null;
    if (!r || typeof r !== 'object' || r.type !== 'request' || typeof r.id !== 'string' || r.id.length === 0 || r.id.length > MAX_TAGGED_ID) return;
    this.#refuse(contentsId, r.id, 'windows: invalid request answered', 'pedido não permitido');
  }

  /** Requests admitted for session windows and not yet answered (all windows). */
  pendingSessionRequests(): number {
    let n = 0;
    for (const m of this.#sessionPending.values()) n += m.size;
    return n;
  }

  /** The pages a web contents may navigate to: its own, plus the crash page (not for the aura). */
  pagesFor(contentsId: number): readonly string[] {
    const e = this.#wins.get(contentsId);
    if (!e) return [];
    return e.kind === 'aura' ? [e.url] : [e.url, this.#o.urls.crash];
  }

  // ---- focus ----

  /** The voice's wake, a second instance: the canvas window (restored) or the dock. */
  focusMain(): void {
    // island mode stays: a wake by voice grows the island, it does not bring the windows back (restore does)
    if (this.#collapsed) return;
    const e = this.#mode === 'canvas' ? this.#byKind('canvas')[0] : this.#byKind('dock')[0];
    if (!e) return;
    if (e.w.isMinimized()) e.w.restore();
    e.w.show();
    e.w.focus();
  }

  focusDock(): void {
    this.#byKind('dock')[0]?.w.focus();
  }

  isFocused(): boolean {
    return [...this.#wins.values()].some((e) => !e.w.isDestroyed() && e.w.isFocused());
  }

  windows(kind: WindowKind): readonly WindowLike[] {
    return this.#byKind(kind).map((e) => e.w);
  }

  /** The current page load of a window (0 for its first load or an unknown contents): the tag's generation. */
  generation(contentsId: number): number {
    return this.#wins.get(contentsId)?.gen ?? 0;
  }

  /** A window the user can act from is alive: the canvas, or the dock. False after a switch that failed to open them. */
  hasMainWindow(): boolean {
    return this.#byKind('canvas').length > 0 || this.#byKind('dock').length > 0;
  }

  /** The registered window behind a web contents (a native dialog's parent: the window that asked), never an aura. */
  windowFor(contentsId: number): WindowLike | undefined {
    const e = this.#wins.get(contentsId);
    return e && e.kind !== 'aura' && !e.w.isDestroyed() ? e.w : undefined;
  }

  /** Plan 3S-1's afterRestore: every page starts over (the aura has no state to reload). True when any was reloaded. */
  reloadPages(): boolean {
    let any = false;
    for (const e of [...this.#wins.values()]) {
      if (e.kind === 'aura' || e.w.isDestroyed()) continue;
      e.w.reload();
      any = true;
    }
    return any;
  }

  // ---- displays ----

  #dockDisplay(): DisplayLike {
    const all = this.#o.screen.getAllDisplays();
    return all.find((d) => d.id === this.#dockDisplayId) ?? this.#o.screen.getPrimaryDisplay();
  }

  #dialogBounds(workArea: Rect): Rect {
    const w = Math.min(DIALOGS_W, workArea.w);
    const h = Math.min(DIALOGS_H, Math.max(0, workArea.h - DOCK_HEIGHT - TILE_GAP));
    return { x: workArea.x + Math.floor((workArea.w - w) / 2), y: workArea.y + DOCK_HEIGHT + TILE_GAP, w, h };
  }

  /** Whether the dock is exactly where main last put it (creation, dock_resize, a display change). */
  #isDockSet(b: Rect): boolean {
    const s = this.#dockSet;
    return !!s && b.x === s.x && b.y === s.y && b.w === s.w && b.h === s.h;
  }

  #dockMoved(): void {
    const dock = this.#byKind('dock')[0];
    if (!dock) return;
    // a move main did not make (its own setBounds may report one too) is the user's drop: that y is remembered
    const b = dock.w.getBounds();
    const drop = !this.#isDockSet(b);
    if (drop) this.#dockUserY = b.y;
    const d = this.#o.screen.getDisplayMatching(dock.w.getBounds());
    const moved = d.id !== this.#dockDisplayId;
    if (moved) {
      this.#dockDisplayId = d.id;
      this.#retile();
      this.#hudSync();
    }
    if (drop || moved) this.#persistDock();
  }

  /** Hands the dock's monitor and y to the caller's store when they changed (the next run opens the dock there). */
  #persistDock(): void {
    if (this.#dockDisplayId === undefined || !this.#o.saveDockPlacement) return;
    const p: DockPlacement = { displayId: this.#dockDisplayId, ...(this.#dockUserY !== undefined ? { y: Math.round(this.#dockUserY) } : {}) };
    const key = JSON.stringify(p);
    if (key === this.#savedDock) return;
    this.#savedDock = key;
    this.#o.saveDockPlacement(p);
  }

  #displaysChanged(): void {
    if (this.#closed) return;
    this.#systemDisplaysChanged();
    this.#placeIsland();
    // a display added or removed: the HUD's default, its display and its fallback are decided again (never off-screen)
    this.#hudSync();
  }

  #systemDisplaysChanged(): void {
    if (this.#mode !== 'system') return;
    for (const e of this.#byKind('aura')) e.w.destroy();
    this.#openAuras();
    const dock = this.#byKind('dock')[0];
    if (dock) {
      const displays = this.#o.screen.getAllDisplays();
      const on = displays.find((d) => overlaps(d.workArea, dock.w.getBounds()));
      const target = on ?? this.#o.screen.getPrimaryDisplay();
      this.#dockDisplayId = target.id;
      // any display change: the remembered y may belong to a display that moved, shrank or went away
      this.#dockUserY = undefined;
      if (!on) {
        dock.w.setBounds(dockBounds(target.workArea, this.#dockSize.w, this.#dockSize.h));
        this.#dockSet = dock.w.getBounds();
      }
      this.#persistDock();
    }
    this.#retile();
  }

  // ---- HUD (painel de comando) ----

  #hudDisplays(): DisplayLike[] {
    return this.#o.hud?.displays?.() ?? this.#o.screen.getAllDisplays();
  }

  /** The display that holds what the user works in: the canvas window (canvas mode) or the dock (system mode). */
  #workDisplayId(): number | undefined {
    if (this.#mode === 'system') return this.#byKind('dock')[0] ? this.#dockDisplay().id : undefined;
    const c = this.#byKind('canvas')[0];
    return c ? this.#o.screen.getDisplayMatching(c.w.getBounds()).id : undefined;
  }

  #hudPlanNow(): HudPlan {
    const displays = this.#hudDisplays();
    const primary = this.#o.screen.getPrimaryDisplay();
    return planHud({ displays, primary: displays.find((d) => d.id === primary.id) ?? displays[0] ?? primary, canvasDisplayId: this.#workDisplayId(), prefs: this.#hudPrefs, overlayOpen: this.#hudOverlay });
  }

  /** Makes the HUD window what the plan says: created, moved to its display, re-created when its kind changes, or gone. Idempotent. */
  #hudSync(): void {
    const url = this.#o.urls.hud;
    if (!this.#o.hud || !url || this.#closed) return;
    const plan = this.#hudPlanNow();
    const cur = this.#byKind('hud')[0];
    if (cur && samePlan(plan, this.#hudPlan)) {
      this.#emitHudState();
      return;
    }
    if (cur) cur.w.destroy();
    this.#hudPlan = plan;
    if (plan.kind === 'off') {
      this.#o.hud.stats.stop();
      this.#emitHudState();
      return;
    }
    const overlay = plan.kind === 'overlay';
    const e = this.#add({ kind: 'hud', url, bounds: plan.display.bounds, displayId: plan.display.id, hudOverlay: overlay });
    // the whole display (Windows shrinks a new window to the work area: set again once it exists, like the aura)
    e.w.setBounds(plan.display.bounds);
    e.w.on('closed', () => {
      if (this.#byKind('hud').length === 0) this.#o.hud?.stats.stop();
    });
    // CPU/memory only while the window is on screen (a minimized HUD costs nothing)
    e.w.on('minimize', () => this.#o.hud?.stats.stop());
    e.w.on('restore', () => this.#o.hud?.stats.start());
    e.w.onCloseRequest(() => {
      // Alt+F4 on the overlay hides it; on a HUD of its own display it turns the saved switch off
      if (this.#hudOverlay) this.#hudOverlay = false;
      else {
        this.#hudPrefs = { ...this.#hudPrefs, enabled: false };
        this.#o.hud?.save(this.#hudPrefs);
      }
      this.#hudSync();
    });
    if (overlay) {
      e.w.keepOnTop();
      e.w.show();
      e.w.focus();
    } else {
      // never takes the keyboard: the user is working on the other display
      e.w.showInactive();
    }
    if (!this.#collapsed) this.#o.hud.stats.start();
    this.#emitHudState();
  }

  /** The saved choice from the dialog: on/off and the display (a display that does not exist is refused; `auto` always goes). */
  #hudSet(m: { enabled?: boolean; display?: 'auto' | number }): void {
    if (m.display !== undefined && m.display !== 'auto' && !this.#hudDisplays().some((d) => d.id === m.display)) {
      this.#o.log('windows: hud_set for a display that does not exist ignored');
      return this.#emitHudState();
    }
    this.#hudPrefs = { ...this.#hudPrefs, ...(m.enabled !== undefined ? { enabled: m.enabled } : {}), ...(m.display !== undefined ? { display: m.display } : {}) };
    this.#o.hud?.save(this.#hudPrefs);
    this.#hudSync();
    this.#emitHudState();
  }

  /** The shortcut, the tray and the dialog's button: with 2+ displays the saved switch flips; with one the overlay opens or closes (never saved). */
  toggleHud(): void {
    if (!this.#o.hud || this.#closed) return;
    // asked for while collapsed: the user wants to see it, not to flip what is hidden
    if (this.#collapsed) {
      this.restore();
      return this.showHud();
    }
    const displays = this.#hudDisplays();
    if (displays.length >= 2) {
      this.#hudPrefs = { ...this.#hudPrefs, enabled: !hudEnabled(this.#hudPrefs, displays.length) };
      this.#o.hud.save(this.#hudPrefs);
    } else {
      this.#hudOverlay = !this.#hudOverlay;
    }
    this.#hudSync();
  }

  /** The HUD on screen (the island's "painel"): nothing changes when it already is. */
  showHud(): void {
    if (this.#byKind('hud').length === 0) this.toggleHud();
  }

  /** What the "Painel (HUD)" dialog shows. */
  hudState(): HudState {
    const displays = this.#hudDisplays();
    const primaryId = this.#o.screen.getPrimaryDisplay().id;
    return {
      enabled: hudEnabled(this.#hudPrefs, displays.length),
      display: this.#hudPrefs.display,
      displays: displays.map((d, i) => ({ id: d.id, label: displayLabel(d, i, d.id === primaryId), primary: d.id === primaryId })),
      visible: this.#hudPlan.kind !== 'off' && this.#byKind('hud').length > 0,
      single: displays.length < 2,
    };
  }

  /** Sends `hud_state` to the windows that show the dialog (routing.ts). */
  #emitHudState(): void {
    if (!this.#o.hud) return;
    this.emit({ type: 'hud_state', state: this.hudState() });
  }

  /** The state again to the page that just loaded (main's onLoaded; the fan-out reaches only that window). */
  emitHudState(): void {
    this.#emitHudState();
  }

  /** A click on a session panel of the HUD: that session's window comes forward (system mode), or the canvas shows it (canvas mode). */
  #hudFocusSession(sessionId: string): void {
    const s = this.#sessions.get(sessionId);
    if (!s || s.role !== 'worker') return;
    // the single-display overlay covers the canvas: it gets out of the way first
    if (this.#hudOverlay) {
      this.#hudOverlay = false;
      this.#hudSync();
    }
    if (this.#mode === 'system') return this.#apply({ type: 'voice_target', sessionId, at: this.#now() });
    this.focusMain();
    this.#byKind('canvas')[0]?.w.send(IPC_MAIN_TO_RENDERER, { type: 'focus_session', sessionId } satisfies MainToRenderer);
  }

  // ---- island mode ----

  /** A click on a session in the island: everything comes back first, then that session is brought to the front. */
  #unwatchWorld(kind: WindowKind): void {
    if (kind === 'canvas' || kind === 'dock') this.#o.onWorldWatch?.(kind, false);
  }

  #islandFocusSession(sessionId: string): void {
    if (this.#sessions.get(sessionId)?.role !== 'worker') return;
    this.restore({ open: true });
    this.#hudFocusSession(sessionId);
  }

  get collapsed(): boolean {
    return this.#collapsed;
  }

  /** Every window on screen is put away (sessions, voice and routines go on) and the island shows. */
  collapse(): void {
    const url = this.#o.urls.island;
    if (this.#closed || this.#collapsed || !this.#o.island || !url || !this.hasMainWindow()) return;
    this.#islandDisplayId = this.#workDisplayId();
    this.#collapsed = true;
    for (const e of this.#wins.values()) {
      if (e.w.isDestroyed() || !e.w.isVisible() || e.w.isMinimized()) continue;
      e.w.hide();
      this.#held.add(e.w);
    }
    this.#o.hud?.stats.stop();
    this.#islandHeight = ISLAND_BASE_H;
    const d = this.#islandDisplay();
    const island = this.#add({ kind: 'island', url, bounds: islandBounds(d.workArea, this.#islandHeight, this.#islandCenters[String(d.id)]), displayId: d.id });
    island.w.onCloseRequest(() => this.restore({ open: true }));
    // a page that keeps crashing is destroyed by the factory: never left with no window at all (restore() and close()
    // leave island mode before destroying it, so their own destroy does nothing here)
    island.w.on('closed', () => {
      if (this.#collapsed) this.restore({ open: true });
    });
    island.w.setIgnoreMouseEvents(true);
    island.w.keepOnTop();
    island.w.showInactive();
    this.#o.island.onChange(true);
  }

  /**
   * Out of island mode: what was on screen comes back, and only that. `open`: the user asked for the Jarbas itself, so
   * the main window comes up even if it was not on screen (closed to the tray).
   */
  restore({ open = false }: { open?: boolean } = {}): void {
    if (!this.#collapsed) {
      if (open) this.focusMain();
      return;
    }
    this.#collapsed = false;
    const back = [...this.#wins.values()].filter((e) => this.#held.has(e.w) && !e.w.isDestroyed());
    this.#held.clear();
    for (const e of this.#byKind('island')) e.w.destroy();
    for (const e of back) {
      // show() keeps a maximized canvas maximized; the rest comes back without taking the keyboard
      if (e.kind === 'canvas' || e.kind === 'dialogs' || (e.kind === 'hud' && this.#hudOverlay)) e.w.show();
      else e.w.showInactive();
    }
    this.#dockOnTop();
    if (this.#byKind('hud').length > 0) this.#o.hud?.stats.start();
    // the time away does not count: no session window is minimized for it
    const now = this.#now();
    for (const p of [...this.#policy]) this.#apply({ type: 'activity', sessionId: p.sessionId, at: now });
    this.#hudSync();
    this.#o.island?.onChange(false);
    if (open || back.some((e) => e.kind === 'canvas' || e.kind === 'dock')) this.focusMain();
  }

  toggleIsland(): void {
    if (this.#collapsed) this.restore();
    else this.collapse();
  }

  #islandDisplay(): DisplayLike {
    return this.#o.screen.getAllDisplays().find((d) => d.id === this.#islandDisplayId) ?? this.#o.screen.getPrimaryDisplay();
  }

  #placeIsland(): void {
    const e = this.#byKind('island')[0];
    if (!e) return;
    const d = this.#islandDisplay();
    e.w.setBounds(islandBounds(d.workArea, this.#islandHeight, this.#islandCenters[String(d.id)]));
  }

  /** App quit: everything goes; no shortcut, no listener, no tick survives. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopTick();
    for (const ev of DISPLAY_EVENTS) this.#o.screen.off(ev, this.#onDisplays);
    this.#closeAll();
  }
}

/** A session title for a native title bar: the shared sanitizer (controls, bidi marks, variation selectors out), bounded. */
const cleanTitle = (title: string): string => sanitize(title, TITLE_MAX) || 'sessão';
