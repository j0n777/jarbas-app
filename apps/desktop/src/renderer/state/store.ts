import { AutonomyState, BrainRequest, BridgeWaits, Health, MemoryList, MemoryProposal, MessagePage, PermissionCard, Project, ReflectionRecord, SessionInfo, SkillProposal, SkillView, Task, VaultSettings, VaultStatus } from '@jarbas/protocol';
import { z } from 'zod';
import type { MainToRenderer, RendererToMainInput } from '../../shared/ipc';
import { OutputBus, type OutputListener } from './output';
import { initialState, reduceWithEffects } from './reducers';
import type { UiAction, UiEffect, UiState } from './types';

const TICK_MS = 1000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** Output buffers kept for terminal sessions that are still shown as windows (most recent first, LRU). */
export const MAX_TERMINAL_BUFFERS = 10;
const TERMINAL = new Set(['done', 'error', 'stopped']);
/** How long after a bridge wait's limit the page drops it on its own (the final push was lost). */
export const BRIDGE_EXPIRY_GRACE_MS = 5000;
/** setTimeout's ceiling. */
const MAX_TIMER_MS = 2 ** 31 - 1;

type Kind = UiEffect['type'];

export interface StoreOptions {
  now?: () => number;
  /** Schedules `fn` after `ms`; returns a cancel function. Injectable for tests. */
  schedule?: (fn: () => void, ms: number) => () => void;
  output?: OutputBus;
  /**
   * Plan 3E: the effects this page syncs (a system-mode page shows only part of the state). An effect outside the set
   * is skipped entirely — never sent, never pending, never a sync error or a retry — whether it comes from the re-list
   * on open or from a push. Absent → every effect (the canvas, unchanged).
   */
  sync?: ReadonlySet<Kind>;
}

const defaultSchedule = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

/**
 * Thin controller around the pure reducer: owns the state, the output bus and the re-list requests triggered when
 * the connection opens. Output events are routed to the bus and never reduced into state.
 *
 * Lifetime rules: terminal sessions stay in state (and keep their windows) until a re-list no longer returns them
 * or `ui:close_session` is dispatched. Their output buffers are capped to the MAX_TERMINAL_BUFFERS most recently
 * updated; buffers of sessions that left the state are cleared.
 */
export class Store {
  private state: UiState = initialState;
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Map<string, Kind>();
  private readonly lastTick = new Map<string, number>();
  private readonly attempts = new Map<Kind, number>();
  private readonly retries = new Map<Kind, () => void>();
  private readonly failed = new Set<Kind>();
  private readonly expiries = new Map<string, () => void>();
  private counter = 0;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  readonly output: OutputBus;

  constructor(
    private readonly send: (msg: RendererToMainInput) => void,
    opts: StoreOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.schedule = opts.schedule ?? defaultSchedule;
    this.output = opts.output ?? new OutputBus();
    this.sync = opts.sync;
  }

  private readonly sync: ReadonlySet<Kind> | undefined;

  getState = (): UiState => this.state;

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };

  subscribeOutput = (sessionId: string, cb: OutputListener): (() => void) => this.output.subscribe(sessionId, cb);

  dispatch(action: UiAction): void {
    const prev = this.state;
    const { state, effects } = reduceWithEffects(prev, action.type === 'ui:at' ? action : { type: 'ui:at', at: this.now(), action });
    this.state = state;
    if (prev.conn === 'open' && state.conn !== 'open') this.resetSync();
    if (state.sessions !== prev.sessions) this.pruneOutput(action);
    if (state.bridgeWaits !== prev.bridgeWaits) this.armExpiries();
    for (const e of effects) this.run(e);
    if (state !== prev) for (const l of [...this.listeners]) this.safe(l);
  }

  /** One timer per open bridge wait, so a lost final push never leaves "Esperando…" on screen. */
  private armExpiries(): void {
    const live = new Set(this.state.bridgeWaits.map((w) => w.id));
    for (const [id, cancel] of this.expiries) {
      if (live.has(id)) continue;
      cancel();
      this.expiries.delete(id);
    }
    for (const w of this.state.bridgeWaits) {
      if (this.expiries.has(w.id)) continue;
      const ms = Math.min(MAX_TIMER_MS, Math.max(0, w.startedAt + w.limitMs + BRIDGE_EXPIRY_GRACE_MS - this.now()));
      this.expiries.set(
        w.id,
        this.schedule(() => {
          this.expiries.delete(w.id);
          this.dispatch({ type: 'ui:bridge_wait_expired', id: w.id });
        }, ms),
      );
    }
  }

  /** Feed every message from main here. */
  handle(msg: MainToRenderer): void {
    if (msg.type === 'push' && msg.msg.type === 'event' && msg.msg.stored.event.type === 'output') {
      const { sessionId, seq, event } = msg.msg.stored;
      if (event.type === 'output' && this.output.publish(sessionId, seq, event.text)) this.tick(sessionId);
      return;
    }
    if (msg.type === 'response') {
      this.onResponse(msg);
      return;
    }
    if (msg.type === 'output:snapshot') {
      this.output.seed(msg.sessionId, msg.seq, msg.text);
      return;
    }
    this.dispatch(msg);
  }

  private safe(fn: () => void): void {
    try {
      fn();
    } catch {
      // a faulty listener or transport must not break the store
    }
  }

  private tick(sessionId: string): void {
    const t = this.now();
    if (t - (this.lastTick.get(sessionId) ?? -Infinity) < TICK_MS) return;
    this.lastTick.set(sessionId, t);
    this.dispatch({ type: 'ui:output_tick', sessionId, at: t });
  }

  private pruneOutput(action: UiAction): void {
    const inner = action.type === 'ui:at' ? action.action : action;
    const sessions = this.state.sessions;
    // After a re-list or an explicit close, buffers of sessions no longer in state are dropped.
    if (inner.type === 'ui:sessions_loaded' || inner.type === 'ui:close_session') {
      for (const id of this.output.ids()) {
        if (!(id in sessions)) this.dropBuffer(id);
      }
      for (const id of [...this.lastTick.keys()]) if (!(id in sessions)) this.lastTick.delete(id);
    }
    const terminal = Object.values(sessions)
      .filter((s) => TERMINAL.has(s.status))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const s of terminal.slice(MAX_TERMINAL_BUFFERS)) this.dropBuffer(s.id);
  }

  private dropBuffer(id: string): void {
    this.output.clear(id);
    this.lastTick.delete(id);
  }

  private run(effect: UiEffect): void {
    if (this.sync && !this.sync.has(effect.type)) return;
    const id = `state:${++this.counter}`;
    this.pending.set(id, effect.type);
    try {
      this.send({ type: 'request', id, req: { type: effect.type } });
    } catch {
      this.pending.delete(id);
      this.fail(effect.type);
    }
  }

  private resetSync(): void {
    this.pending.clear();
    for (const cancel of this.retries.values()) cancel();
    this.retries.clear();
    this.attempts.clear();
    this.failed.clear();
  }

  private fail(kind: Kind): void {
    if (this.state.conn !== 'open') return;
    this.failed.add(kind);
    this.dispatch({ type: 'ui:sync_error', error: true });
    this.retries.get(kind)?.();
    const n = this.attempts.get(kind) ?? 0;
    this.attempts.set(kind, n + 1);
    const ms = Math.min(RETRY_BASE_MS * 2 ** n, RETRY_MAX_MS);
    this.retries.set(
      kind,
      this.schedule(() => {
        this.retries.delete(kind);
        if (this.state.conn === 'open') this.run({ type: kind });
      }, ms),
    );
  }

  private succeed(kind: Kind): void {
    this.attempts.delete(kind);
    this.retries.get(kind)?.();
    this.retries.delete(kind);
    if (this.failed.delete(kind) && this.failed.size === 0) this.dispatch({ type: 'ui:sync_error', error: false });
  }

  private onResponse(msg: Extract<MainToRenderer, { type: 'response' }>): void {
    const kind = this.pending.get(msg.id);
    if (!kind) return;
    this.pending.delete(msg.id);
    if (!msg.ok) return this.fail(kind);
    const parsed = this.parse(kind, msg.result);
    if (!parsed) return this.fail(kind);
    this.succeed(kind);
    this.dispatch(parsed);
  }

  private parse(kind: Kind, result: unknown): UiAction | undefined {
    switch (kind) {
      case 'list_sessions': {
        const r = z.array(SessionInfo).safeParse(result);
        return r.success ? { type: 'ui:sessions_loaded', sessions: r.data } : undefined;
      }
      case 'list_projects': {
        const r = z.array(Project).safeParse(result);
        return r.success ? { type: 'ui:projects_loaded', projects: r.data } : undefined;
      }
      case 'list_brain_requests': {
        const r = z.array(BrainRequest).safeParse(result);
        return r.success ? { type: 'ui:brain_requests_loaded', requests: r.data } : undefined;
      }
      case 'list_permission_cards': {
        const r = z.array(PermissionCard).safeParse(result);
        return r.success ? { type: 'ui:permission_cards_loaded', cards: r.data } : undefined;
      }
      case 'list_messages': {
        const r = MessagePage.safeParse(result);
        return r.success ? { type: 'ui:history_loaded', page: r.data } : undefined;
      }
      case 'list_memories': {
        const r = MemoryList.safeParse(result);
        return r.success ? { type: 'ui:memories_loaded', list: r.data } : undefined;
      }
      case 'list_memory_proposals': {
        const r = z.array(MemoryProposal).safeParse(result);
        return r.success ? { type: 'ui:proposals_loaded', proposals: r.data } : undefined;
      }
      case 'list_tasks': {
        const r = z.array(Task).safeParse(result);
        return r.success ? { type: 'ui:tasks_loaded', tasks: r.data } : undefined;
      }
      case 'get_autonomy': {
        const r = AutonomyState.safeParse(result);
        return r.success ? { type: 'ui:autonomy_loaded', state: r.data } : undefined;
      }
      case 'get_vault_settings': {
        const r = VaultSettings.safeParse(result);
        return r.success ? { type: 'ui:vault_settings_loaded', settings: r.data } : undefined;
      }
      case 'vault_status': {
        const r = VaultStatus.safeParse(result);
        return r.success ? { type: 'ui:vault_status_loaded', status: r.data } : undefined;
      }
      case 'list_reflections': {
        const r = z.array(ReflectionRecord).safeParse(result);
        return r.success ? { type: 'ui:reflections_loaded', records: r.data } : undefined;
      }
      case 'list_skill_proposals': {
        const r = z.array(SkillProposal).safeParse(result);
        return r.success ? { type: 'ui:skill_proposals_loaded', proposals: r.data } : undefined;
      }
      case 'list_skills': {
        const r = z.array(SkillView).safeParse(result);
        return r.success ? { type: 'ui:skills_loaded', skills: r.data } : undefined;
      }
      case 'bridge_waits': {
        const r = BridgeWaits.safeParse(result);
        return r.success ? { type: 'ui:bridge_waits_loaded', waits: r.data.waits } : undefined;
      }
      case 'health': {
        const r = Health.safeParse(result);
        if (!r.success) return undefined;
        // The daemon's sequence is lower than what we have seen: its database was reset. Accept the new numbering.
        const ours = Math.max(this.output.maxSeq(), ...Object.values(this.state.lastSeq), 0);
        if (r.data.lastSeq < ours) {
          this.output.resetSeqs();
          return { type: 'ui:seq_reset' };
        }
        return { type: 'ui:sync_error', error: this.failed.size > 0 };
      }
    }
  }
}
