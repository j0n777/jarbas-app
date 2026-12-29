import type { JarbasApi, LocalModelView } from '../../shared/ipc';

export interface LocalModelPrefs {
  /** The last `local_model_state` main sent (never an optimistic value); undefined until the first one. */
  getView(): LocalModelView | undefined;
  subscribe(cb: () => void): () => void;
  /** Reads the hardware again and recomputes the cards (the dialog asks when it opens). */
  refresh(): void;
  /** Only after the confirmation click: the download of that catalog id (runtime first, when missing). */
  download(id: string): void;
  cancel(): void;
  remove(id: string): void;
  /** Starts the server and makes it the brain. */
  use(id: string): void;
  setUnfiltered(on: boolean): void;
}

/** One per page that hosts the dialogs: follows main's `local_model_state`; sends ids and booleans only. */
export function createLocalModelPrefs(api: JarbasApi): LocalModelPrefs {
  let view: LocalModelView | undefined;
  const subs = new Set<() => void>();
  api.on((msg) => {
    if (msg.type !== 'local_model_state') return;
    view = msg.state;
    for (const cb of subs) cb();
  });
  return {
    getView: () => view,
    subscribe: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    refresh: () => api.send({ type: 'local_model_refresh' }),
    download: (id) => api.send({ type: 'local_model_download', id }),
    cancel: () => api.send({ type: 'local_model_cancel' }),
    remove: (id) => api.send({ type: 'local_model_remove', id }),
    use: (id) => api.send({ type: 'local_model_use', id }),
    setUnfiltered: (on) => api.send({ type: 'local_model_unfiltered', on }),
  };
}
