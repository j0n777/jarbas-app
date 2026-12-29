import { contextBridge, ipcRenderer } from 'electron';
import { createVisionApi } from './api';

// Sandboxed preload of the hidden vision window: only `window.jarbasVision` crosses into the page.
contextBridge.exposeInMainWorld('jarbasVision', createVisionApi(ipcRenderer, (m) => console.warn(m)));
