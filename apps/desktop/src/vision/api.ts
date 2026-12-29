import type { IpcLike } from '../preload/api';
import { IPC_MAIN_TO_VISION, IPC_VISION_TO_MAIN, MainToVision, VisionToMain, type VisionApi } from '../shared/vision-ipc';

/** `window.jarbasVision`: one validated channel each way; never ipcRenderer nor the event object. */
export function createVisionApi(ipc: IpcLike, warn: (msg: string) => void): VisionApi {
  return {
    send(msg) {
      const parsed = VisionToMain.safeParse(msg);
      if (!parsed.success) return warn('jarbas-vision: mensagem inválida não enviada');
      ipc.send(IPC_VISION_TO_MAIN, parsed.data);
    },
    on(cb) {
      const listener = (_event: unknown, raw: unknown) => {
        const parsed = MainToVision.safeParse(raw);
        if (!parsed.success) return warn('jarbas-vision: mensagem inválida recebida e ignorada');
        try {
          cb(parsed.data);
        } catch (e) {
          warn(`jarbas-vision: erro no assinante: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      ipc.on(IPC_MAIN_TO_VISION, listener);
      return () => ipc.removeListener(IPC_MAIN_TO_VISION, listener);
    },
  };
}
