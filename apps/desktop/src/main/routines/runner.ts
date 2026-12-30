import {
  ROUTINE_PRESET_LABEL,
  type AutonomyLevel,
  type AutonomyState,
  type Project,
  ROUTINE_BUDGET_MS,
  ROUTINE_SAID_MAX,
  type Routine,
  type RoutineAction,
  type RoutineCode,
  type RoutineTriggerSource,
  type SessionInfo,
  type SessionSpec,
  type Task,
  type VoiceEventDetail,
  autonomyRank,
} from '@jarbas/protocol';
import { type Clock, isConfirmLike, normalizeForSpeech, safeCut } from '@jarbas/voice';
import type { Log } from '../layout-store';
import { composeBriefing, composeRecap, greeting } from './briefing';
import type { NewsLines } from './news';

type ActionOf<K extends RoutineAction['kind']> = Extract<RoutineAction, { kind: K }>;

/** Modo Jarvis: what a routine does outside the daemon (music, browser, headlines). Each honours `signal` ("Parar", the budget, the app closing). */
export interface RoutineWorld {
  /** Plays the track and resolves once it was paused; false: it could not play (no Spotify, not Windows). Aborted: pauses at once. */
  playMusic(a: ActionOf<'music'>, signal: AbortSignal): Promise<boolean>;
  /** Opens one https site in the default browser. */
  openSite(url: string): Promise<void>;
  news(a: ActionOf<'news'>, signal: AbortSignal): Promise<NewsLines>;
  /** What to call the user ('' when never told). */
  userName(): Promise<string>;
}

/** The daemon calls a routine may make (main's own control client, through the Bridge). Nothing else exists. */
export interface RoutineBridge {
  /** brain_say {origin:'routine'}: never spoken-silent and never a confirmation (a confirmo/recuso text: confirm_refused). */
  sayRoutine(text: string): Promise<unknown>;
  listProjects(): Promise<readonly Project[]>;
  listTasks(): Promise<readonly Task[]>;
  listBrainRequests(): Promise<readonly unknown[]>;
  listSessions(): Promise<readonly SessionInfo[]>;
  getAutonomy(): Promise<AutonomyState>;
  /** The global default only; the runner calls it only to LOWER (checked against getAutonomy right before). */
  setAutonomy(level: AutonomyLevel): Promise<void>;
  spawnSession(spec: SessionSpec): Promise<unknown>;
  newConversation(): Promise<void>;
  /**
   * Front 4: runs an installed skill in a registered project (the daemon validates both, builds the prompt and opens the session; it does
   * not wait for the skill). A skill the daemon does not have or cannot run now rejects with a SkillRoutineError.
   */
  runSkill(q: { name: string; projectRoot: string; args?: string | undefined }): Promise<unknown>;
}

/** The daemon refused a `run_skill`: the routine stops with this code (skill_unknown | skill_unavailable; monitor_busy, another monitor session is running, becomes skipped_busy). */
export class SkillRoutineError extends Error {
  constructor(readonly code: 'skill_unknown' | 'skill_unavailable' | 'monitor_busy') {
    super(code);
  }
}

/** The voice as a routine uses it (VoiceService: speakRoutine normalizes and strips the reserved lead-in). */
export interface RoutineVoice {
  /** On, the window open, Piper and the voice present: a line can be spoken. */
  isAvailable(): boolean;
  /** False: nothing was queued (the routine stops with speak_failed). */
  speak(text: string): boolean;
  setEnabled(on: boolean): Promise<void>;
  setMuted(on: boolean): Promise<void>;
}

export interface RoutineRunnerOptions {
  bridge: RoutineBridge;
  voice: RoutineVoice;
  world: RoutineWorld;
  /** `focus_task` to the renderer (MainToRenderer focus_task); false when the channel refused it. */
  focusTask(taskId: number): boolean;
  clock: Clock;
  /** One strict `routine` detail per routine (codes and counts only). */
  audit(detail: VoiceEventDetail['routine']): void;
  /** The routine now running (its id) or none: the island's "rotina: ‹nome›". */
  onRunning(id: string | undefined): void;
  /** The lines the run has composed so far (also with the voice off: the screen shows them). Empty when a run starts. */
  onSaid?(text: string): void;
  log: Log;
  /** Tests: the total budget (default ROUTINE_BUDGET_MS). */
  budgetMs?: number;
  /** Tests: the platform for the project root rule (default process.platform). */
  platform?: NodeJS.Platform;
}

export type RoutineOutcome = { ok: true; code?: RoutineCode } | { ok: false; failedAt: number; code: RoutineCode };

/** A fatal action outcome: the routine stops with this code. */
class RoutineFailure extends Error {
  constructor(readonly code: RoutineCode) {
    super(code);
  }
}

/**
 * One run's abort state. Set when the budget fires or the runner closes: `Promise.race` only stops the WAIT, so every
 * effectful call of an action checks it first (a slow getAutonomy never leads to a late setAutonomy, a slow listing
 * never to a late spawn or a briefing spoken in the middle of the next routine).
 */
interface RunCtx {
  aborted: boolean;
  /** Aborts the run now: cancels the budget timer and ends the wait with `code`. */
  stop(code: 'timeout' | 'stopped'): void;
  readonly signal: AbortSignal;
  /** The `greet` action ran: a later briefing does not greet again. */
  greeted: boolean;
  said: string;
  /** The headlines, asked for when the run starts (the music hides the wait), by action index. */
  readonly news: Map<RoutineAction, Promise<NewsLines>>;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const TITLE_MAX = 200;

/**
 * Runs routines one at a time (spec §1): a queue in arrival order; a routine already running or waiting is not queued
 * again (skipped_busy, audited); actions in order; the first fatal failure stops the routine (failedAt = its index);
 * one total budget of ROUTINE_BUDGET_MS per routine (timeout); notes (voice_off, briefing_partial) let it go on.
 * Pure of Electron: everything goes through the injected ports.
 */
export class RoutineRunner {
  readonly #o: RoutineRunnerOptions;
  readonly #queue: { routine: Routine; trigger: RoutineTriggerSource }[] = [];
  #current: string | undefined;
  #ctx: RunCtx | undefined;
  #draining = false;
  #closed = false;

  constructor(o: RoutineRunnerOptions) {
    this.#o = o;
  }

  get running(): string | undefined {
    return this.#current;
  }

  /** False when refused: closed, or the same routine is running or already queued (audited skipped_busy). */
  enqueue(routine: Routine, trigger: RoutineTriggerSource): boolean {
    if (this.#closed) return false;
    if (this.#current === routine.id || this.#queue.some((q) => q.routine.id === routine.id)) {
      this.#audit({ trigger, actions: routine.actions.length, ok: false, code: 'skipped_busy' });
      return false;
    }
    this.#queue.push({ routine, trigger });
    void this.#drain().catch((e: unknown) => this.#o.log('routines: drain failed', { error: errText(e) }));
    return true;
  }

  /** App closing: the queue is dropped; the routine in flight is aborted (its actions already sent stay sent). */
  close(): void {
    this.#closed = true;
    this.#queue.length = 0;
    this.#ctx?.stop('timeout');
  }

  /** "Parar": the routine in flight ends now (its music pauses) and the ones waiting are dropped. Actions already sent stay sent. */
  stop(): void {
    this.#queue.length = 0;
    this.#ctx?.stop('stopped');
  }

  async #drain(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (!this.#closed && this.#queue.length > 0) {
        const { routine, trigger } = this.#queue.shift()!;
        this.#current = routine.id;
        let out: RoutineOutcome;
        try {
          this.#running(routine.id);
          out = await this.#run(routine);
        } finally {
          this.#current = undefined;
          this.#ctx = undefined;
        }
        if (this.#closed) return;
        this.#running(undefined);
        this.#audit(
          out.ok
            ? { trigger, actions: routine.actions.length, ok: true, ...(out.code !== undefined ? { code: out.code } : {}) }
            : { trigger, actions: routine.actions.length, ok: false, failedAt: out.failedAt, code: out.code },
        );
      }
    } finally {
      this.#draining = false;
    }
  }

  async #run(r: Routine): Promise<RoutineOutcome> {
    let note: RoutineCode | undefined;
    let rejectTimeout!: (e: RoutineFailure) => void;
    const timeout = new Promise<never>((_, reject) => {
      rejectTimeout = reject;
    });
    timeout.catch(() => {});
    const ac = new AbortController();
    const ctx: RunCtx = { aborted: false, stop: () => {}, signal: ac.signal, greeted: false, said: '', news: new Map() };
    const abort = (code: 'timeout' | 'stopped' = 'timeout') => {
      if (ctx.aborted) return;
      ctx.aborted = true;
      rejectTimeout(new RoutineFailure(code));
      ac.abort();
    };
    // one budget for the whole routine, on the injected clock
    const cancel = this.#o.clock.setTimeout(() => abort(), this.#o.budgetMs ?? ROUTINE_BUDGET_MS);
    ctx.stop = (code) => {
      cancel();
      abort(code);
    };
    this.#ctx = ctx;
    this.#note(ctx);
    for (const a of r.actions) {
      if (a.kind !== 'news') continue;
      const p = this.#o.world.news(a, ac.signal);
      p.catch(() => {});
      ctx.news.set(a, p);
    }
    try {
      for (let i = 0; i < r.actions.length; i++) {
        try {
          if (ctx.aborted) throw new RoutineFailure('timeout');
          const n = await Promise.race([this.#action(r.actions[i]!, ctx), timeout]);
          if (n !== undefined && note === undefined) note = n;
        } catch (e) {
          return { ok: false, failedAt: i, code: e instanceof RoutineFailure ? e.code : 'send_failed' };
        }
      }
      return note !== undefined ? { ok: true, code: note } : { ok: true };
    } finally {
      cancel();
    }
  }

  /** One action: a note (voice_off, briefing_partial) or nothing; a RoutineFailure stops the routine. */
  async #action(a: RoutineAction, ctx: RunCtx): Promise<RoutineCode | undefined> {
    switch (a.kind) {
      case 'speak':
        return this.#speak(a.text, ctx);
      case 'briefing': {
        const b = await composeBriefing(this.#o.bridge, this.#o.clock.now(), ctx.greeted);
        return this.#speak(b.text, ctx) ?? (b.partial ? 'briefing_partial' : undefined);
      }
      case 'recap': {
        const r = await composeRecap(this.#o.bridge, a.since, this.#o.clock.now());
        let note: RoutineCode | undefined;
        for (const line of r.lines) note = this.#speak(line, ctx) ?? note;
        return note ?? (r.partial ? 'briefing_partial' : undefined);
      }
      case 'greet': {
        const name = await this.#o.world.userName().catch(() => '');
        const hello = greeting(this.#o.clock.now());
        const out = this.#speak(name === '' ? `${hello}.` : `${hello}, ${name}.`, ctx);
        ctx.greeted = true;
        return out;
      }
      case 'music':
        return (await this.#o.world.playMusic(a, ctx.signal).catch(() => false)) ? undefined : 'music_unavailable';
      case 'open_sites': {
        let failed = false;
        for (const url of a.urls) {
          this.#live(ctx);
          await this.#o.world.openSite(url).catch(() => {
            failed = true;
          });
        }
        return failed ? 'sites_failed' : undefined;
      }
      case 'news': {
        const n = await ctx.news.get(a)!.catch((): NewsLines => ({ lines: [], partial: true }));
        // one line per headline: each is spoken on its own, so none is cut by the limit of a single speech
        let note: RoutineCode | undefined;
        for (const line of n.lines) note = this.#speak(line, ctx) ?? note;
        return note ?? (n.partial ? 'news_partial' : undefined);
      }
      case 'open_project': {
        const projects = await this.#call(ctx, () => this.#o.bridge.listProjects());
        const p = projects.find((x) => x.root === a.projectId);
        if (!p) throw new RoutineFailure('project_unknown');
        const preset = a.preset ?? 'claude';
        await this.#call(ctx, () => this.#o.bridge.spawnSession({ kind: 'pty', preset, projectRoot: this.#spawnRoot(p), title: safeCut(`${ROUTINE_PRESET_LABEL[preset]} · ${p.name}`, TITLE_MAX) }));
        return undefined;
      }
      case 'focus_task': {
        const tasks = await this.#call(ctx, () => this.#o.bridge.listTasks());
        if (!tasks.some((t) => t.id === a.taskId && t.archivedAt === null)) throw new RoutineFailure('task_unknown');
        this.#live(ctx);
        if (!this.#o.focusTask(a.taskId)) throw new RoutineFailure('send_failed');
        return undefined;
      }
      case 'lower_autonomy': {
        // read right now; never raise: a higher level is refused before anything is sent
        const state = await this.#call(ctx, () => this.#o.bridge.getAutonomy());
        const current = autonomyRank(state.global);
        const wanted = autonomyRank(a.level);
        if (wanted > current) throw new RoutineFailure('autonomy_raise');
        if (wanted === current) return undefined;
        await this.#call(ctx, () => this.#o.bridge.setAutonomy(a.level));
        return undefined;
      }
      case 'voice':
        if (a.enabled !== undefined) await this.#call(ctx, () => this.#o.voice.setEnabled(a.enabled!));
        if (a.muted !== undefined) await this.#call(ctx, () => this.#o.voice.setMuted(a.muted!));
        return undefined;
      case 'new_conversation':
        await this.#call(ctx, () => this.#o.bridge.newConversation());
        return undefined;
      case 'brain_say':
        // the daemon answers `confirmo|recuso N` before the brain (origin routine: never applied either);
        // a routine never confirms nor refuses anything — refused before anything is sent (the editor refuses it too)
        if (isConfirmLike(a.text)) throw new RoutineFailure('confirm_refused');
        await this.#call(ctx, () => this.#o.bridge.sayRoutine(a.text));
        return undefined;
      case 'run_skill': {
        // like open_project: the project must be a registered one; the daemon checks the skill and builds the prompt (the routine never writes the slash)
        const projects = await this.#call(ctx, () => this.#o.bridge.listProjects());
        const p = projects.find((x) => x.root === a.projectId);
        if (!p) throw new RoutineFailure('project_unknown');
        this.#live(ctx);
        try {
          await this.#o.bridge.runSkill({ name: a.skill, projectRoot: this.#spawnRoot(p), ...(a.args !== undefined ? { args: a.args } : {}) });
        } catch (e) {
          if (e instanceof SkillRoutineError) throw new RoutineFailure(e.code === 'monitor_busy' ? 'skipped_busy' : e.code);
          this.#o.log('routines: action call failed', { error: errText(e) });
          throw new RoutineFailure('send_failed');
        }
        return undefined;
      }
      default: {
        // a kind outside the closed list never counts as done
        const _never: never = a;
        void _never;
        throw new RoutineFailure('send_failed');
      }
    }
  }

  #speak(text: string, ctx: RunCtx): RoutineCode | undefined {
    this.#live(ctx);
    ctx.said = safeCut(ctx.said === '' ? normalizeForSpeech(text).speak : `${ctx.said}\n${normalizeForSpeech(text).speak}`, ROUTINE_SAID_MAX);
    this.#note(ctx);
    if (!this.#o.voice.isAvailable()) return 'voice_off';
    if (!this.#o.voice.speak(text)) throw new RoutineFailure('speak_failed');
    return undefined;
  }

  /** The run was aborted (budget or close): nothing more is sent. */
  #live(ctx: RunCtx): void {
    if (ctx.aborted) throw new RoutineFailure('timeout');
  }

  /** The same rule as the "Nova sessão" dialog (spawnRoot): the real root when it is the canonical one without case. */
  #spawnRoot(p: Project): string {
    const windows = (this.#o.platform ?? process.platform) === 'win32';
    if (!p.realRoot) return p.root;
    const same = windows ? p.realRoot.toLowerCase() === p.root.toLowerCase() : p.realRoot === p.root;
    return same ? p.realRoot : p.root;
  }

  /** A daemon (or voice setting) call, never made once the run is aborted: a rejection is send_failed, logged without the text. */
  async #call<T>(ctx: RunCtx, fn: () => Promise<T>): Promise<T> {
    this.#live(ctx);
    try {
      return await fn();
    } catch (e) {
      this.#o.log('routines: action call failed', { error: errText(e) });
      throw new RoutineFailure('send_failed');
    }
  }

  /** The injected callbacks never break the runner: a throw is logged and swallowed. */
  #running(id: string | undefined): void {
    try {
      this.#o.onRunning(id);
    } catch (e) {
      this.#o.log('routines: onRunning failed', { error: errText(e) });
    }
  }

  #note(ctx: RunCtx): void {
    try {
      this.#o.onSaid?.(ctx.said);
    } catch (e) {
      this.#o.log('routines: onSaid failed', { error: errText(e) });
    }
  }

  #audit(detail: VoiceEventDetail['routine']): void {
    try {
      this.#o.audit(detail);
    } catch (e) {
      this.#o.log('routines: audit failed', { error: errText(e) });
    }
  }
}
