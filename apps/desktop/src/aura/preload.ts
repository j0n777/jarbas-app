import { contextBridge, ipcRenderer } from 'electron';
import { createAuraApi } from './api';

// Sandboxed preload of the aura window (Plan 3E): only `window.jarbasAura` (read-only) crosses into the page.
contextBridge.exposeInMainWorld('jarbasAura', createAuraApi(ipcRenderer, (m) => console.warn(m)));
