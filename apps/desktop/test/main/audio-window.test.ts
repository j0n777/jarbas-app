import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (...a: unknown[]) => void;
const h = vi.hoisted(() => {
  let nextId = 10;
  class FakeWebContents {
    readonly id = nextId++;
    readonly handlers = new Map<string, Handler[]>();
    destroyed = false;
    sent: unknown[][] = [];
    on(ev: string, fn: Handler) {
      this.handlers.set(ev, [...(this.handlers.get(ev) ?? []), fn]);
      return this;
    }
    emit(ev: string, ...a: unknown[]) {
      for (const fn of this.handlers.get(ev) ?? []) fn(...a);
    }
    setWindowOpenHandler() {}
    isDestroyed() {
      return this.destroyed;
    }
    send(...a: unknown[]) {
      this.sent.push(a);
    }
  }
  const windows: FakeWindow[] = [];
  class FakeWindow {
    readonly webContents = new FakeWebContents();
    readonly options: unknown;
    destroyed = false;
    readonly closed: Handler[] = [];
    constructor(o: unknown) {
      this.options = o;
      windows.push(this);
    }
    removeMenu() {}
    on(ev: string, fn: Handler) {
      if (ev === 'closed') this.closed.push(fn);
    }
    loadFile() {
      return Promise.resolve();
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.webContents.destroyed = true;
      for (const fn of this.closed) fn();
    }
  }
  const session = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    webRequest: { onHeadersReceived() {}, onBeforeRequest() {} },
  };
  return { windows, FakeWindow, session };
});

vi.mock('electron', () => ({ BrowserWindow: h.FakeWindow, session: { fromPartition: () => h.session } }));

const { AudioWindow } = await import('../../src/main/voice/audio-window');

function make() {
  const gone = vi.fn();
  const aw = new AudioWindow({ preload: 'p.cjs', html: process.platform === 'win32' ? 'C:\\r\\audio.html' : '/r/audio.html', rendererDir: '/r', packaged: true, log: () => {}, onGone: gone });
  return { aw, gone };
}

describe('AudioWindow lifecycle', () => {
  beforeEach(() => void h.windows.splice(0));

  it('opens one hidden, unthrottled window in the voice partition; open() again is a no-op', () => {
    const { aw } = make();
    aw.open();
    aw.open();
    expect(h.windows).toHaveLength(1);
    expect(h.windows[0]!.options).toMatchObject({ show: false, webPreferences: { backgroundThrottling: false, partition: 'jarbas-voice', sandbox: true } });
    expect(aw.webContentsId).toBe(h.windows[0]!.webContents.id);
  });

  it('a crashed renderer is torn down before onGone, so a later open() builds a fresh window', () => {
    const { aw, gone } = make();
    aw.open();
    const first = h.windows[0]!;
    first.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(gone).toHaveBeenCalledTimes(1);
    expect(first.destroyed).toBe(true);
    expect(aw.webContentsId).toBeUndefined();
    aw.open();
    expect(h.windows).toHaveLength(2);
    expect(aw.webContentsId).toBe(h.windows[1]!.webContents.id);
    // a late event from the dead window changes nothing
    first.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(gone).toHaveBeenCalledTimes(1);
    expect(h.windows[1]!.destroyed).toBe(false);
  });

  it('a main-frame load failure is gone too; a subframe failure is not', () => {
    const { aw, gone } = make();
    aw.open();
    const w = h.windows[0]!;
    w.webContents.emit('did-fail-load', {}, -6, 'x', 'file:///r/other', false);
    expect(gone).not.toHaveBeenCalled();
    expect(w.destroyed).toBe(false);
    w.webContents.emit('did-fail-load', {}, -6, 'x', 'file:///r/audio.html', true);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(w.destroyed).toBe(true);
    aw.open();
    expect(h.windows).toHaveLength(2);
  });

  it('send validates before anything leaves main; nothing is sent to a closed window', () => {
    const { aw } = make();
    aw.open();
    const w = h.windows[0]!;
    aw.send({ type: 'chime' });
    aw.send({ type: 'eval', code: 'x' } as never);
    expect(w.webContents.sent).toEqual([['jarbas:audio:m2a', { type: 'chime' }]]);
    aw.close();
    aw.send({ type: 'chime' });
    expect(w.webContents.sent).toHaveLength(1);
  });
});
