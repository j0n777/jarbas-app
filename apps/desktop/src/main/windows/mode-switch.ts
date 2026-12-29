import type { AppearanceMode } from '../../shared/ipc';
import type { Log } from '../layout-store';

/*
 * Plan 3E: "Modo canvas" / "Modo sistema" at runtime (spec §1), apart from Electron so every rule runs under vitest:
 * - one switch at a time; requests made meanwhile coalesce into one pending slot (the latest wins), so a burst of
 *   alternating mode_set runs the current switch plus at most one more;
 * - refused while the wake word retrains (nothing saved);
 * - saved, then audited (`appearance_mode`, codes only) right after the save, then the WindowManager swaps the windows;
 * - windows that failed to open: if a window to act from remains, the same choice retries; if none remains, back to
 *   the canvas mode (saved, audited); if even the canvas cannot open, the app quits (never alive without a window);
 * - `switching` is true for the whole switch (main's window-all-closed never quits in between).
 */

export interface ModeSwitcherOptions {
  initial: AppearanceMode;
  save(mode: AppearanceMode): Promise<void>;
  /** `force`: reopen the mode's windows even when the manager thinks they are open (a second instance found none). */
  windows: { setMode(mode: AppearanceMode, force: boolean): Promise<void>; hasMainWindow(): boolean };
  isTraining(): boolean;
  isQuitting(): boolean;
  /** The native "wait for the retraining" box. */
  refuseWhileTraining(): Promise<void>;
  /** The appearance_mode audit (queued by the caller while the daemon is down). */
  audit(mode: AppearanceMode): void;
  /** The radios get the saved mode (after every request, done or refused). */
  emitAppearance(): void;
  quit(): void;
  log: Log;
}

interface Pending {
  mode: AppearanceMode;
  /** Reopen the saved mode's windows even though it is the current one (a second instance found none). */
  retry: boolean;
  /**
   * Recovery (the dock keeps crashing), not the user's choice: runs even while the wake word retrains. Safe: the
   * training lives in main and goes on when the assistant's window goes (VoiceSetupService#leave only stops the
   * recording); the windows are destroyed, never closed, so the quit/close guard is not involved.
   */
  recovery: boolean;
}

const errName = (e: unknown): string => (e instanceof Error ? e.name : 'unknown');

export class ModeSwitcher {
  readonly #o: ModeSwitcherOptions;
  #mode: AppearanceMode;
  #broken = false;
  #switching = false;
  #next: Pending | undefined;
  #running: Promise<void> | undefined;

  constructor(o: ModeSwitcherOptions) {
    this.#o = o;
    this.#mode = o.initial;
  }

  /** The saved mode. */
  get mode(): AppearanceMode {
    return this.#mode;
  }

  /** A switch is in progress (its windows may be all gone for a moment). */
  get switching(): boolean {
    return this.#switching;
  }

  /** mode_set: after the running switch, if any; a later request replaces one still waiting. */
  request(mode: AppearanceMode): Promise<void> {
    this.#next = { mode, retry: false, recovery: false };
    return this.#pump();
  }

  /** The dock keeps crashing (its crash limiter gave up): the canvas mode instead of a dead 44 px bar, even mid-training. */
  fallBackToCanvas(): Promise<void> {
    this.#o.log('appearance: the dock keeps crashing; back to the canvas mode');
    this.#next = { mode: 'canvas', retry: false, recovery: true };
    return this.#pump();
  }

  /**
   * A second instance: when the saved mode's windows are missing (a failed switch), open them again and say true;
   * false when there is a window to focus (or a switch is already running).
   */
  ensureWindows(): boolean {
    if (this.#running) return false;
    if (!this.#broken && this.#o.windows.hasMainWindow()) return false;
    this.#next = { mode: this.#mode, retry: true, recovery: false };
    void this.#pump();
    return true;
  }

  /** Never rejects: a failing step (a refusal box that throws) is logged and the pending slot still runs. */
  #pump(): Promise<void> {
    if (this.#running) return this.#running;
    const run = (async () => {
      try {
        while (this.#next) {
          const n = this.#next;
          this.#next = undefined;
          try {
            await this.#switch(n);
          } catch (e) {
            this.#o.log('appearance: switch failed', { error: errName(e) });
          }
        }
      } finally {
        this.#running = undefined;
      }
    })();
    this.#running = run;
    return run;
  }

  async #switch({ mode, retry, recovery }: Pending): Promise<void> {
    if (this.#o.isQuitting() || (mode === this.#mode && !this.#broken && !retry)) return this.#o.emitAppearance();
    this.#switching = true;
    try {
      if (mode !== this.#mode) {
        if (!recovery && this.#o.isTraining()) return await this.#o.refuseWhileTraining();
        try {
          await this.#o.save(mode);
        } catch (e) {
          this.#o.log('appearance: change failed', { error: errName(e) });
          return;
        }
        this.#mode = mode;
        this.#o.audit(mode);
      }
      await this.#open(mode, retry);
    } finally {
      this.#switching = false;
      this.#o.emitAppearance();
    }
  }

  async #open(mode: AppearanceMode, force: boolean): Promise<void> {
    try {
      await this.#o.windows.setMode(mode, force);
      this.#broken = false;
      return;
    } catch (e) {
      this.#broken = true;
      this.#o.log('appearance: change failed', { error: errName(e) });
    }
    // a window to act from remains: the user retries from it (the same choice reopens)
    if (this.#o.windows.hasMainWindow()) return;
    if (mode === 'canvas') {
      this.#o.log('appearance: the canvas mode failed to open; quitting');
      return this.#o.quit();
    }
    this.#o.log('appearance: system mode failed to open; back to the canvas mode');
    try {
      await this.#o.save('canvas');
    } catch (e) {
      this.#o.log('appearance: change failed', { error: errName(e) });
    }
    this.#mode = 'canvas';
    this.#o.audit('canvas');
    try {
      await this.#o.windows.setMode('canvas', true);
      this.#broken = false;
    } catch (e) {
      this.#o.log('appearance: the canvas mode failed to open; quitting', { error: errName(e) });
      this.#o.quit();
    }
  }
}
