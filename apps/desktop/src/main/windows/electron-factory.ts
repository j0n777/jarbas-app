import { BrowserWindow, type BrowserWindowConstructorOptions, Menu, dialog, globalShortcut, screen } from 'electron';
import { OPAQUE_WINDOW } from '../appearance';
import { CrashLimiter, secureWebPreferences } from '../config';
import { installContextMenu } from '../context-menu';
import type { Log } from '../layout-store';
import { nativeDialog } from './native-queue';
import type { Rect } from './tiling';
import type { DisplayEvent, DisplayLike, ScreenLike, ShortcutsLike, WindowEvent, WindowLike, WindowSpec } from './window-manager';

/*
 * Plan 3E: the Electron side of the WindowManager's facades. Everything that is a BrowserWindow option, a `screen`
 * call or a `globalShortcut` call lives here; the manager never sees Electron. Untestable under vitest (Electron only):
 * windows-wiring.test.ts mirrors the source.
 */

export interface ElectronFactoryOptions {
  preload: string;
  /** The aura's read-only preload (window.jarbasAura.on only). */
  auraPreload: string;
  icon: string;
  /** `!app.isPackaged`: DevTools stay available in dev/e2e and are off in packaged builds. */
  devTools: boolean;
  crashHtml: string;
  log: Log;
  /** The app is quitting (or Windows is ending the session): a window's close goes through, never back to the manager. */
  isQuitting(): boolean;
  /** Windows is shutting down or logging off (no `before-quit` then): every close must go through from now on. */
  onSessionEnd(): void;
  /** The dock's page keeps crashing (its crash limiter gave up): leave the system mode. */
  onDockCrashLoop(): void;
  /** The canvas window's close: the wake-word training guard (the app quits with its last window). */
  onCanvasClose(e: { preventDefault(): void }): void;
  /** A page that hosts the voice assistant is going away (reload, navigation, crash): its dialog state goes with it. */
  onPageReset(): void;
}

const natives = new WeakMap<WindowLike, BrowserWindow>();
/** The BrowserWindow behind a WindowLike (native dialogs need it as a parent). */
export const nativeOf = (w: WindowLike | undefined): BrowserWindow | undefined => (w ? natives.get(w) : undefined);

/** The only kinds that are always on top (the HUD only as the single-display overlay), and their (plain topmost) level on Windows. */
const ON_TOP_LEVEL = { dock: 'pop-up-menu', aura: 'screen-saver', hud: 'pop-up-menu', island: 'pop-up-menu' } as const;

const toRect = (b: Electron.Rectangle): Rect => ({ x: b.x, y: b.y, w: b.width, h: b.height });
const fromRect = (r: Rect): Electron.Rectangle => ({ x: r.x, y: r.y, width: r.w, height: r.h });
const WINDOW_EVENTS: Record<Exclude<WindowEvent, 'loading' | 'loaded' | 'maximized'>, 'closed' | 'moved' | 'resized' | 'minimize' | 'restore' | 'focus'> = {
  closed: 'closed',
  moved: 'moved',
  resized: 'resized',
  minimize: 'minimize',
  restore: 'restore',
  focus: 'focus',
};

function optionsFor(spec: WindowSpec, o: ElectronFactoryOptions): BrowserWindowConstructorOptions {
  const size = spec.bounds ? { x: spec.bounds.x, y: spec.bounds.y, width: spec.bounds.w, height: spec.bounds.h } : {};
  switch (spec.kind) {
    case 'canvas':
      // frameless: the page draws its own title area and window buttons (frame_control). The only window with webviewTag: the
      // Navegador pane's <webview> (every attach is vetted by hardenWebview in index.ts)
      return { width: 1400, height: 900, ...size, ...OPAQUE_WINDOW, frame: false, title: 'Jarbas', icon: o.icon, autoHideMenuBar: true, show: false, webPreferences: { ...secureWebPreferences(o.preload, o.devTools), webviewTag: true } };
    case 'dock':
      // the thin bar at the top: frameless, above everything, not in the taskbar, sized by main (dock_resize)
      return {
        ...size,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        title: 'Jarbas',
        icon: o.icon,
        show: false,
        webPreferences: secureWebPreferences(o.preload, o.devTools),
      };
    case 'island':
      // island mode's pill: transparent, above everything, not in the taskbar, shown without taking the keyboard
      return {
        ...size,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        title: 'Jarbas',
        icon: o.icon,
        show: false,
        webPreferences: secureWebPreferences(o.preload, o.devTools),
      };
    case 'aura':
      // one per display: transparent, never focusable, never in the taskbar, click-through (set right after creation)
      return {
        ...size,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        focusable: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        show: false,
        webPreferences: secureWebPreferences(o.auraPreload, o.devTools),
      };
    case 'session':
      // a normal framed window per session: the daemon's title, the Jarbas icon
      return { ...size, ...OPAQUE_WINDOW, title: spec.title ?? 'Jarbas', icon: o.icon, autoHideMenuBar: true, show: false, webPreferences: secureWebPreferences(o.preload, o.devTools) };
    case 'hud':
      // the command panel: frameless, fills a display. On a display of its own it never takes the focus (the user works on
      // the other one; clicks still reach it). The single-display overlay is focusable (Esc closes it) and above everything.
      return {
        ...size,
        frame: false,
        backgroundColor: '#03070c',
        hasShadow: false,
        skipTaskbar: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: spec.hudOverlay === true,
        alwaysOnTop: spec.hudOverlay === true,
        title: 'Jarbas — painel',
        icon: o.icon,
        show: false,
        webPreferences: secureWebPreferences(o.preload, o.devTools),
      };
    case 'dialogs':
      // a modal child of the dock, shown only while a dialog is on screen
      return {
        ...size,
        ...OPAQUE_WINDOW,
        parent: nativeOf(spec.parent),
        modal: true,
        minimizable: false,
        maximizable: false,
        resizable: false,
        title: 'Jarbas',
        icon: o.icon,
        autoHideMenuBar: true,
        show: false,
        webPreferences: secureWebPreferences(o.preload, o.devTools),
      };
  }
}

/** Builds the BrowserWindow of a spec and wraps it as the manager's WindowLike. */
export function createElectronFactory(o: ElectronFactoryOptions): (spec: WindowSpec) => WindowLike {
  return (spec) => {
    const w = new BrowserWindow(optionsFor(spec, o));
    w.removeMenu();
    if (spec.kind === 'aura') w.setIgnoreMouseEvents(true);
    // The always-on-top level, set explicitly (and again by keepOnTop): Electron's default for the always-on-top option
    // is the floating level, which on Windows (like status, main-menu, modal-panel, torn-off-menu) is placed right
    // BEHIND the taskbar — and when the taskbar is itself not topmost (Windows drops it while a full-screen window is
    // around) the window ends up not topmost at all. pop-up-menu and screen-saver are plain topmost on Windows; the
    // manager re-asserts the dock after the auras appear so the dock stays above them.
    const onTopLevel = spec.kind === 'dock' || spec.kind === 'aura' || spec.kind === 'island' || (spec.kind === 'hud' && spec.hudOverlay === true) ? ON_TOP_LEVEL[spec.kind] : undefined;
    const keepOnTop = (): void => {
      if (onTopLevel !== undefined && !w.isDestroyed()) w.setAlwaysOnTop(true, onTopLevel);
    };
    keepOnTop();
    // never opens anything else, never navigates away from its page (will-frame-navigate is checked app-wide too)
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    // Lote F: Copiar / Colar / Selecionar tudo on fields and selected text (Electron has no default context menu)
    if (spec.kind !== 'aura' && spec.kind !== 'dock' && spec.kind !== 'hud' && spec.kind !== 'island') installContextMenu(w.webContents, (t) => Menu.buildFromTemplate(t));
    // the voice assistant lives in the canvas or the dialogs window: only their page resets close it (a session window
    // opening or reloading must not close an assistant open in the dialogs window)
    const hostsVoiceDialog = spec.kind === 'canvas' || spec.kind === 'dialogs';
    w.webContents.on('did-start-loading', () => {
      if (hostsVoiceDialog) o.onPageReset();
    });
    if (spec.kind === 'canvas') w.on('close', (e) => o.onCanvasClose(e));
    // Windows shutdown/logoff emits no before-quit: once the session really ends (session-end is final; the earlier
    // query-session-end may still be cancelled) every close goes through, never held by the manager
    w.on('session-end', () => o.onSessionEnd());
    // a session window's native title is the daemon's (sanitized) title set by the manager, never the page's <title>
    if (spec.kind === 'session') w.on('page-title-updated', (e) => e.preventDefault());
    // a page that keeps crashing stops reloading and shows the static error page (no scripts, no bridge); the aura just
    // goes; the dialogs window is hidden at once (a modal over a dead page would block the dock) and never gets the
    // crash page (it could not send dialog_visible false)
    const crashes = new CrashLimiter(5, 60_000);
    w.webContents.on('render-process-gone', (_e, details) => {
      if (hostsVoiceDialog) o.onPageReset();
      if (o.isQuitting() || w.isDestroyed()) return;
      if (spec.kind === 'aura') return w.destroy();
      if (spec.kind === 'dialogs') w.hide();
      if (!crashes.allow()) {
        // a full-screen panel that keeps crashing just goes (the manager brings it back on the next display change or toggle)
        if (spec.kind === 'hud') {
          o.log('renderer keeps crashing; the HUD is closed', { kind: spec.kind, reason: details.reason });
          return w.destroy();
        }
        if (spec.kind === 'dialogs') {
          o.log('renderer keeps crashing; the dialogs window stays hidden', { kind: spec.kind, reason: details.reason });
          return;
        }
        // the island's pill cannot show it either: it goes, and the manager brings the windows back
        if (spec.kind === 'island') {
          o.log('renderer keeps crashing; leaving island mode', { kind: spec.kind, reason: details.reason });
          return w.destroy();
        }
        // the 44 px dock cannot show the error page: the app goes back to the canvas mode instead
        if (spec.kind === 'dock') {
          o.log('renderer keeps crashing; leaving the system mode', { kind: spec.kind, reason: details.reason });
          return o.onDockCrashLoop();
        }
        o.log('renderer keeps crashing; showing the error page', { kind: spec.kind, reason: details.reason });
        void w.loadFile(o.crashHtml);
        return;
      }
      o.log('renderer gone; reloading', { kind: spec.kind, reason: details.reason });
      setTimeout(() => !w.isDestroyed() && void w.loadURL(spec.url).catch(() => {}), 500);
    });
    // the canvas and the session windows show once painted (no white flash); the rest shows when the manager says
    let ready = spec.kind !== 'canvas' && spec.kind !== 'session' && spec.kind !== 'hud';
    let pendingShow = false;
    /** The show waiting for the first paint must not activate (a session window a confirmation brought up). */
    let pendingInactive = false;
    let destroyed = false;
    const alive = () => !destroyed && !w.isDestroyed();
    // showInactive: Windows' SW_SHOWNOACTIVATE — shown (a minimized window restored) without taking the focus
    const show = (inactive: boolean) => (inactive || spec.kind === 'aura' ? w.showInactive() : w.show());
    const request = (inactive: boolean) => {
      if (!alive()) return;
      if (ready) return show(inactive);
      // an activating request wins over an inactive one still waiting
      pendingInactive = pendingShow ? pendingInactive && inactive : inactive;
      pendingShow = true;
    };
    w.once('ready-to-show', () => {
      ready = true;
      if (pendingShow && alive()) show(pendingInactive);
    });
    const like: WindowLike = {
      contentsId: w.webContents.id,
      load: (url) => void w.loadURL(url).catch(() => {}),
      show: () => request(false),
      showInactive: () => request(true),
      // raised in its z-order band without activation (Electron's moveTop never focuses)
      moveTop: () => alive() && w.moveTop(),
      hide: () => {
        pendingShow = false;
        if (alive()) w.hide();
      },
      focus: () => alive() && w.focus(),
      minimize: () => alive() && w.minimize(),
      restore: () => alive() && w.restore(),
      toggleMaximize: () => alive() && (w.isMaximized() ? w.unmaximize() : w.maximize()),
      close: () => alive() && w.close(),
      isMinimized: () => alive() && w.isMinimized(),
      isMaximized: () => alive() && w.isMaximized(),
      getNormalBounds: () => (alive() ? toRect(w.getNormalBounds()) : { x: 0, y: 0, w: 0, h: 0 }),
      isVisible: () => alive() && (w.isVisible() || pendingShow),
      isFocused: () => alive() && w.isFocused(),
      isDestroyed: () => destroyed || w.isDestroyed(),
      setBounds: (r) => alive() && w.setBounds(fromRect(r)),
      getBounds: () => (alive() ? toRect(w.getBounds()) : { x: 0, y: 0, w: 0, h: 0 }),
      // `forward`: the page still gets the pointer's moves, so it knows when the pointer reaches the island's pill
      setIgnoreMouseEvents: (on) => alive() && w.setIgnoreMouseEvents(on, on && spec.kind === 'island' ? { forward: true } : undefined),
      keepOnTop: () => alive() && keepOnTop(),
      flashFrame: (on) => alive() && w.flashFrame(on),
      setTitle: (t) => alive() && w.setTitle(t),
      send: (channel, msg) => {
        if (alive() && !w.webContents.isDestroyed()) w.webContents.send(channel, msg);
      },
      destroy: () => {
        destroyed = true;
        if (!w.isDestroyed()) w.destroy();
      },
      reload: () => alive() && w.webContents.reload(),
      on: (event, cb) => {
        if (event === 'loading') w.webContents.on('did-start-loading', cb);
        else if (event === 'loaded') w.webContents.on('did-finish-load', cb);
        else if (event === 'maximized') {
          w.on('maximize', cb);
          w.on('unmaximize', cb);
        }
        else w.on(WINDOW_EVENTS[event] as 'closed', cb);
      },
      onCloseRequest(cb) {
        w.on('close', (e) => {
          if (o.isQuitting()) return;
          e.preventDefault();
          cb();
        });
      },
    };
    natives.set(like, w);
    return like;
  };
}

const toDisplay = (d: Electron.Display): DisplayLike => ({ id: d.id, bounds: toRect(d.bounds), workArea: toRect(d.workArea) });

/** Electron's `screen` as the manager sees it. */
export function electronScreen(): ScreenLike {
  const wrapped = new Map<() => void, () => void>();
  return {
    getAllDisplays: () => screen.getAllDisplays().map(toDisplay),
    getPrimaryDisplay: () => toDisplay(screen.getPrimaryDisplay()),
    getDisplayMatching: (r) => toDisplay(screen.getDisplayMatching(fromRect(r))),
    on: (event: DisplayEvent, cb) => {
      const h = () => cb();
      wrapped.set(cb, h);
      screen.on(event as 'display-added', h);
    },
    off: (event: DisplayEvent, cb) => {
      const h = wrapped.get(cb);
      if (h) screen.off(event as 'display-added', h);
      wrapped.delete(cb);
    },
  };
}

/**
 * `globalShortcut` as the manager sees it (registered only in system mode; unregistered on leaving it and on quit).
 * It only ever unregisters its own accelerators: the Menu shortcut (main/index.ts) outlives a mode switch.
 */
export function electronShortcuts(): ShortcutsLike {
  const mine = new Set<string>();
  return {
    register: (accelerator, cb) => {
      try {
        const ok = globalShortcut.register(accelerator, cb);
        if (ok) mine.add(accelerator);
        return ok;
      } catch {
        return false;
      }
    },
    unregisterAll: () => {
      for (const a of mine) {
        try {
          globalShortcut.unregister(a);
        } catch {
          /* already gone */
        }
      }
      mine.clear();
    },
  };
}

/** The session window's native close question (spec §2), one at a time app-wide with every native box (nativeDialog). */
export function askCloseSession(title: string, parent: WindowLike): Promise<'stop' | 'close' | 'cancel'> {
  const run = async (): Promise<'stop' | 'close' | 'cancel'> => {
    const opts = {
      type: 'question' as const,
      buttons: ['Cancelar', 'Só fechar a janela', 'Parar a sessão'],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
      title: 'Jarbas — fechar a janela',
      message: 'Parar a sessão ou só fechar a janela?',
      detail: `${title}\n\nSó fechar a janela: a sessão continua rodando no Jarbas (a janela volta quando ela pedir uma confirmação ou quando você a chamar). Parar a sessão: o processo é encerrado.`,
    };
    // the parent may be gone by the time an earlier question was answered: then a parentless box
    const native = nativeOf(parent);
    const r = native && !native.isDestroyed() ? await dialog.showMessageBox(native, opts) : await dialog.showMessageBox(opts);
    return r.response === 2 ? 'stop' : r.response === 1 ? 'close' : 'cancel';
  };
  return nativeDialog(run);
}
