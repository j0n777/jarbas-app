import type { IpcLike } from '../preload/api';
import { type AuraApi, AuraState, IPC_MAIN_TO_AURA } from '../shared/aura-ipc';

/**
 * `window.jarbasAura`: one validated, incoming channel. There is deliberately no `send` (spec §4): the aura can only
 * ever learn the voice phase and the mic state; it never talks to main nor to the daemon.
 */
export function createAuraApi(ipc: Pick<IpcLike, 'on' | 'removeListener'>, warn: (msg: string) => void): AuraApi {
  return {
    on(cb) {
      const listener = (_event: unknown, raw: unknown) => {
        const parsed = AuraState.safeParse(raw);
        if (!parsed.success) return warn('jarbas-aura: mensagem inválida recebida e ignorada');
        try {
          cb(parsed.data);
        } catch (e) {
          warn(`jarbas-aura: erro no assinante: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      ipc.on(IPC_MAIN_TO_AURA, listener);
      return () => ipc.removeListener(IPC_MAIN_TO_AURA, listener);
    },
  };
}
