import { contextBridge, ipcRenderer } from 'electron';
import { createApi } from './api';

// Sandboxed preload: only `window.jarbas` crosses into the page, never ipcRenderer.
contextBridge.exposeInMainWorld('jarbas', createApi(ipcRenderer, (m) => console.warn(m)));
