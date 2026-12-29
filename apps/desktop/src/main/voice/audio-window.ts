import { pathToFileURL } from 'node:url';
import { BrowserWindow, type IpcMainEvent, session } from 'electron';
import { IPC_MAIN_TO_AUDIO, MainToAudio } from '../../shared/audio-ipc';
import { VOICE_PARTITION, audioWebPreferences, isRendererUrl } from '../config';
import type { Log } from '../layout-store';
import { hardenVoiceSession } from './permissions';

export interface AudioWindowOptions {
  preload: string;
  /** Absolute path of the built audio.html. */
  html: string;
  rendererDir: string;
  packaged: boolean;
  log: Log;
  /** The window's renderer died or failed to load (the service reports "audio_failed"). */
  onGone(): void;
}

/**
 * The hidden audio window (spec §1): never shown, never throttled, its own in-memory session (the only one with the
 * microphone, and only for this webContents), minimal preload, no network. It exists only while the microphone is on:
 * the voice service opens it when the voice is enabled and closes it when disabled. Mute keeps it and stops its
 * capture graph (config `muted`).
 */
export class AudioWindow {
  readonly #o: AudioWindowOptions;
  #win: BrowserWindow | undefined;
  #hardened = false;

  constructor(o: AudioWindowOptions) {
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
      hardenVoiceSession(session.fromPartition(VOICE_PARTITION), {
        audioWebContentsId: () => this.webContentsId,
        rendererDir: this.#o.rendererDir,
        packaged: this.#o.packaged,
        log: this.#o.log,
      });
      this.#hardened = true;
    }
    const w = new BrowserWindow({
      show: false,
      width: 320,
      height: 200,
      skipTaskbar: true,
      focusable: false,
      paintWhenInitiallyHidden: false,
      webPreferences: audioWebPreferences(this.#o.preload, !this.#o.packaged),
    });
    w.removeMenu();
    // never opens anything else, never navigates away from audio.html
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    // a dead or unloadable window is torn down first, so the service's later open() builds a fresh one (the
    // restart/backoff policy is the service's)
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

  /** Validated before it leaves main (typed arrays are copied by IPC). */
  send(msg: MainToAudio): void {
    const w = this.#win;
    if (!w || w.isDestroyed() || w.webContents.isDestroyed()) return;
    const parsed = MainToAudio.safeParse(msg);
    if (!parsed.success) return this.#o.log('voice: invalid message to the audio window dropped', { type: (msg as { type?: unknown }).type });
    w.webContents.send(IPC_MAIN_TO_AUDIO, parsed.data);
  }

  /** Only the hidden window's main frame, showing audio.html, may talk on the audio channel. */
  isAudioSender(e: IpcMainEvent): boolean {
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
