import path from 'node:path';
import { ROUTER_CATALOG_MAX, type RouterCatalogEntry, ROUTINE_DAILY_CHECK_MS, ROUTINE_INTERVAL_DAILY_CAP, ROUTINES_MAX, type Routine, type RoutineInput, type RoutineTriggerSource, type RoutinesState, type VoiceEventDetail, type VoiceEventName } from '@jarbas/protocol';
import { type Clock, bumpIntervalRuns, intervalRunsToday, matchPhrase, nextDailyRun, nextIntervalRun, routineProblems } from '@jarbas/voice';
import type { MainToRenderer, RoutinesRendererMessage } from '../../shared/ipc';
import type { Log } from '../layout-store';
import { VoiceAuditSink } from '../voice/audit';
import { type RoutineBridge, RoutineRunner, type RoutineVoice, type RoutineWorld } from './runner';
import { RoutineStore, SAMPLE_ROUTINES } from './store';

export interface RoutineServiceOptions {
  /** Electron's profile dir: routines.json lives here, next to voice-settings.json. */
  userDataDir: string;
  bridge: RoutineBridge & {
    voiceEvent<E extends VoiceEventName>(event: E, detail: VoiceEventDetail[E]): Promise<void>;
    /** The renderer channel (Bridge.send): validated and credential-scanned there. */
    send(msg: MainToRenderer): boolean;
  };
  voice: RoutineVoice & {
    /** The clap detector's triple mode: on while a claps3 routine is enabled. */
    setClaps3(on: boolean): void;
    /** The stop button's path: the speech stops (and comes back here as stopFromVoice). */
    stopSpeaking(): void;
  };
  world: RoutineWorld;
  clock?: Clock;
  log: Log;
  budgetMs?: number;
}

const NO_CONNECTION = 'sem conexão com o Jarbas';
const LOST = 'conexão perdida';
const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/**
 * Main's routine hub (spec 3R §1): owns routines.json (RoutineStore), receives the triggers — a phrase from the
 * VoiceController's port, three claps from the VoiceService, the 30 s daily check, the once-per-process start — and the
 * renderer's messages (the "Rotinas" dialog only: Bridge.onRoutines, main frame only), runs them through the
 * RoutineRunner and audits each run through the daemon as `voice_event {event:'routine'}` (codes and counts only).
 * Every dispatch stamps lastRunAt (and starts its save) BEFORE the routine is queued (a restart never repeats a daily routine).
 */
export class RoutineService {
  readonly #o: RoutineServiceOptions;
  readonly #clock: Clock;
  readonly #store: RoutineStore;
  readonly #audit: VoiceAuditSink;
  readonly #runner: RoutineRunner;
  #routines: Routine[] = [];
  #loaded = false;
  #running: string | undefined;
  #said = '';
  #connOpen = false;
  #voiceSeen = false;
  #startFired = false;
  #closed = false;
  #tick: (() => void) | undefined;
  #lastEmitted = '';
  #claps3: boolean | undefined;
  /** Plan 3S-1: a restore is replacing routines.json (suspend → reload): nothing fires, nothing is saved, no tick. */
  #suspended = false;

  constructor(o: RoutineServiceOptions) {
    this.#o = o;
    this.#clock = o.clock ?? realClock;
    // an invalid routines.json (also one breaking the list limits) loads as an empty list and is copied aside to
    // routines.json.invalid-<now> before the first routines_set writes over it
    this.#store = new RoutineStore(path.join(o.userDataDir, 'routines.json'), o.log, () => this.#clock.now());
    this.#audit = new VoiceAuditSink({
      channel: o.bridge,
      send: (event, detail) => o.bridge.voiceEvent(event, detail),
      retryable: (e) => e instanceof Error && (e.message === NO_CONNECTION || e.message === LOST),
      log: o.log,
    });
    this.#runner = new RoutineRunner({
      bridge: o.bridge,
      voice: o.voice,
      world: o.world,
      focusTask: (taskId) => o.bridge.send({ type: 'focus_task', taskId }),
      clock: this.#clock,
      audit: (detail) => void this.#audit.record('voice_routine', detail),
      // only state + emit here: never close the runner from inside its own callback
      onRunning: (id) => {
        this.#running = id;
        this.#emit();
      },
      onSaid: (text) => {
        this.#said = text;
        this.#emit();
      },
      log: o.log,
      ...(o.budgetMs !== undefined ? { budgetMs: o.budgetMs } : {}),
    });
  }

  get state(): RoutinesState {
    return { routines: this.#routines.map((r) => ({ ...r })), ...(this.#running !== undefined ? { running: this.#running } : {}), ...(this.#said !== '' ? { said: this.#said } : {}) };
  }

  /** Loads routines.json (the two disabled samples, saved, only when the file does not exist), emits, starts the ticks. */
  async start(): Promise<void> {
    const { routines, fresh } = await this.#store.load();
    if (this.#closed) return;
    this.#routines = fresh ? SAMPLE_ROUTINES.map((r) => ({ ...r })) : routines;
    if (fresh) await this.#save();
    if (this.#closed) return;
    this.#loaded = true;
    this.#syncClaps3();
    this.#emit();
    this.#scheduleTick();
    this.#maybeStart();
  }

  /** The "Rotinas" dialog (main frame only, strict schema: the Bridge already checked both). */
  onRenderer(msg: RoutinesRendererMessage): void {
    if (!this.#loaded || this.#closed) return;
    if (this.#suspended) {
      // nothing is saved during a restore, and the dialog is told so (it keeps what was typed)
      if (msg.type === 'routines_set' || msg.type === 'routines_delete') this.#o.bridge.send({ type: 'routines_refused' });
      return;
    }
    switch (msg.type) {
      case 'routines_set':
        this.#set(msg.routine);
        return;
      case 'routines_delete':
        this.#delete(msg.id);
        return;
      case 'routines_run':
        this.#fire(msg.id, 'manual');
        return;
      case 'routines_stop':
        this.#runner.stop();
        this.#o.voice.stopSpeaking();
        return;
    }
  }

  /** The user told Jarbas to stop ("parar", the stop button, the open palm): the routine and its music stop with the speech. */
  stopFromVoice(): void {
    this.#runner.stop();
  }

  /** VoiceController port: a final transcript as a routine phrase (true = taken; the turn closes there). */
  phrase(text: string): boolean {
    if (!this.#loaded || this.#closed || this.#suspended) return false;
    const id = matchPhrase(text, this.#routines);
    if (id === undefined) return false;
    this.#fire(id, 'phrase');
    return true;
  }

  /**
   * Frente 2: the enabled phrase routines the daemon's router may map a paraphrase to (id and phrase only, never the actions),
   * at most ROUTER_CATALOG_MAX. Empty while loading, closed or suspended.
   */
  catalog(): RouterCatalogEntry[] {
    if (!this.#loaded || this.#closed || this.#suspended) return [];
    const out: RouterCatalogEntry[] = [];
    for (const r of this.#routines) {
      if (out.length >= ROUTER_CATALOG_MAX) break;
      if (r.enabled && r.trigger.kind === 'phrase') out.push({ id: r.id, phrase: r.trigger.text });
    }
    return out;
  }

  /**
   * Frente 2: the router picked this routine. Revalidated here (the daemon's answer is a hint, not an authority): it must be an
   * enabled phrase routine right now. Runs as a phrase trigger, so nothing it does is more than what saying the phrase would do.
   * False = refused (nothing ran).
   */
  fireByRouter(id: string): boolean {
    if (!this.#loaded || this.#closed || this.#suspended) return false;
    const r = this.#routines.find((x) => x.id === id);
    if (!r || !r.enabled || r.trigger.kind !== 'phrase') return false;
    this.#fire(id, 'phrase');
    return true;
  }

  /** Three claps (VoiceService): the enabled claps3 routine, if any (false = ignored, the service audits that). */
  claps3(): boolean {
    if (!this.#loaded || this.#closed || this.#suspended) return false;
    const r = this.#routines.find((x) => x.enabled && x.trigger.kind === 'claps3');
    if (!r) return false;
    this.#fire(r.id, 'claps3');
    return true;
  }

  /**
   * Vision: the camera saw the user arrive after `awayMs` away. The first enabled `chegada` routine whose threshold (hours) the absence
   * reached, and that has not run today, fires (at most one routine; "today" = the local day, counted in routines.json like the interval
   * routine's cap, so a manual "Executar agora" never uses it up). False: nothing fired. Held while the control connection is closed.
   */
  arrival(awayMs: number): boolean {
    if (!this.#loaded || this.#closed || this.#suspended || !this.#connOpen || !Number.isFinite(awayMs) || awayMs < 0) return false;
    const now = this.#clock.now();
    const r = this.#routines.find((x) => x.enabled && x.trigger.kind === 'chegada' && awayMs >= x.trigger.awayHours * 3_600_000 && intervalRunsToday(x.runs, now) < 1);
    if (!r) return false;
    this.#patch(r.id, { runs: bumpIntervalRuns(r.runs, now) });
    this.#fire(r.id, 'chegada');
    return true;
  }

  /** The control connection opened: the queued audit goes, the state is sent again, the start trigger may fire. */
  onDaemonConnected(): void {
    if (this.#closed) return;
    this.#connOpen = true;
    void this.#audit.flush();
    this.resend();
    this.#maybeStart();
    // a daily routine that came due while closed (still within its tolerance) fires now, not at the next tick
    if (this.#loaded) this.#runDailyCheck();
  }

  /**
   * The control connection closed (Bridge onControlClosed): the daily check holds — nothing is stamped or dispatched
   * while closed, and a routine still within its tolerance fires once the connection opens again (spec §6).
   */
  onDaemonDisconnected(): void {
    this.#connOpen = false;
  }

  /** The voice emitted its state (VoiceService.onStateEmitted): the start trigger may fire. */
  onVoiceEmitted(): void {
    if (this.#closed) return;
    this.#voiceSeen = true;
    this.#maybeStart();
  }

  /** The renderer reloaded: repeat the state. */
  resend(): void {
    this.#lastEmitted = '';
    this.#emit();
  }

  /**
   * Plan 3S-1: a restore is about to replace routines.json. The daily tick stops, no trigger fires and nothing is saved
   * until reload; a save already queued lands first (it must never write over the restored file).
   */
  async suspend(): Promise<void> {
    if (this.#closed) return;
    this.#suspended = true;
    this.#tick?.();
    this.#tick = undefined;
    await this.#store.idle();
  }

  /**
   * Plan 3S-1: routines.json was replaced by a restore (or the original is back after a failed one). Read it again
   * (never seeding the samples: a backup without the file means no routines), sync claps3, emit, tick again.
   */
  async reload(): Promise<void> {
    if (this.#closed) return;
    const { routines } = await this.#store.load();
    if (this.#closed) return;
    this.#routines = routines;
    this.#loaded = true;
    this.#suspended = false;
    this.#syncClaps3();
    this.#lastEmitted = '';
    this.#emit();
    if (this.#tick === undefined) this.#scheduleTick();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#tick?.();
    this.#tick = undefined;
    this.#runner.close();
  }

  // ---- internals ----

  #set(input: RoutineInput): void {
    const existing = this.#routines.find((r) => r.id === input.id);
    // an interval routine whose trigger changed starts its clock again (nextRunAt is dropped); the day's run count is kept
    const sameInterval = existing?.trigger.kind === 'intervalo' && input.trigger.kind === 'intervalo' && existing.trigger.minutes === input.trigger.minutes;
    const next: Routine = {
      ...input,
      ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
      ...(sameInterval && existing?.nextRunAt !== undefined ? { nextRunAt: existing.nextRunAt } : {}),
      ...(existing?.runs !== undefined ? { runs: existing.runs } : {}),
    };
    const list = existing ? this.#routines.map((r) => (r.id === input.id ? next : r)) : [...this.#routines, next];
    // only what this save introduces: a file written before a rule got stricter keeps working (the saved one goes last, so it is the one flagged)
    const others = this.#routines.filter((r) => r.id !== input.id);
    const bad = (r: Routine[]) => routineProblems(r).filter((p) => p.id === input.id || p.id === undefined);
    const before = new Set(existing ? bad([...others, existing]).map((p) => p.code) : []);
    const problems = bad([...others, next]).filter((p) => !before.has(p.code));
    if (problems.length > 0 || list.length > ROUTINES_MAX) {
      // codes only (never the name or the phrase); the renderer validated the same list and shows its own label
      this.#o.log('routines: set refused', { problems: problems.map((p) => p.code).slice(0, 8) });
      return;
    }
    this.#routines = list;
    void this.#save();
    this.#syncClaps3();
    this.#emit();
  }

  #delete(id: string): void {
    if (!this.#routines.some((r) => r.id === id)) return;
    this.#routines = this.#routines.filter((r) => r.id !== id);
    void this.#save();
    this.#syncClaps3();
    this.#emit();
  }

  /** One dispatch: lastRunAt stamped (its save queued) first, then the routine queued. Only `manual` runs a disabled routine. */
  #fire(id: string, trigger: RoutineTriggerSource): void {
    const r = this.#routines.find((x) => x.id === id);
    if (this.#suspended || !r || (trigger !== 'manual' && !r.enabled)) return;
    const stamped: Routine = { ...r, lastRunAt: this.#clock.now() };
    this.#routines = this.#routines.map((x) => (x.id === id ? stamped : x));
    void this.#save();
    this.#runner.enqueue(stamped, trigger);
    this.#emit();
  }

  #maybeStart(): void {
    if (this.#startFired || !this.#loaded || !this.#connOpen || !this.#voiceSeen || this.#closed) return;
    this.#startFired = true;
    const r = this.#routines.find((x) => x.enabled && x.trigger.kind === 'start');
    if (r) this.#fire(r.id, 'start');
  }

  #scheduleTick(): void {
    if (this.#closed || this.#suspended) return;
    this.#tick = this.#clock.setTimeout(() => {
      this.#tick = undefined;
      this.#runDailyCheck();
      this.#scheduleTick();
    }, ROUTINE_DAILY_CHECK_MS);
  }

  #runDailyCheck(): void {
    try {
      this.#checkDaily();
      this.#checkInterval();
    } catch (e) {
      this.#o.log('routines: daily check failed', { error: errText(e) });
    }
  }

  #checkDaily(): void {
    // closed: its actions could not reach the daemon; not stamped, so the next tick after the reconnect decides
    if (!this.#connOpen) return;
    const now = this.#clock.now();
    for (const r of this.#routines) {
      if (!r.enabled || r.trigger.kind !== 'daily') continue;
      if (nextDailyRun(r.trigger, now, r.lastRunAt) === undefined) continue;
      this.#fire(r.id, 'daily');
    }
  }

  /**
   * Lote G: the interval routines. Due = never ran or its time came; it runs ONCE and the next run is now + N minutes (a sleep of hours
   * is not caught up). At most ROUTINE_INTERVAL_DAILY_CAP runs a local day per routine (counted in routines.json, so a restart keeps it).
   * Held while the connection is closed, like the daily check.
   */
  #checkInterval(): void {
    if (!this.#connOpen) return;
    const now = this.#clock.now();
    for (const r of [...this.#routines]) {
      if (!r.enabled || r.trigger.kind !== 'intervalo') continue;
      const { due, next } = nextIntervalRun(r.trigger.minutes, now, r.nextRunAt);
      if (!due) {
        if (next !== r.nextRunAt) this.#patch(r.id, { nextRunAt: next });
        continue;
      }
      if (intervalRunsToday(r.runs, now) >= ROUTINE_INTERVAL_DAILY_CAP) {
        this.#o.log('routines: interval routine hit its daily cap', { cap: ROUTINE_INTERVAL_DAILY_CAP });
        this.#patch(r.id, { nextRunAt: next });
        continue;
      }
      this.#patch(r.id, { nextRunAt: next, runs: bumpIntervalRuns(r.runs, now) });
      this.#fire(r.id, 'intervalo');
    }
  }

  /** Main's own bookkeeping fields of one routine (saved; #fire saves too, so a fire right after only saves once more). */
  #patch(id: string, patch: Partial<Pick<Routine, 'nextRunAt' | 'runs'>>): void {
    this.#routines = this.#routines.map((x) => (x.id === id ? { ...x, ...patch } : x));
    void this.#save();
  }

  #syncClaps3(): void {
    const on = this.#routines.some((r) => r.enabled && r.trigger.kind === 'claps3');
    if (this.#claps3 === on) return;
    this.#claps3 = on;
    try {
      this.#o.voice.setClaps3(on);
    } catch (e) {
      this.#o.log('routines: setClaps3 failed', { error: errText(e) });
    }
  }

  async #save(): Promise<void> {
    try {
      await this.#store.save(this.#routines);
    } catch (e) {
      this.#o.log('routines: save failed', { error: errText(e) });
    }
  }

  #emit(): void {
    if (!this.#loaded || this.#closed) return;
    const state = this.state;
    const key = JSON.stringify(state);
    if (key === this.#lastEmitted) return;
    // remembered only once delivered: a dropped state (no window yet, validation) is sent again next time
    if (this.#o.bridge.send({ type: 'routines_state', state })) this.#lastEmitted = key;
  }
}
