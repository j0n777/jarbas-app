import { contextBridge, ipcRenderer } from 'electron';

// Sandboxed preload of the Computador bar window: only `window.jarbasPc` crosses into the page. It receives the bar's
// state and sends the user's decision or Parar; main accepts them only from this window's own webContents.
contextBridge.exposeInMainWorld('jarbasPc', {
  on(cb: (s: unknown) => void): void {
    ipcRenderer.on('pcbar:state', (_e, s: unknown) => cb(s));
  },
  decide(id: string, click: boolean): void {
    ipcRenderer.send('pcbar:decide', id, click);
  },
  stop(): void {
    ipcRenderer.send('pcbar:stop');
  },
});
