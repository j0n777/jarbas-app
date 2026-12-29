import { contextBridge, ipcRenderer } from 'electron';
import { createAudioApi } from './api';

// Sandboxed preload of the hidden audio window: only `window.jarbasAudio` crosses into the page.
contextBridge.exposeInMainWorld('jarbasAudio', createAudioApi(ipcRenderer, (m) => console.warn(m)));
