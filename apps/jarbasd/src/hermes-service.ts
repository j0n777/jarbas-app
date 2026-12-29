import { randomUUID } from 'node:crypto';
import type { AuditActor } from '@jarbas/core';
import {
  type BridgesState,
  type BridgeWait,
  HERMES_PROFILE_ID_RE,
  HERMES_SESSION_ID_RE,
  type HermesAskResult,
  type ServerMessage,
} from '@jarbas/protocol';
import {
  HERMES_ASK_TIMEOUT_MS,
  type HermesBridge,
  HermesError,
  type HermesProfile,
  type HermesSession,
} from './hermes-bridge';

/*
 * One Hermes service for both doors: the brain's tools (after the user confirmed the text on a card) and the interface's own
 * requests (the user's click on text the user typed). It remembers the last session per profile, shows every wait
 * (`bridge_wait`: 'waiting', then exactly one final state), allows cancelling it, and audits codes, the profile, counts and
 * booleans only — never a message, a reply, a title or a path.
 */

export const HERMES_BRIDGE_UNAVAILABLE = 'a ponte com o Hermes está indisponível';

/** Where the last session id of each profile lives (the daemon keeps it in `kv`). `set(profile, undefined)` forgets it. */
export interface HermesSessionStore {
  get(profile: string): string | undefined;
  set(profile: string, sessionId: string | undefined): void;
}

export function memoryHermesSessions(): HermesSessionStore {
  const map = new Map<string, string>();
  return {
    get: (profile) => map.get(profile),
    set: (profile, id) => {
      if (id === undefined) map.delete(profile);
      else map.set(profile, id);
    },
  };
}

export type HermesOrigin = BridgeWait['origin'];

export interface HermesServiceOptions {
  bridge: HermesBridge;
  sessions: HermesSessionStore;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  broadcast(msg: ServerMessage): void;
  now?: () => number;
  timeoutMs?: number;
}

export interface HermesService {
  state(): Promise<BridgesState>;
  profiles(origin: HermesOrigin): Promise<HermesProfile[]>;
  sessions(origin: HermesOrigin, profile: string, limit: number): Promise<HermesSession[]>;
  /** `sessao`: absent or 'nova' = new session; 'anterior' = the last one of this profile; anything else = a session id. */
  ask(origin: HermesOrigin, profile: string, text: string, sessao?: string): Promise<HermesAskResult>;
  lastSession(profile: string): string | undefined;
  /** The asks still waiting. */
  waits(): BridgeWait[];
  /** Aborts one waiting ask; false when there is none with that id. */
  cancel(id: string): boolean;
  /** Shutdown: aborts every ask and resolves once their processes are gone and their audit rows written. */
  cancelAll(): Promise<void>;
}

export function createHermesService(o: HermesServiceOptions): HermesService {
  const now = o.now ?? Date.now;
  const timeoutMs = o.timeoutMs ?? HERMES_ASK_TIMEOUT_MS;
  const running = new Map<string, { wait: BridgeWait; abort: AbortController; ended: Promise<void> }>();
  const busy = new Set<string>();

  const record = (origin: HermesOrigin, detail: Record<string, unknown>) =>
    origin === 'brain' ? o.audit('brain', 'brain_hermes', detail) : o.audit('user', 'ui_hermes', detail);

  const fail = (origin: HermesOrigin, op: string, err: unknown, extra: Record<string, unknown> = {}): never => {
    const e = err instanceof HermesError ? err : new HermesError('run_failed');
    record(origin, { op, ok: false, code: e.code, ...extra });
    throw e;
  };

  const lastSession = (profile: string): string | undefined => {
    if (!HERMES_PROFILE_ID_RE.test(profile)) return undefined;
    const id = o.sessions.get(profile);
    return id !== undefined && HERMES_SESSION_ID_RE.test(id) ? id : undefined;
  };

  /** The session to resume (undefined = a new one). */
  const resolveSession = (profile: string, sessao: string | undefined): string | undefined => {
    if (sessao === undefined || sessao === 'nova') return undefined;
    if (sessao === 'anterior') {
      const id = lastSession(profile);
      if (id === undefined) throw new HermesError('no_previous_session');
      return id;
    }
    if (!HERMES_SESSION_ID_RE.test(sessao)) throw new HermesError('invalid_input');
    return sessao;
  };

  const push = (wait: BridgeWait) => o.broadcast({ type: 'bridge_wait', wait });

  return {
    state: async () => {
      try {
        const { version } = await o.bridge.detect();
        return { hermes: { available: true, version } };
      } catch (err) {
        const e = err instanceof HermesError ? err : new HermesError('run_failed');
        return { hermes: { available: false, reason: e.message } };
      }
    },

    profiles: async (origin) => {
      try {
        const r = await o.bridge.listProfiles();
        record(origin, { op: 'profiles', ok: true, count: r.length });
        return r;
      } catch (err) {
        return fail(origin, 'profiles', err);
      }
    },

    sessions: async (origin, profile, limit) => {
      try {
        const r = await o.bridge.listSessions(profile, limit);
        record(origin, { op: 'sessions', ok: true, profile, count: r.length });
        return r;
      } catch (err) {
        return fail(origin, 'sessions', err, { profile });
      }
    },

    ask: async (origin, profile, text, sessao) => {
      // an invalid profile is never written to the audit (it could be any text)
      if (!HERMES_PROFILE_ID_RE.test(profile)) return fail(origin, 'ask', new HermesError('invalid_input'));
      let session: string | undefined;
      try {
        if (busy.has(profile)) throw new HermesError('busy');
        session = resolveSession(profile, sessao);
      } catch (err) {
        return fail(origin, 'ask', err, { profile });
      }
      const abort = new AbortController();
      const wait: BridgeWait = {
        id: randomUUID(),
        bridge: 'hermes',
        target: profile,
        origin,
        state: 'waiting',
        startedAt: now(),
        limitMs: timeoutMs,
      };
      busy.add(profile);
      let end: BridgeWait['state'] = 'failed';
      let ended!: () => void;
      const finished = new Promise<void>((resolve) => (ended = resolve));
      try {
        // before the process starts: a crash in the middle still leaves a trace that a confirmed text was sent
        record(origin, { op: 'ask_start', profile });
        running.set(wait.id, { wait, abort, ended: finished });
        push(wait);
        const r = await o.bridge.ask(profile, text, { timeoutMs, signal: abort.signal, ...(session !== undefined ? { session } : {}) });
        end = 'done';
        const sessionId = r.sessionId ?? session;
        // a new session whose id Hermes did not report: forget the older one, or 'anterior' would continue the wrong talk
        o.sessions.set(profile, sessionId);
        const continued = session !== undefined;
        record(origin, { op: 'ask', ok: true, profile, chars: r.reply.length, continued });
        return { reply: r.reply, ...(sessionId !== undefined ? { sessionId } : {}), continued };
      } catch (err) {
        const code = err instanceof HermesError ? err.code : 'run_failed';
        if (end !== 'done') end = code === 'timeout' ? 'timeout' : code === 'cancelled' ? 'cancelled' : 'failed';
        return fail(origin, 'ask', err, { profile });
      } finally {
        busy.delete(profile);
        if (running.delete(wait.id)) push({ ...wait, state: end });
        ended();
      }
    },

    lastSession,
    waits: () => [...running.values()].map((r) => r.wait),
    cancel: (id) => {
      const r = running.get(id);
      r?.abort.abort();
      return r !== undefined;
    },
    cancelAll: async () => {
      const pending = [...running.values()];
      for (const r of pending) r.abort.abort();
      await Promise.all(pending.map((r) => r.ended));
    },
  };
}
