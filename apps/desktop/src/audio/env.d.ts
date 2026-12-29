import type { AudioApi } from '../shared/audio-ipc';

declare global {
  interface Window {
    jarbasAudio: AudioApi;
  }
}
