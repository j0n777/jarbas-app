import type { PairingInfo } from '../dialogs/Pairing';
import { type Rpc, createRpc } from '../rpc';
import { Store } from '../state/store';
import type { UiEffect } from '../state/types';
import type { ConnState, JarbasApi } from '../../shared/ipc';

export type ConnInfo = { state: ConnState; detail?: string };

/** The connection state as the pages label it (the same copy as App.tsx). */
export const CONN_LABEL: Record<ConnState, string> = {
  starting: 'Iniciando o Jarbas…',
  connecting: 'Conectando…',
  open: 'Conectado',
  reconnecting: 'Reconectando…',
  pairing: 'Pareamento necessário',
  error: 'Erro',
  stopped: 'Encerrado',
};

/** What every system-mode page (dock, session, dialogs) starts from: one store, one request channel, the last connection/pairing state. */
export interface PageHost {
  api: JarbasApi;
  store: Store;
  rpc: Rpc;
  conn(): ConnInfo;
  onConn(cb: (c: ConnInfo) => void): () => void;
  pairing(): PairingInfo | undefined;
  onPairing(cb: (p: PairingInfo | undefined) => void): () => void;
}

/**
 * The same bootstrap as App.tsx, for a page without the canvas: the store handles every message from main; `conn` and
 * `pairing` are kept so a message that arrives before a component subscribes is not lost. `outputSync` asks main for
 * the recent output first (a session window's terminal gets its history back). `sync` limits the store's requests
 * (re-list on open and push-driven) to the listed effects — a page asks the daemon only for what it shows; absent →
 * the full re-list, as the canvas.
 */
export function createPageHost(api: JarbasApi, opts: { outputSync?: boolean; sync?: ReadonlySet<UiEffect['type']> } = {}): PageHost {
  const store = new Store((msg) => api.send(msg), opts.sync ? { sync: opts.sync } : {});
  const rpc = createRpc(api);
  let conn: ConnInfo = { state: 'starting' };
  let pairing: PairingInfo | undefined;
  const connSubs = new Set<(c: ConnInfo) => void>();
  const pairSubs = new Set<(p: PairingInfo | undefined) => void>();
  api.on((msg) => {
    if (msg.type === 'conn') {
      conn = { state: msg.state, ...(msg.detail !== undefined ? { detail: msg.detail } : {}) };
      for (const cb of connSubs) cb(conn);
    } else if (msg.type === 'pairing') {
      pairing = { state: msg.state, ...(msg.detail !== undefined ? { detail: msg.detail } : {}), ...(msg.expiresAt !== undefined ? { expiresAt: msg.expiresAt } : {}) };
      for (const cb of pairSubs) cb(pairing);
    }
    store.handle(msg);
  });
  if (opts.outputSync) api.send({ type: 'output:sync' });
  return {
    api,
    store,
    rpc,
    conn: () => conn,
    onConn: (cb) => {
      connSubs.add(cb);
      return () => connSubs.delete(cb);
    },
    pairing: () => pairing,
    onPairing: (cb) => {
      pairSubs.add(cb);
      return () => pairSubs.delete(cb);
    },
  };
}
