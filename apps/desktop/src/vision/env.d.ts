import type { VisionApi } from '../shared/vision-ipc';

declare global {
  interface Window {
    jarbasVision: VisionApi;
  }
}
