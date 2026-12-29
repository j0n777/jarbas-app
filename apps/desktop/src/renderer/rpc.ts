import type { FolderPurpose, JarbasApi, RendererToMainInput } from '../shared/ipc';

export type RequestInput = Extract<RendererToMainInput, { type: 'request' }>['req'];

export interface Rpc {
  /** Sends a daemon request through main; resolves with its result or rejects with the error text. */
  request(req: RequestInput, timeoutMs?: number): Promise<unknown>;
  /** Native folder picker (main's dialog.showOpenDialog); resolves undefined when cancelled. */
  pickFolder(purpose?: FolderPurpose): Promise<string | undefined>;
  dispose(): void;
}

export interface RpcOptions {
  schedule?: (fn: () => void, ms: number) => () => void;
}

const PICK_FOLDER_TIMEOUT_MS = 60 * 60_000;
/**
 * brain_say / brain_reset / new_conversation: main waits up to 120 s for them (a rotation may hold them 90 s on the
 * daemon); the renderer waits a little longer so main's own timeout answers first.
 */
export const LONG_RPC_MS = 125_000;

/** The text of a rejected request (or any thrown value), bounded. The one helper for this in the renderer. */
export const errMsg = (e: unknown, max = 300): string => (e instanceof Error ? e.message : String(e)).slice(0, max);

const defaultSchedule = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

/** Request/response over `window.jarbas` (ids `ui:N`; the store uses `state:N`, so answers never cross). */
export function createRpc(api: JarbasApi, opts: RpcOptions = {}): Rpc {
  const schedule = opts.schedule ?? defaultSchedule;
  const pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; cancel(): void }>();
  let n = 0;
  const off = api.on((msg) => {
    if (msg.type !== 'response') return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    p.cancel();
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error ?? 'erro'));
  });
  const call = (send: (id: string) => void, timeoutMs: number) => {
    const id = `ui:${++n}`;
    return new Promise<unknown>((resolve, reject) => {
      const cancel = schedule(() => {
        if (pending.delete(id)) reject(new Error('sem resposta do Jarbas (tempo esgotado)'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, cancel });
      try {
        send(id);
      } catch (e) {
        pending.delete(id);
        cancel();
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  };
  return {
    request(req, timeoutMs = 30_000) {
      return call((id) => api.send({ type: 'request', id, req }), timeoutMs);
    },
    async pickFolder(purpose) {
      // The native dialog stays open as long as the user wants: a long timeout only guards against a lost answer.
      const r = await call((id) => api.send({ type: 'pick-folder', id, ...(purpose ? { purpose } : {}) }), PICK_FOLDER_TIMEOUT_MS);
      const path = (r as { path?: unknown } | null | undefined)?.path;
      return typeof path === 'string' && path.length > 0 ? path : undefined;
    },
    dispose() {
      off();
      for (const p of pending.values()) {
        p.cancel();
        p.reject(new Error('cancelado'));
      }
      pending.clear();
    },
  };
}
