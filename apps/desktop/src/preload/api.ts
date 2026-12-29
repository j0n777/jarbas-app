import { IPC_MAIN_TO_RENDERER, IPC_RENDERER_TO_MAIN, type JarbasApi, MainToRenderer, RendererToMain } from '../shared/ipc';

/** The slice of Electron's `ipcRenderer` the preload needs (injected for tests). */
export interface IpcLike {
  send(channel: string, msg: unknown): void;
  on(channel: string, listener: (event: unknown, msg: unknown) => void): void;
  removeListener(channel: string, listener: (event: unknown, msg: unknown) => void): void;
}

/**
 * Builds `window.jarbas`: one outgoing and one incoming channel, both validated. The renderer never gets
 * `ipcRenderer` itself, nor the event object.
 */
export function createApi(ipc: IpcLike, warn: (msg: string) => void): JarbasApi {
  return {
    send(msg) {
      const parsed = RendererToMain.safeParse(msg);
      if (!parsed.success) return warn('jarbas: mensagem inválida não enviada');
      ipc.send(IPC_RENDERER_TO_MAIN, parsed.data);
    },
    on(cb) {
      const listener = (_event: unknown, raw: unknown) => {
        const parsed = MainToRenderer.safeParse(raw);
        if (!parsed.success) return warn('jarbas: mensagem inválida recebida e ignorada');
        try {
          cb(parsed.data);
        } catch (e) {
          warn(`jarbas: erro no assinante: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      ipc.on(IPC_MAIN_TO_RENDERER, listener);
      return () => ipc.removeListener(IPC_MAIN_TO_RENDERER, listener);
    },
  };
}
