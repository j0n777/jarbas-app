import type { JarbasApi } from '../../shared/ipc';
import type { RemoteUiMessage, RemoteView } from '../../shared/remote-ipc';

export interface RemotePrefs {
  /** The last `remote_state` main sent (never an optimistic value); undefined until the first one. */
  getState(): RemoteView | undefined;
  subscribe(cb: () => void): () => void;
  send(msg: RemoteUiMessage): void;
}

/** One per page that hosts the dialogs: follows main's `remote_state` (the "Celular" dialog). */
export function createRemotePrefs(api: JarbasApi): RemotePrefs {
  let state: RemoteView | undefined;
  const subs = new Set<() => void>();
  api.on((msg) => {
    if (msg.type !== 'remote_state') return;
    state = msg.state;
    for (const cb of subs) cb();
  });
  return {
    getState: () => state,
    subscribe: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    send: (msg) => api.send(msg),
  };
}
