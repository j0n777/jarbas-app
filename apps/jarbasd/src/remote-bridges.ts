import { randomUUID } from 'node:crypto';
import type { AuditActor } from '@jarbas/core';
import {
  type BridgeAvailability,
  type BridgeId,
  type BridgeWait,
  type GrokReplies,
  type GrokSendResult,
  GrokSettingsPatch,
  GrokStoredSettings,
  type GrokStatusView,
  MUSE_THREAD_RE,
  type MuseAskResult,
  type MuseStatusView,
  type ServerMessage,
} from '@jarbas/protocol';
import { createGrokBridge, type GrokConfig, GrokError, type GrokFetch, validateCallbackBase, validateWebhookUrl } from './grok-bridge';
import { createMuseBridge, MUSE_ASK_TIMEOUT_MS, type MuseBridgeOptions, MuseError } from './muse-bridge';

/*
 * The two bridges that leave this computer: Grok Bot (its official routine webhook) and Muse (experimental, through the
 * community tool the user installed). One service for both doors, like hermes-service: the brain's tools (always after a card)
 * and the interface's own requests (the user's click on text the user typed). Both are off until the user turns them on.
 * The audit has codes, counts and booleans only: never a text, a reply, an address or a key.
 */

export const GROK_BRIDGE_UNAVAILABLE = 'a ponte com o Grok Bot está indisponível';
export const MUSE_BRIDGE_UNAVAILABLE = 'a ponte com o Muse está indisponível';
export const GROK_KEY_NEEDS_URL = 'cadastre o endereço da rotina antes da chave';
export const GROK_BAD_URL = 'endereço inválido: use https e um servidor público, sem usuário nem senha';
export const GROK_CANCELLED = 'o envio ao Grok Bot foi cancelado; a execução pode ter começado mesmo assim';
const GROK_SEND_LIMIT_MS = 20_000;

/** One string per key (the daemon's `kv` table). `undefined` deletes it. */
export interface BridgeStore {
  get(key: string): string | undefined;
  set(key: string, value: string | undefined): void;
}

export function memoryBridgeStore(): BridgeStore {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k),
    set: (k, v) => {
      if (v === undefined) map.delete(k);
      else map.set(k, v);
    },
  };
}

export type BridgeOrigin = BridgeWait['origin'];

export interface RemoteBridgesOptions {
  store: BridgeStore;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  broadcast(msg: ServerMessage): void;
  log(msg: string, meta?: Record<string, unknown>): void;
  /** Tests: a fake Grok Bot. */
  grok?: { fetch?: GrokFetch };
  /** Tests: a fake muse-assistant. */
  muse?: Pick<MuseBridgeOptions, 'binary' | 'resolve' | 'env'>;
  now?: () => number;
}

export interface MuseConversation {
  thread?: string;
  newThread?: boolean;
}

export interface RemoteBridges {
  grok: {
    status(): GrokStatusView;
    availability(): BridgeAvailability;
    configure(patch: GrokSettingsPatch): Promise<GrokStatusView>;
    /** The value is kept in memory only (main re-sends it at every connect); empty clears. */
    setKey(value: string): GrokStatusView;
    send(origin: BridgeOrigin, text: string): Promise<GrokSendResult>;
    replies(): GrokReplies;
    /** Untrusted external text. */
    read(origin: BridgeOrigin, requestId: string): string | undefined;
  };
  muse: {
    status(): Promise<MuseStatusView>;
    /** Never starts the tool (only looks for it). */
    availability(): Promise<BridgeAvailability>;
    setEnabled(enabled: boolean): Promise<MuseStatusView>;
    ask(origin: BridgeOrigin, text: string, conversation?: MuseConversation): Promise<MuseAskResult>;
    lastThread(): string | undefined;
  };
  waits(): BridgeWait[];
  cancel(id: string): boolean;
  /** Aborts what is waiting and closes the callback listener; resolves when nothing is left running. */
  dispose(): Promise<void>;
}

const KV_GROK = 'grok_settings';
const KV_MUSE = 'muse_enabled';
const KV_MUSE_THREAD = 'muse_last_thread';

export function createRemoteBridges(o: RemoteBridgesOptions): RemoteBridges {
  const now = o.now ?? Date.now;
  let key = '';
  const running = new Map<string, { wait: BridgeWait; abort: AbortController; ended: Promise<void> }>();

  const config = (): GrokConfig => {
    try {
      const r = GrokStoredSettings.safeParse(JSON.parse(o.store.get(KV_GROK) ?? ''));
      if (r.success) return r.data;
    } catch {
      // nothing saved, or unreadable: off
    }
    return { enabled: false };
  };

  const record = (origin: BridgeOrigin, bridge: 'grok' | 'muse', detail: Record<string, unknown>) =>
    o.audit(origin === 'brain' ? 'brain' : 'user', `${origin === 'brain' ? 'brain' : 'ui'}_${bridge}`, detail);

  /** Runs one send under a visible wait: 'waiting', then exactly one final state. */
  const waited = async <T>(bridge: BridgeId, origin: BridgeOrigin, limitMs: number, run: (signal: AbortSignal) => Promise<T>, stateOf: (err: unknown) => BridgeWait['state']): Promise<T> => {
    const abort = new AbortController();
    const wait: BridgeWait = { id: randomUUID(), bridge, origin, state: 'waiting', startedAt: now(), limitMs };
    let ended = () => {};
    running.set(wait.id, { wait, abort, ended: new Promise<void>((r) => (ended = r)) });
    let state: BridgeWait['state'] = 'failed';
    try {
      o.broadcast({ type: 'bridge_wait', wait });
      const r = await run(abort.signal);
      state = 'done';
      return r;
    } catch (err) {
      state = abort.signal.aborted ? 'cancelled' : stateOf(err);
      throw err;
    } finally {
      running.delete(wait.id);
      ended();
      o.broadcast({ type: 'bridge_wait', wait: { ...wait, state } });
    }
  };

  const grok = createGrokBridge({
    config,
    key: () => key || undefined,
    ...(o.grok?.fetch ? { fetch: o.grok.fetch } : {}),
    now,
    onReply: ({ requestId, chars }) => {
      o.audit('system', 'grok_reply', { chars });
      const sentAt = grok.replies().find((r) => r.requestId === requestId)?.sentAt ?? now();
      o.broadcast({ type: 'grok_reply', reply: { requestId, sentAt, status: 'answered', chars } });
    },
  });

  /** The listener is open only while the bridge is on and has both halves of the return path. */
  const syncCallback = async (): Promise<void> => {
    const c = config();
    if (c.enabled && c.webhookUrl !== undefined && c.callbackPort !== undefined && c.callbackBase !== undefined) await grok.startCallback();
    else await grok.stopCallback();
  };
  void syncCallback().catch(() => o.log('grok callback listener could not start'));

  const museEnabled = () => o.store.get(KV_MUSE) === '1';
  const muse = createMuseBridge({ ...o.muse, enabled: museEnabled, now });
  const lastThread = (): string | undefined => {
    const t = o.store.get(KV_MUSE_THREAD);
    return t !== undefined && MUSE_THREAD_RE.test(t) ? t : undefined;
  };
  const museStatus = async (): Promise<MuseStatusView> => ({ enabled: museEnabled(), ...(await muse.status()) });

  return {
    grok: {
      status: () => grok.status(),
      availability: () => {
        const s = grok.status();
        if (!s.enabled) return { available: false, reason: new GrokError('disabled').message };
        if (!s.configured) return { available: false, reason: new GrokError('not_configured').message };
        return s.hasKey ? { available: true } : { available: false, reason: new GrokError('no_key').message };
      },
      configure: async (raw) => {
        const patch = GrokSettingsPatch.parse(raw);
        const before = config();
        const next: GrokConfig = { ...before };
        if (patch.enabled !== undefined) next.enabled = patch.enabled;
        if (patch.webhookUrl === null) delete next.webhookUrl;
        else if (patch.webhookUrl !== undefined) {
          const url = validateWebhookUrl(patch.webhookUrl);
          if (!url.ok) throw new Error(GROK_BAD_URL);
          next.webhookUrl = url.url;
        }
        if (patch.callbackBase === null) delete next.callbackBase;
        else if (patch.callbackBase !== undefined) {
          const url = validateCallbackBase(patch.callbackBase);
          if (!url.ok) throw new Error(GROK_BAD_URL);
          next.callbackBase = url.url;
        }
        if (patch.callbackPort === null) delete next.callbackPort;
        else if (patch.callbackPort !== undefined) next.callbackPort = patch.callbackPort;
        // the key was given for that address: another one never receives it (main drops its encrypted copy too)
        const moved = before.webhookUrl !== next.webhookUrl;
        if (moved) key = '';
        o.store.set(KV_GROK, JSON.stringify(next));
        o.audit('user', 'grok_settings_set', { enabled: next.enabled, configured: next.webhookUrl !== undefined, addressChanged: moved, callback: next.callbackPort !== undefined && next.callbackBase !== undefined });
        await syncCallback();
        return grok.status();
      },
      setKey: (value) => {
        if (value !== '' && config().webhookUrl === undefined) throw new Error(GROK_KEY_NEEDS_URL);
        if (value !== key) {
          key = value;
          o.audit('user', 'grok_key_set', { defined: value !== '' });
        }
        return grok.status();
      },
      send: async (origin, text) => {
        // before the request leaves: a crash in the middle still leaves a trace that a confirmed text was sent
        record(origin, 'grok', { op: 'send_start' });
        try {
          const r = await waited('grok', origin, GROK_SEND_LIMIT_MS, (signal) => grok.send(text, { signal }).catch((err: unknown) => {
            throw signal.aborted ? new Error(GROK_CANCELLED) : err;
          }), (err) => (err instanceof GrokError && err.code === 'timeout' ? 'timeout' : 'failed'));
          record(origin, 'grok', { op: 'send', ok: true, callback: r.callback });
          return r;
        } catch (err) {
          record(origin, 'grok', { op: 'send', ok: false, code: err instanceof GrokError ? err.code : 'cancelled' });
          throw err;
        }
      },
      replies: () => ({ replies: grok.replies() }),
      read: (origin, requestId) => {
        const text = grok.read(requestId);
        record(origin, 'grok', { op: 'read', ok: text !== undefined, chars: text?.length ?? 0 });
        return text;
      },
    },
    muse: {
      status: museStatus,
      availability: async () => {
        try {
          await muse.detect();
          return { available: true };
        } catch (err) {
          return { available: false, reason: err instanceof MuseError ? err.message : new MuseError('run_failed').message };
        }
      },
      setEnabled: async (enabled) => {
        if (enabled !== museEnabled()) {
          o.store.set(KV_MUSE, enabled ? '1' : undefined);
          o.audit('user', 'muse_set', { enabled });
        }
        return museStatus();
      },
      ask: async (origin, text, conversation = {}) => {
        record(origin, 'muse', { op: 'ask_start' });
        try {
          const r = await waited('muse', origin, MUSE_ASK_TIMEOUT_MS, (signal) => muse.ask(text, { ...conversation, signal }), (err) => (err instanceof MuseError && err.code === 'timeout' ? 'timeout' : 'failed'));
          // no id reported: forget the older one, or "anterior" would continue the wrong talk
          o.store.set(KV_MUSE_THREAD, r.thread);
          record(origin, 'muse', { op: 'ask', ok: true, chars: r.reply.length, continued: conversation.thread !== undefined });
          return r;
        } catch (err) {
          record(origin, 'muse', { op: 'ask', ok: false, code: err instanceof MuseError ? err.code : 'run_failed' });
          throw err;
        }
      },
      lastThread,
    },
    waits: () => [...running.values()].map((r) => r.wait),
    cancel: (id) => {
      const r = running.get(id);
      r?.abort.abort();
      return r !== undefined;
    },
    dispose: async () => {
      const all = [...running.values()];
      for (const r of all) r.abort.abort();
      await Promise.all([...all.map((r) => r.ended), grok.dispose()]);
    },
  };
}
