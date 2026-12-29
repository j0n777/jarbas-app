import { TERMINAL_STATUSES, type SessionInfo } from '@jarbas/protocol';
import type { SessionManager } from '@jarbas/core';

/*
 * Lote G: the continuous monitor. A routine runs the `monitor` skill in a session (run_skill via 'rotina'); this watcher waits for the
 * turn to end (the session goes idle: Claude's Stop), reads the last thing the skill said, closes the session and tells the user ONLY
 * when something changed (or the monitor could not finish). One monitor session at a time, a hard time limit. It never types into the
 * session and never reads anything but the final output; what it says to the user is plain text capped in length.
 */

export const MONITOR_POLL_MS = 3_000;
export const MONITOR_TIMEOUT_MS = 10 * 60_000;
export const MONITOR_SUMMARY_MAX = 300;
/** The fixed lead of a refusal because another monitor is running; main's runner turns it into `skipped_busy`. */
export const MONITOR_BUSY = 'monitor_busy';
const TAIL_CHARS = 6_000;

export type MonitorVerdict = { kind: 'unchanged' } | { kind: 'changed'; summary: string } | { kind: 'inconclusive' };

/**
 * The skill ends with one line: `RESULTADO: SEM MUDANÇA` or `RESULTADO: MUDOU — resumo`. The LAST such line of the output wins
 * (the terminal also shows what came before it). Anything else is inconclusive: shown to the user, never silently dropped.
 */
export function parseMonitorResult(output: string): MonitorVerdict {
  let last: MonitorVerdict = { kind: 'inconclusive' };
  const re = /RESULTADO:\s*(?:(SEM\s+MUDAN[CÇ]A)|MUDOU\s*[—–:-]\s*([^\r\n]*))/gi;
  for (const m of output.matchAll(re)) {
    if (m[1] !== undefined) last = { kind: 'unchanged' };
    else {
      const summary = (m[2] ?? '').replace(/\s+/g, ' ').trim().slice(0, MONITOR_SUMMARY_MAX);
      last = summary === '' ? { kind: 'inconclusive' } : { kind: 'changed', summary };
    }
  }
  return last;
}

export interface MonitorClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): () => void;
}
const realClock: MonitorClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

export interface MonitorWatcherDeps {
  manager: Pick<SessionManager, 'get' | 'isIdle' | 'readSession' | 'stop'>;
  /** The user-facing line (the server broadcasts it as `monitor_notice`). */
  notify(name: string, text: string): void;
  audit?(action: string, detail: Record<string, unknown>): void;
  log?(msg: string, extra?: Record<string, unknown>): void;
  clock?: MonitorClock;
  pollMs?: number;
  timeoutMs?: number;
}

export class MonitorWatcher {
  readonly #d: MonitorWatcherDeps;
  readonly #clock: MonitorClock;
  #active: { sessionId: string; cancel: () => void } | undefined;

  constructor(d: MonitorWatcherDeps) {
    this.#d = d;
    this.#clock = d.clock ?? realClock;
  }

  /** True while a monitor session is being watched (the global limit is one). */
  busy(): boolean {
    return this.#active !== undefined;
  }

  /** Starts watching `sessionId`; `name` is the monitor's short name (shown in the notice). */
  watch(sessionId: string, name: string): void {
    if (this.#active) throw new Error(MONITOR_BUSY);
    const started = this.#clock.now();
    let idleSeen = 0;
    const entry = { sessionId, cancel: () => {} };
    this.#active = entry;
    const finish = (code: string, notice?: string) => {
      entry.cancel();
      if (this.#active === entry) this.#active = undefined;
      this.#d.audit?.('monitor_run', { result: code });
      if (notice !== undefined) this.#d.notify(name, notice);
    };
    const settle = async (info: SessionInfo | undefined, timedOut: boolean) => {
      let output = '';
      try {
        if (info) output = this.#d.manager.readSession(sessionId, TAIL_CHARS).output;
      } catch (err) {
        this.#d.log?.('monitor: read failed', { error: err instanceof Error ? err.name : 'unknown' });
      }
      const v = parseMonitorResult(output);
      // the session did its job: close it (a failure to close is logged, the verdict still counts)
      if (info && !TERMINAL_STATUSES.includes(info.status)) await this.#d.manager.stop(sessionId, 'monitor concluído', 'system').catch((err: unknown) => this.#d.log?.('monitor: stop failed', { error: err instanceof Error ? err.name : 'unknown' }));
      if (v.kind === 'unchanged') return finish('unchanged');
      if (v.kind === 'changed') return finish('changed', v.summary);
      return finish(timedOut ? 'timeout' : 'inconclusive', timedOut ? 'o monitor passou de 10 minutos sem terminar e foi encerrado' : 'o monitor terminou sem um resultado claro: confira a sessão');
    };
    const tick = () => {
      let info: SessionInfo | undefined;
      try {
        info = this.#d.manager.get(sessionId);
      } catch {
        info = undefined;
      }
      if (!info) return finish('lost', 'a sessão do monitor sumiu antes de terminar');
      if (TERMINAL_STATUSES.includes(info.status)) return void settle(info, false);
      if (this.#clock.now() - started >= (this.#d.timeoutMs ?? MONITOR_TIMEOUT_MS)) return void settle(info, true);
      // two idle readings in a row: the turn really ended (not the gap before the prompt is taken)
      idleSeen = this.#d.manager.isIdle(sessionId) ? idleSeen + 1 : 0;
      if (idleSeen >= 2) return void settle(info, false);
      entry.cancel = this.#clock.setTimeout(tick, this.#d.pollMs ?? MONITOR_POLL_MS);
    };
    entry.cancel = this.#clock.setTimeout(tick, this.#d.pollMs ?? MONITOR_POLL_MS);
  }
}
