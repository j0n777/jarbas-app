import type { AppearanceMode } from '../shared/ipc';
import type { Log } from './layout-store';

/*
 * The Jarbas is an always-on assistant: a tray icon (Windows notification area) is where it stays when the canvas
 * window is closed. Pure and testable: Electron's Tray is behind `TrayLike` (the adapter is in index.ts).
 */

/** The global shortcut that opens the Menu (island or dock) from anywhere. Ctrl+J is the conversation panel; Ctrl+Shift+J focuses the dock. */
export const MENU_SHORTCUT = 'CommandOrControl+Shift+M';
/** The global shortcut that shows or hides the HUD (painel de comando): with one display it opens over the canvas and Esc closes it. */
export const HUD_SHORTCUT = 'CommandOrControl+Shift+H';

/** Island mode: every window put away, or back (the same key brings them). */
export const ISLAND_SHORTCUT = 'CommandOrControl+Shift+I';

export interface TrayItem {
  label?: string;
  type?: 'separator';
  enabled?: boolean;
  click?: () => void;
}

/** What Electron's Tray offers that the controller uses. */
export interface TrayLike {
  setToolTip(text: string): void;
  setMenu(items: readonly TrayItem[]): void;
  onDoubleClick(cb: () => void): void;
  destroy(): void;
}

export interface TrayState {
  mode: AppearanceMode;
  /** The voice assistant is on (its microphone can be muted). */
  voiceOn: boolean;
  muted: boolean;
  /** The camera (vision) is on: the tray says so and offers to turn it off, even with every window hidden. */
  cameraOn?: boolean;
  /** Island mode is on. */
  collapsed?: boolean;
}

export interface TrayActions {
  open(): void;
  toggleMute(muted: boolean): void;
  setMode(mode: AppearanceMode): void;
  quit(): void;
  stopCamera?(): void;
  /** "Mostrar/ocultar painel" (the HUD). */
  toggleHud?(): void;
  /** "Recolher para a ilha" (not offered while already collapsed: "Abrir Jarbas" brings everything back). */
  collapse?(): void;
}

/** The tray's context menu: Abrir Jarbas, Silenciar/ativar microfone, Modo canvas/sistema, Mostrar/ocultar painel, Sair do Jarbas. */
export function trayMenuTemplate(s: TrayState, a: TrayActions): TrayItem[] {
  const other: AppearanceMode = s.mode === 'canvas' ? 'system' : 'canvas';
  const stop = s.cameraOn === true && a.stopCamera ? [{ label: 'Desligar câmera', click: () => a.stopCamera?.() }] : [];
  const hud = a.toggleHud ? [{ label: 'Mostrar/ocultar painel', click: () => a.toggleHud?.() }] : [];
  const island = a.collapse && s.collapsed !== true ? [{ label: 'Recolher para a ilha', click: () => a.collapse?.() }] : [];
  return [
    { label: 'Abrir Jarbas', click: () => a.open() },
    ...island,
    { type: 'separator' },
    { label: s.muted ? 'Ativar microfone' : 'Silenciar microfone', enabled: s.voiceOn, click: () => a.toggleMute(!s.muted) },
    { label: other === 'system' ? 'Modo sistema' : 'Modo canvas', click: () => a.setMode(other) },
    ...hud,
    ...stop,
    { type: 'separator' },
    { label: 'Sair do Jarbas', click: () => a.quit() },
  ];
}

export interface AppTrayOptions {
  /** Creates the native tray (undefined: no tray could be made, e.g. a missing icon). */
  create(): TrayLike | undefined;
  state(): TrayState;
  actions: TrayActions;
  log: Log;
}

/** The tray icon and its menu; `refresh()` rebuilds the menu from the current state (voice, mode). */
export class AppTray {
  readonly #o: AppTrayOptions;
  #tray: TrayLike | undefined;

  constructor(o: AppTrayOptions) {
    this.#o = o;
  }

  /** True while the icon is on screen (only then may a closed window hide instead of quit). */
  get alive(): boolean {
    return this.#tray !== undefined;
  }

  start(): void {
    if (this.#tray) return;
    try {
      const t = this.#o.create();
      if (!t) return;
      t.setToolTip('Jarbas');
      t.onDoubleClick(() => this.#o.actions.open());
      this.#tray = t;
      this.refresh();
    } catch (e) {
      this.#o.log('tray: could not be created', { error: e instanceof Error ? e.name : 'unknown' });
      this.#tray = undefined;
    }
  }

  refresh(): void {
    const state = this.#o.state();
    this.#tray?.setToolTip(state.cameraOn === true ? TRAY_CAMERA_TOOLTIP : 'Jarbas');
    this.#tray?.setMenu(trayMenuTemplate(state, this.#o.actions));
  }

  destroy(): void {
    const t = this.#tray;
    this.#tray = undefined;
    try {
      t?.destroy();
    } catch {
      /* already gone */
    }
  }
}

/** What the canvas X needs to decide: the saved prefs, the tray, and the one-time notice. */
export interface CloseToTrayOptions {
  enabled(): boolean;
  trayAlive(): boolean;
  quitting(): boolean;
  noticed(): boolean;
  hide(): void;
  /** Shows "O Jarbas continua rodando na bandeja" and saves that it was shown. */
  notifyOnce(): void;
}

/** The canvas page's X button: hides the window (true) when the setting is on and the tray exists; false → the window closes as before. */
export function closeToTray(o: CloseToTrayOptions): boolean {
  if (!o.enabled() || !o.trayAlive() || o.quitting()) return false;
  o.hide();
  if (!o.noticed()) o.notifyOnce();
  return true;
}

/** The tray tooltip while the camera is on: the indicator that survives hidden windows. */
export const TRAY_CAMERA_TOOLTIP = 'Jarbas — câmera ligada';

export const TRAY_NOTICE = { title: 'Jarbas', body: 'O Jarbas continua rodando na bandeja' } as const;
