import type { AppearanceMode } from '../../shared/ipc';
import type { Log } from '../layout-store';

/*
 * Plan 3E: the `appearance_mode {mode}` audit (codes only) goes through main's control client, which is closed while
 * the daemon starts or restarts. Like BackupService's audit, an entry that meets "not connected" waits in a bounded
 * queue and goes, in order, when the control connection opens; any other refusal is dropped with its error name logged.
 */

export const MODE_AUDIT_QUEUE_MAX = 20;
const NO_CONNECTION = 'sem conexão com o Jarbas';
const LOST = 'conexão perdida';

export interface ModeAuditOptions {
  audit(mode: AppearanceMode): Promise<void>;
  log: Log;
}

export class ModeAudit {
  readonly #o: ModeAuditOptions;
  readonly #queue: AppearanceMode[] = [];
  #flushing: Promise<void> | undefined;
  #again = false;

  constructor(o: ModeAuditOptions) {
    this.#o = o;
  }

  get pending(): number {
    return this.#queue.length;
  }

  /** A switch happened: queued, then sent now if the daemon is reachable. */
  record(mode: AppearanceMode): Promise<void> {
    // full: the oldest goes (never the one a running flush has in flight, which it removes itself)
    if (this.#queue.length >= MODE_AUDIT_QUEUE_MAX) this.#queue.splice(this.#flushing ? 1 : 0, 1);
    this.#queue.push(mode);
    return this.flush();
  }

  /** Sends what is queued, in order; stops (keeping the rest) at "not connected". The control open calls it too. */
  flush(): Promise<void> {
    if (this.#flushing) {
      this.#again = true;
      return this.#flushing;
    }
    this.#again = false;
    const run = this.#drain().then(() => {
      this.#flushing = undefined;
      if (this.#again && this.#queue.length > 0) return this.flush();
    });
    this.#flushing = run;
    return run;
  }

  async #drain(): Promise<void> {
    while (this.#queue.length > 0) {
      const mode = this.#queue[0]!;
      try {
        await this.#o.audit(mode);
      } catch (e) {
        const m = e instanceof Error ? e.message : '';
        if (m === NO_CONNECTION || m === LOST) return;
        // never the message (codes only in the log, like the audit itself)
        this.#o.log('appearance: audit refused by the daemon', { error: e instanceof Error ? e.name : 'unknown' });
      }
      this.#queue.shift();
    }
  }
}
