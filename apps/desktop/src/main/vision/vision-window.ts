import { pathToFileURL } from 'node:url';
import { BrowserWindow, type IpcMainEvent, session } from 'electron';
import { IPC_MAIN_TO_VISION, MainToVision } from '../../shared/vision-ipc';
import { VISION_PARTITION, isRendererUrl, visionWebPreferences } from '../config';
import type { Log } from '../layout-store';
import { hardenVisionSession } from './permissions';

export interface VisionWindowOptions {
  preload: string;
  /** Absolute path of the built vision.html. */
  html: string;
  rendererDir: string;
  packaged: boolean;
  /** True only while the user's opt-in is on: the session grants the camera to this window only then. */
  optIn(): boolean;
  log: Log;
  /** The window's renderer died or failed to load. */
  onGone(): void;
}

/**
 * The hidden vision window: never shown, never throttled, its own in-memory session (the only one with the camera, only for
 * this webContents and only while the opt-in is on), minimal preload, no network. It exists only while the camera is on:
 * the vision service opens it on the user's opt-in and destroys it when the opt-in goes off (destroying it releases the camera).
 */
export class VisionWindow {
  readonly #o: VisionWindowOptions;
  #win: BrowserWindow | undefined;
  #hardened = false;

  constructor(o: VisionWindowOptions) {
    this.#o = o;
  }

  get webContentsId(): number | undefined {
    return this.#win && !this.#win.isDestroyed() && !this.#win.webContents.isDestroyed() ? this.#win.webContents.id : undefined;
  }

  get url(): string {
    return pathToFileURL(this.#o.html).href;
  }

  open(): void {
    if (this.#win && !this.#win.isDestroyed()) return;
    if (!this.#hardened) {
      hardenVisionSession(session.fromPartition(VISION_PARTITION), {
        visionWebContentsId: () => this.webContentsId,
        optIn: () => this.#o.optIn(),
        rendererDir: this.#o.rendererDir,
        packaged: this.#o.packaged,
        log: this.#o.log,
      });
      this.#hardened = true;
    }
    const w = new BrowserWindow({
      show: false,
      width: 320,
      height: 240,
      skipTaskbar: true,
      focusable: false,
      paintWhenInitiallyHidden: false,
      webPreferences: visionWebPreferences(this.#o.preload, !this.#o.packaged),
    });
    w.removeMenu();
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    const gone = () => {
      if (this.#win !== w) return;
      this.close();
      this.#o.onGone();
    };
    w.webContents.on('render-process-gone', gone);
    w.webContents.on('did-fail-load', (_e, _code, _desc, _url, isMainFrame) => {
      if (isMainFrame) gone();
    });
    w.on('closed', () => {
      if (this.#win === w) this.#win = undefined;
    });
    this.#win = w;
    void w.loadFile(this.#o.html).catch(() => {
      // did-fail-load reports it
    });
  }

  /** Validated before it leaves main. */
  send(msg: MainToVision): void {
    const w = this.#win;
    if (!w || w.isDestroyed() || w.webContents.isDestroyed()) return;
    const parsed = MainToVision.safeParse(msg);
    if (!parsed.success) return this.#o.log('vision: invalid message to the vision window dropped', { type: (msg as { type?: unknown }).type });
    w.webContents.send(IPC_MAIN_TO_VISION, parsed.data);
  }

  /** Only the hidden window's main frame, showing vision.html, may talk on the vision channel. */
  isVisionSender(e: IpcMainEvent): boolean {
    const w = this.#win;
    const frame = e.senderFrame;
    return !!w && !w.isDestroyed() && e.sender === w.webContents && !!frame && frame === w.webContents.mainFrame && isRendererUrl(frame.url, this.url);
  }

  close(): void {
    const w = this.#win;
    this.#win = undefined;
    if (w && !w.isDestroyed()) w.destroy();
  }
}
