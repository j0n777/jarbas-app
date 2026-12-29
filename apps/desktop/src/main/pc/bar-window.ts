import { BrowserWindow, ipcMain, screen } from 'electron';
import { secureWebPreferences } from '../config';
import type { Log } from '../layout-store';

export interface PcBarWindowOptions {
  url: string;
  preload: string;
  devTools: boolean;
  log: Log;
  onDecide(id: string, click: boolean): void;
  onStop(): void;
}

export interface PcBarStateMsg {
  busy: boolean;
  confirm?: { id: string; text: string };
}

const WIDTH = 620;
const HEIGHT_BUSY = 46;
const HEIGHT_CONFIRM = 64;

/**
 * The Computador bar: a small window above every other (both modes), never focusable — clicking it leaves the program
 * the Jarbas is working in at the front — shown while the Jarbas uses the computer or holds a final action for the
 * user. Its two messages are accepted only from its own webContents; the decision is checked again by the controller.
 */
export class PcBarWindow {
  readonly #o: PcBarWindowOptions;
  #win: BrowserWindow | undefined;
  #last: PcBarStateMsg = { busy: false };
  #loaded = false;

  constructor(o: PcBarWindowOptions) {
    this.#o = o;
    ipcMain.on('pcbar:decide', (e, id: unknown, click: unknown) => {
      if (!this.#win || e.sender !== this.#win.webContents) return;
      if (typeof id !== 'string' || id.length === 0 || id.length > 64 || typeof click !== 'boolean') return;
      this.#o.onDecide(id, click);
    });
    ipcMain.on('pcbar:stop', (e) => {
      if (!this.#win || e.sender !== this.#win.webContents) return;
      this.#o.onStop();
    });
  }

  update(s: PcBarStateMsg): void {
    this.#last = s;
    const show = s.busy || s.confirm !== undefined;
    if (!show) {
      if (this.#win && !this.#win.isDestroyed()) this.#win.hide();
      return;
    }
    const w = this.#ensure();
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const h = s.confirm ? HEIGHT_CONFIRM : HEIGHT_BUSY;
    w.setBounds({ x: Math.round(area.x + (area.width - WIDTH) / 2), y: area.y + 8, width: WIDTH, height: h });
    if (this.#loaded) w.webContents.send('pcbar:state', s);
    if (!w.isVisible()) w.showInactive();
    w.setAlwaysOnTop(true, 'screen-saver');
  }

  close(): void {
    ipcMain.removeAllListeners('pcbar:decide');
    ipcMain.removeAllListeners('pcbar:stop');
    if (this.#win && !this.#win.isDestroyed()) this.#win.destroy();
    this.#win = undefined;
  }

  #ensure(): BrowserWindow {
    if (this.#win && !this.#win.isDestroyed()) return this.#win;
    this.#loaded = false;
    const w = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT_BUSY,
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
      title: 'Jarbas',
      webPreferences: secureWebPreferences(this.#o.preload, this.#o.devTools),
    });
    w.removeMenu();
    w.setAlwaysOnTop(true, 'screen-saver');
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.webContents.on('did-finish-load', () => {
      this.#loaded = true;
      w.webContents.send('pcbar:state', this.#last);
    });
    w.on('closed', () => {
      if (this.#win === w) this.#win = undefined;
    });
    void w.loadURL(this.#o.url).catch((e) => this.#o.log('pc bar: load failed', { error: e instanceof Error ? e.message : String(e) }));
    this.#win = w;
    return w;
  }
}
