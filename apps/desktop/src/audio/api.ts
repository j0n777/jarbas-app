import type { IpcLike } from '../preload/api';
import { type AudioApi, AudioToMain, IPC_AUDIO_TO_MAIN, IPC_MAIN_TO_AUDIO, MainToAudio } from '../shared/audio-ipc';

/** `window.jarbasAudio`: one validated channel each way; never ipcRenderer nor the event object. */
export function createAudioApi(ipc: IpcLike, warn: (msg: string) => void): AudioApi {
  return {
    send(msg) {
      const parsed = AudioToMain.safeParse(msg);
      if (!parsed.success) return warn('jarbas-audio: mensagem inválida não enviada');
      ipc.send(IPC_AUDIO_TO_MAIN, parsed.data);
    },
    on(cb) {
      const listener = (_event: unknown, raw: unknown) => {
        const parsed = MainToAudio.safeParse(raw);
        if (!parsed.success) return warn('jarbas-audio: mensagem inválida recebida e ignorada');
        try {
          cb(parsed.data);
        } catch (e) {
          warn(`jarbas-audio: erro no assinante: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      ipc.on(IPC_MAIN_TO_AUDIO, listener);
      return () => ipc.removeListener(IPC_MAIN_TO_AUDIO, listener);
    },
  };
}
