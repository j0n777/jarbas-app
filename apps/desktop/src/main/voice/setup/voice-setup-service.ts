import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SETUP_CLIP_MAX,
  SETUP_CLIP_MIN,
  SETUP_CLIP_TARGET,
  SETUP_COUNTDOWN,
  SETUP_RECORD_MS,
  type SetupAuditAction,
  type SetupErrorCode,
  type SetupPhase,
  type SetupResult,
  type SetupStep,
  type SetupTrainStep,
  type VoiceEventDetail,
  type VoiceSetupRequest,
  type VoiceSetupState,
  setupPrompt,
} from '@jarbas/protocol';
import { type Clock, SAMPLE_RATE } from '@jarbas/voice';
import { RECORD_ID_MAX, type MainToAudio, type RecordFailReason } from '../../../shared/audio-ipc';
import type { Log } from '../../layout-store';
import { sha256File } from '../engines';
import { userWakeFile, wakeDirOf } from '../models';
import type { SpawnFn } from '../runner';
import type { VoicePrefs, WakeModelPin } from '../settings';
import { RecordingStore, recordingsRoot, removeUserDerived, sessionName } from './recordings';
import type { TrainResult } from './train-protocol';
import { type TrainCommands, TrainRunner } from './train-runner';
import { SILENT_PEAK, clipPeak } from './wav';

/**
 * Waiting for `recorded` beyond the clip's own length. Longer than the window's own deadline (ms + 2 s,
 * RECORD_DEADLINE_SLACK_MS), so the window's `record_failed {interrupted}` normally arrives first; a window that never
 * answers fails the clip here.
 */
export const RECORD_GRACE_MS = 3000;
/** `<dataDir>/voice/wake/tmp-<12 hex>/`: run_pipeline.py's --out, one per run; never where a model is used from. */
export const TRAIN_OUT_PREFIX = 'tmp-';
const TRAIN_OUT = /^tmp-[0-9a-f]{12}$/;
/** The window answers with exactly this many samples (2 s of 16 kHz). */
export const CLIP_SAMPLES = (SETUP_RECORD_MS * SAMPLE_RATE) / 1000;
/** The clip file numbers of one session (RecordingStore: 01..99, never reused). */
const SESSION_NUMBERS = 99;
/** Errors of step ③ that a navigation clears (a training error stays until the next training). */
const RECORD_ERRORS: ReadonlySet<SetupErrorCode> = new Set(['record_unavailable', 'record_failed', 'record_silent', 'disk_failed']);

/** Keys with `undefined` are removed from voice-settings.json. */
export type PrefsPatch = { setupDone?: true; wakeModel?: WakeModelPin | undefined; savedUserModel?: WakeModelPin | undefined };

/** What the assistant needs from the VoiceService (the owner of the window, the preferences and the audit). */
export interface SetupHost {
  prefs(): VoicePrefs;
  savePrefs(patch: PrefsPatch): Promise<void>;
  /** A clip can be captured now: voice on, not muted, the hidden window open, no turn, no audio/mic/device problem. */
  canRecord(): boolean;
  /** false when there is no window to send to. */
  toAudio(msg: Extract<MainToAudio, { type: 'record' | 'meter' | 'play' }>): boolean;
  /** The island's mic reads "gravando" while a clip is captured. */
  setRecording(on: boolean): void;
  /** "Ouvir": speaks the fixed sentence in the current response voice; false when it cannot be spoken now. */
  previewVoice(): boolean;
  /** The active wake model changed: the window gets the models again (the VoiceService checks the stored pin). */
  reloadModels(): void;
  /** The pinned user model failed verification at the last load (the repository's model is loaded instead). */
  userModelInvalid(): boolean;
  audit(detail: VoiceEventDetail['setup']): void;
  emit(): void;
  log: Log;
}

export interface VoiceSetupOptions {
  host: SetupHost;
  dataDir: string;
  /** The user's home: clips go to `<home>/jarbas-wakeword-recordings/`. undefined (a fake run without a test home): recording unavailable. */
  homeDir: string | undefined;
  /** The recordings folder may never be inside these (the repository, the data dir, the profile). */
  forbidden: readonly string[];
  commands: TrainCommands;
  clock?: Clock;
  /** One step of the 3-2-1 countdown (default 1 s). */
  countdownTickMs?: number;
  spawnFn?: SpawnFn;
  trainTimeoutMs?: number;
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const resultOf = (r: TrainResult, verified: boolean, clips: number, trainedAt: number): SetupResult => ({
  detection: r.detection,
  falsePerHour: r.false_per_hour,
  verified,
  trainedAt,
  clips,
});
/** A clip worth keeping: exactly the length asked for, and not silence (record.py's 1 % peak rule). */
const goodClip = (pcm: Int16Array) => pcm.length === CLIP_SAMPLES && clipPeak(pcm) >= SILENT_PEAK;

/**
 * The voice assistant (spec 3B.1): idle → recording → training → verifying → done | error. Every action comes from a
 * click (`voice_setup`) and needs the assistant open (`open {step}`) on the step it belongs to — anything else is
 * ignored and counted. Exceptions: `close` and `meter {on:false}` only stop things; `finish` ("Concluir" / "Pular") only
 * saves setupDone; `use_default_model`/`use_user_model` are the "Voz" dialog's buttons. Every folder, file and argv is
 * main's. Audio reaches the disk only through RecordingStore, only after "Gravar" and "Manter" in step ③. A model is
 * activated only after verify.py passed, its bytes are the ones reported, and its SHA-256 is pinned.
 */
export class VoiceSetupService {
  readonly #o: VoiceSetupOptions;
  readonly #host: SetupHost;
  readonly #clock: Clock;
  #store: RecordingStore | undefined;
  /** Clips kept into the current store since it started a session (its numbers run out at 99). */
  #keptInSession = 0;
  readonly #runner: TrainRunner;
  /** The assistant is open (a navigation click said so) — only then can it record, meter, train, or take wakes. */
  #active = false;
  #step: SetupStep = 'engines';
  #phase: SetupPhase = 'idle';
  #countdown: number | undefined;
  /** The id of the `record` sent to the window whose answer has not come back (ids strictly increase). */
  #awaitId: number | undefined;
  #lastId = 0;
  #timer: (() => void) | undefined;
  /** The last clip, in memory until "Manter" (never on disk before). */
  #pending: Int16Array | undefined;
  #progress: { step: SetupTrainStep; pct: number } | undefined;
  #lastError: SetupErrorCode | undefined;
  #failedStep: SetupTrainStep | undefined;
  #result: SetupResult | undefined;
  #meterOn = false;
  #meterDb: number | undefined;
  #checks = { clap: false, word: false };
  #available = false;
  #envReady = false;
  #ignored = 0;
  #closed = false;
  /** The tail of the disk actions queue (#serial). */
  #disk: Promise<void> = Promise.resolve();
  /** "Cancelar" during a training whose start is still queued (the runner has no child yet). */
  #cancelRequested = false;

  constructor(o: VoiceSetupOptions) {
    this.#o = o;
    this.#host = o.host;
    this.#clock = o.clock ?? realClock;
    this.#store = this.#newStore();
    this.#runner = new TrainRunner({
      commands: o.commands,
      logFile: path.join(wakeDirOf(o.dataDir), 'train.log'),
      pathDeny: [o.dataDir],
      ...(o.spawnFn ? { spawnFn: o.spawnFn } : {}),
      ...(o.trainTimeoutMs !== undefined ? { timeoutMs: o.trainTimeoutMs } : {}),
    });
    this.#refreshEnv();
  }

  /**
   * Startup: the clips of the last recordings session are listed again (RecordingStore.resume: the most recent session
   * folder is resumed and new clips append to it; older sessions are not counted). A --out folder left behind means the
   * app was closed during a retrain (spec 3B.1 §5): "não concluído".
   */
  async start(): Promise<void> {
    this.#refreshEnv();
    await this.#resumeRecordings();
    await this.#recoverPrev();
    if ((await this.#leftovers()).length === 0) return;
    this.#phase = 'error';
    this.#lastError = 'train_interrupted';
    await this.#rmLeftovers();
    this.#host.emit();
  }

  /** Actions refused because the assistant was closed, on another step, or busy (diagnostics). */
  get ignored(): number {
    return this.#ignored;
  }

  get state(): VoiceSetupState {
    const p = this.#host.prefs();
    const invalid = p.wakeModel !== undefined && this.#host.userModelInvalid();
    const clips = this.#store?.clips ?? [];
    const s: VoiceSetupState = {
      setupDone: p.setupDone === true,
      step: this.#step,
      phase: this.#phase,
      clips: { count: clips.length, target: SETUP_CLIP_TARGET, min: SETUP_CLIP_MIN, items: clips.map((c) => ({ n: c.n, phrase: c.phrase })) },
      pending: this.#pending !== undefined,
      envReady: this.#envReady,
      retrainAvailable: this.#available && this.#store !== undefined,
      recordReady: this.#store !== undefined && this.#host.canRecord(),
      // the model actually loaded: a pinned user model that failed verification is not in use (the repo's is)
      modelKind: p.wakeModel && !invalid ? 'user' : 'repo',
      // a verified model that is not active and can be reactivated: put aside, or pinned but failing (retry)
      savedUserModel: p.savedUserModel !== undefined || invalid,
      meterOn: this.#meterOn,
      checks: { ...this.#checks },
    };
    if (this.#countdown !== undefined) s.countdown = this.#countdown;
    if (this.#progress) s.progress = { ...this.#progress };
    if (this.#lastError) s.lastError = this.#lastError;
    if (this.#failedStep) s.failedStep = this.#failedStep;
    if (this.#result) s.result = { ...this.#result };
    if (this.#meterOn && this.#meterDb !== undefined) s.meter = { db: this.#meterDb };
    return s;
  }

  async handle(msg: VoiceSetupRequest): Promise<void> {
    if (this.#closed) return;
    switch (msg.action) {
      case 'open':
        return this.#open(msg.step ?? 'engines');
      case 'close':
        // only an open assistant closes (no `close` audit for a stray close, nor after finish already left)
        return this.#active ? this.#leave('close') : undefined;
      case 'record':
        return this.#on('record') ? this.#record() : undefined;
      case 'keep':
        return this.#on('record') ? this.#keep() : undefined;
      case 'discard':
        return this.#on('record') ? this.#discard() : undefined;
      case 'play':
        return this.#on('record') ? this.#play(msg.clip) : undefined;
      case 'delete':
        return this.#on('record') && msg.clip !== undefined ? this.#delete(msg.clip) : undefined;
      case 'delete_all':
        return this.#on('record') ? this.#deleteAll() : undefined;
      case 'meter':
        // turning it off only stops something: always allowed
        if (msg.on !== true) return this.#meter(false);
        return this.#on('mic') ? this.#meter(true) : undefined;
      case 'train':
        return this.#on('train') ? this.#train() : undefined;
      case 'prepare_env':
        return this.#on('train') ? this.#prepare() : undefined;
      case 'cancel':
        return this.#cancel();
      case 'use_default_model':
        return this.#useDefault();
      case 'use_user_model':
        return this.#useUser();
      case 'finish':
        return this.#finish();
      case 'preview_voice':
        // the tutorial's voice step (opened on `mic`): a fixed sentence, nothing from the renderer
        if (this.#active && (this.#step === 'mic' || this.#step === 'test') && !this.#busy) {
          this.#host.previewVoice();
          return;
        }
        return this.#ignore();
    }
  }

  /** While the assistant is open no turn opens: a wake is the step's check (② claps, ⑤ word and claps). */
  takesWake(by: 'word' | 'clap'): boolean {
    if (!this.#active || this.#closed) return false;
    if ((this.#step === 'mic' || this.#step === 'test') && !this.#checks[by]) {
      this.#checks = { ...this.#checks, [by]: true };
      this.#host.emit();
    }
    return true;
  }

  /** The window's `recorded {id, pcm}`: only the answer to the `record` in flight is taken. */
  onRecorded(id: number, pcm: Int16Array): void {
    if (this.#closed || this.#awaitId === undefined || id !== this.#awaitId) {
      this.#host.log('voice setup: unsolicited recording dropped');
      return;
    }
    this.#endCapture();
    this.#phase = 'idle';
    if (pcm.length !== CLIP_SAMPLES) return this.#fail('record_failed');
    if (!goodClip(pcm)) return this.#fail('record_silent');
    this.#pending = pcm;
    this.#host.emit();
  }

  /** The window's `record_failed {id, reason}` (a turn, mute, a clip cut short, its deadline): the clip fails. */
  onRecordFailed(id: number, reason: RecordFailReason): void {
    if (this.#closed || this.#awaitId === undefined || id !== this.#awaitId) return;
    this.#host.log('voice setup: clip refused by the audio window', { reason });
    this.#fail('record_failed');
  }

  onLevel(db: number): void {
    if (!this.#meterOn || this.#closed) return;
    this.#meterDb = db;
    this.#host.emit();
  }

  /** The voice was turned off or the window died: a clip in progress is lost; the meter goes off. */
  onVoiceOff(): void {
    if (this.#closed) return;
    if (this.#phase === 'recording') this.#fail('record_unavailable');
    this.#meter(false);
  }

  /** The VoiceService found the pinned user model missing or tampered (it already fell back to the repo's). */
  onUserModelInvalid(): void {
    this.#audit('model_invalid');
  }

  /**
   * The renderer reloaded (did-finish-load): the dialog is gone without its unmount `close`, so the assistant closes
   * here (meter off, clip dropped, wakes open turns again). A training goes on.
   */
  rendererReset(): void {
    if (this.#closed || !this.#active) return;
    this.#leave('close');
  }

  close(): void {
    if (this.#closed) return;
    this.#stopRecording();
    this.#runner.cancel();
    this.#meter(false);
    this.#closed = true;
  }

  // ---- internals ----

  get #busy(): boolean {
    return this.#phase === 'recording' || this.#phase === 'training' || this.#phase === 'verifying';
  }

  /** The assistant is open on `step`: otherwise the action is ignored (and counted). */
  #on(step: SetupStep): boolean {
    if (this.#active && this.#step === step) return true;
    this.#ignore();
    return false;
  }

  #ignore(): void {
    this.#ignored++;
    this.#host.log('voice setup: action ignored', { ignored: this.#ignored });
  }

  #refreshEnv(): void {
    this.#available = this.#o.commands.available();
    this.#envReady = this.#available && this.#o.commands.envReady();
  }

  #newStore(): RecordingStore | undefined {
    const home = this.#o.homeDir;
    return home === undefined ? undefined : RecordingStore.create({ root: recordingsRoot(home), forbidden: this.#o.forbidden, now: () => this.#clock.now() });
  }

  #audit(action: SetupAuditAction): void {
    this.#host.audit({ step: this.#step, action, clips: this.#store?.clips.length ?? 0 });
  }

  #open(step: SetupStep): void {
    if (this.#phase === 'recording') this.#stopRecording();
    this.#pending = undefined;
    if (step !== 'mic') this.#meter(false);
    this.#active = true;
    this.#step = step;
    this.#checks = { clap: false, word: false };
    if (this.#phase === 'error' && this.#lastError !== undefined && RECORD_ERRORS.has(this.#lastError)) {
      this.#phase = 'idle';
      this.#lastError = undefined;
    }
    this.#refreshEnv();
    this.#audit('open');
    this.#host.emit();
  }

  /** The assistant closed (Fechar, Esc, Concluir, Pular, unmount): only stops things (a training goes on). */
  #leave(action: 'close' | 'finish'): void {
    this.#stopRecording();
    this.#pending = undefined;
    this.#meter(false);
    this.#active = false;
    this.#audit(action);
    this.#host.emit();
  }

  #fail(code: SetupErrorCode): void {
    this.#stopRecording();
    this.#lastError = code;
    if (this.#phase !== 'training' && this.#phase !== 'verifying') this.#phase = 'error';
    this.#host.emit();
  }

  /** The capture in flight is over (answered, failed or abandoned): its late answer is then unsolicited. */
  #endCapture(): void {
    this.#timer?.();
    this.#timer = undefined;
    if (this.#awaitId === undefined) return;
    this.#awaitId = undefined;
    this.#host.setRecording(false);
  }

  /** Ends a countdown or a capture in progress. */
  #stopRecording(): void {
    this.#endCapture();
    this.#countdown = undefined;
    if (this.#phase === 'recording') this.#phase = 'idle';
  }

  #record(): void {
    if (this.#busy) return this.#ignore();
    const store = this.#store;
    if (!store || !this.#host.canRecord()) return this.#fail('record_unavailable');
    if (store.clips.length >= SETUP_CLIP_MAX) return this.#ignore();
    this.#pending = undefined;
    this.#lastError = undefined;
    this.#phase = 'recording';
    this.#countdown = SETUP_COUNTDOWN;
    this.#audit('record');
    this.#host.emit();
    this.#tick();
  }

  #tick(): void {
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = undefined;
      if (this.#countdown === undefined) return;
      if (this.#countdown > 1) {
        this.#countdown--;
        this.#host.emit();
        this.#tick();
        return;
      }
      this.#countdown = undefined;
      // checked again: a turn, mute or the window closing during the countdown cancels the clip
      if (!this.#active || this.#step !== 'record' || !this.#host.canRecord()) return this.#fail('record_unavailable');
      const id = this.#lastId >= RECORD_ID_MAX ? 1 : this.#lastId + 1;
      if (!this.#host.toAudio({ type: 'record', id, ms: SETUP_RECORD_MS })) return this.#fail('record_unavailable');
      this.#lastId = id;
      this.#awaitId = id;
      this.#host.setRecording(true);
      this.#host.emit();
      this.#timer = this.#clock.setTimeout(() => {
        this.#timer = undefined;
        if (this.#awaitId === id) this.#fail('record_failed');
      }, SETUP_RECORD_MS + RECORD_GRACE_MS);
    }, this.#o.countdownTickMs ?? 1000);
  }

  async #keep(): Promise<void> {
    const pcm = this.#pending;
    if (!pcm || this.#busy) return this.#ignore();
    this.#pending = undefined;
    // checked again before anything touches the disk
    if (!goodClip(pcm)) return this.#fail(pcm.length === CLIP_SAMPLES ? 'record_silent' : 'record_failed');
    // the clip was taken above (synchronously); the write waits for the disk actions before it
    const saved = await this.#serial(async () => {
      if (this.#closed) return false;
      const store = this.#storeForKeep();
      if (!store) return false;
      try {
        await store.keep(pcm, setupPrompt(store.clips.length).phrase);
        this.#keptInSession++;
        return true;
      } catch (e) {
        this.#host.log('voice setup: clip not saved', { error: errText(e) });
        return false;
      }
    });
    if (this.#closed) return;
    if (!saved) return this.#fail('disk_failed');
    this.#lastError = undefined;
    if (this.#phase === 'error') this.#phase = 'idle';
    this.#audit('keep');
    this.#host.emit();
  }

  /**
   * The store a clip goes into: the session's numbers (01..99, never reused) ran out after many deletions → a new
   * session folder (the old one stays on disk until "apagar todos"). Undefined when the new folder would reuse the old
   * one's name (same second).
   */
  #storeForKeep(): RecordingStore | undefined {
    const store = this.#store;
    if (!store || this.#keptInSession < SESSION_NUMBERS) return store;
    const old = store.session;
    if (old !== undefined && path.basename(old) === sessionName(this.#clock.now())) return undefined;
    const next = this.#newStore();
    if (!next) return undefined;
    this.#store = next;
    this.#keptInSession = 0;
    this.#host.log('voice setup: clip numbers ran out; a new recordings session');
    return next;
  }

  /** The previous run's session becomes the store's again (queued with the other disk actions). */
  async #resumeRecordings(): Promise<void> {
    const resumed = await this.#serial(async () => {
      const store = this.#store;
      if (this.#closed || !store) return false;
      try {
        if (!(await store.resume())) return false;
      } catch (e) {
        this.#host.log('voice setup: recordings not resumed', { error: errText(e) });
        return false;
      }
      // the resumed folder's numbers already used count toward its 99
      this.#keptInSession = store.lastNumber;
      return true;
    });
    if (resumed && !this.#closed) this.#host.emit();
  }

  #discard(): void {
    if (!this.#pending) return this.#ignore();
    this.#pending = undefined;
    this.#audit('discard');
    this.#host.emit();
  }

  async #play(clip: number | undefined): Promise<void> {
    if (this.#busy) return this.#ignore();
    const pcm = clip === undefined ? this.#pending : await this.#store?.read(clip);
    if (pcm && !this.#closed) this.#host.toAudio({ type: 'play', pcm, sampleRate: SAMPLE_RATE });
  }

  async #delete(n: number): Promise<void> {
    if (this.#busy || !this.#store) return this.#ignore();
    // (busy was checked at the click; a training clicked later queues behind this)
    const removed = await this.#serial(async () => !this.#closed && this.#store !== undefined && (await this.#store.remove(n).catch(() => false)));
    if (!removed || this.#closed) return;
    this.#audit('delete');
    this.#host.emit();
  }

  async #deleteAll(): Promise<void> {
    if (this.#busy || !this.#store) return this.#ignore();
    this.#pending = undefined;
    const done = await this.#serial(async () => {
      const store = this.#store;
      if (this.#closed || !store) return false;
      try {
        await store.removeAll();
        // the session's numbers start again only when the store really reset
        this.#keptInSession = 0;
      } catch (e) {
        this.#host.log('voice setup: delete all failed', { error: errText(e) });
      }
      await removeUserDerived(path.join(this.#o.commands.cwd, 'data')).catch(() => false);
      return true;
    });
    if (!done || this.#closed) return;
    this.#audit('delete_all');
    this.#host.emit();
  }

  /** The disk actions (keep, delete, delete all, the training's start) run one after the other, in click order. */
  #serial<R>(fn: () => Promise<R>): Promise<R> {
    const run = this.#disk.then(fn);
    this.#disk = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** The level meter of step ② (Task 3: main turns it off on a step change, the voice off and the assistant closing). */
  #meter(on: boolean): void {
    if (on === this.#meterOn) return;
    if (on) {
      if (!this.#host.toAudio({ type: 'meter', on: true })) return;
    } else {
      this.#meterDb = undefined;
      this.#host.toAudio({ type: 'meter', on: false });
    }
    this.#meterOn = on;
    this.#host.emit();
  }

  async #train(): Promise<void> {
    if (this.#busy) return this.#ignore();
    // busy from here on (synchronously: a second click cannot start another run, nor a delete slip in)
    this.#phase = 'training';
    this.#cancelRequested = false;
    // the clips are counted after the keeps/deletes clicked before (they run first)
    const start = await this.#serial(async (): Promise<{ session: string; clips: number; out: string } | SetupErrorCode> => {
      if (!this.#available || !this.#store) return 'retrain_unavailable';
      this.#envReady = this.#o.commands.envReady();
      if (!this.#envReady) return 'env_missing';
      const session = this.#store.session;
      const clips = this.#store.clips.length;
      if (!session || clips < SETUP_CLIP_MIN) return 'too_few_clips';
      const out = path.join(wakeDirOf(this.#o.dataDir), `${TRAIN_OUT_PREFIX}${randomBytes(6).toString('hex')}`);
      try {
        await this.#rmLeftovers();
        await fs.promises.mkdir(wakeDirOf(this.#o.dataDir), { recursive: true });
        // a fresh folder of main's (mkdir fails when anything is already there)
        await fs.promises.mkdir(out);
      } catch (e) {
        this.#host.log('voice setup: training folder failed', { error: errText(e) });
        return 'train_failed';
      }
      return { session, clips, out };
    });
    if (this.#closed) return;
    if (typeof start === 'string') return this.#trainError(start);
    const { session, clips, out } = start;
    // "Cancelar" clicked while the start waited in the queue: nothing is spawned
    if (this.#cancelRequested) {
      await this.#rm(out);
      this.#progress = undefined;
      return this.#trainError('train_cancelled');
    }
    this.#progress = { step: 'fetch', pct: 0 };
    this.#lastError = undefined;
    this.#failedStep = undefined;
    this.#result = undefined;
    this.#audit('train');
    this.#host.emit();
    const r = await this.#runner.train(session, out, (step, pct) => {
      this.#progress = { step, pct };
      this.#host.emit();
    });
    // the app is closing: the child is dead; the folder left behind makes the next start say "não concluído"
    if (this.#closed) return;
    if (!r.ok) {
      await this.#rm(out);
      this.#progress = undefined;
      if (r.result) this.#result = resultOf(r.result, false, clips, this.#clock.now());
      this.#audit('train_failed');
      return this.#trainError(r.code === 'protocol' ? 'train_protocol' : r.code, r.step);
    }
    this.#phase = 'verifying';
    this.#host.emit();
    await this.#accept(out, r.result, clips);
  }

  /**
   * Only a model verify.py passed AND whose bytes are the ones it reported (spec 3B.1 §3) is moved (one rename) to
   * jarbas-user.onnx, then pinned, then loaded. Anything else leaves the previous file and pin as they were.
   */
  async #accept(out: string, result: TrainResult, clips: number): Promise<void> {
    const staged = path.join(out, 'jarbas-user.onnx');
    const st = await fs.promises.lstat(staged).catch(() => undefined);
    const sha = st?.isFile() ? await sha256File(staged).catch(() => undefined) : undefined;
    if (!result.verify_ok || sha === undefined || sha !== result.sha256) return this.#rejectModel(out);
    const wakeDir = wakeDirOf(this.#o.dataDir);
    const target = userWakeFile(this.#o.dataDir);
    const prev = this.#prevFile;
    const trainedAt = this.#clock.now();
    // the previous model is set aside first (one rename): any failure below puts it back, with its pin untouched
    let hadPrev: boolean;
    try {
      await fs.promises.rm(prev, { force: true });
      hadPrev = (await fs.promises.lstat(target).catch(() => undefined)) !== undefined;
      if (hadPrev) await fs.promises.rename(target, prev);
    } catch (e) {
      this.#host.log('voice setup: previous model not set aside', { error: errText(e) });
      return this.#rejectModel(out);
    }
    try {
      await fs.promises.rename(staged, target);
      await this.#host.savePrefs({ wakeModel: { kind: 'user', sha256: sha, trainedAt, clips }, savedUserModel: undefined });
    } catch (e) {
      this.#host.log('voice setup: model not activated', { error: errText(e) });
      try {
        if (hadPrev) await fs.promises.rename(prev, target);
        else await fs.promises.rm(target, { force: true });
      } catch (e2) {
        this.#host.log('voice setup: previous model not restored', { error: errText(e2) });
      }
      // nothing changed for the window: no reload
      return this.#rejectModel(out);
    }
    // pinned: the previous file goes, then the results (only for a model that is in use)
    await fs.promises.rm(prev, { force: true }).catch(() => {});
    await fs.promises.copyFile(path.join(out, 'RESULTS.md'), path.join(wakeDir, 'jarbas-user.results.md')).catch(() => {});
    await this.#rm(out);
    this.#progress = undefined;
    this.#phase = 'done';
    this.#result = resultOf(result, true, clips, trainedAt);
    this.#audit('trained');
    this.#host.reloadModels();
    this.#host.emit();
  }

  /** The trained model is not used: its folder goes; the previous model and pin are as they were. */
  async #rejectModel(out: string): Promise<void> {
    await this.#rm(out);
    this.#progress = undefined;
    this.#audit('model_invalid');
    this.#trainError('model_invalid');
  }

  /** `<dataDir>/voice/wake/jarbas-user.prev.onnx`: the previous model while a new one is being activated. */
  get #prevFile(): string {
    return path.join(wakeDirOf(this.#o.dataDir), 'jarbas-user.prev.onnx');
  }

  /**
   * An activation cut short (the app closed): the set-aside model comes back when it is the pinned one (the pin was not
   * saved yet); otherwise (the new pin was saved) it is just removed.
   */
  async #recoverPrev(): Promise<void> {
    const prev = this.#prevFile;
    const st = await fs.promises.lstat(prev).catch(() => undefined);
    if (!st) return;
    // either stored pin: the active one, or the one "Voltar ao modelo padrão" put aside (still reactivable)
    const p = this.#host.prefs();
    const pinned = p.wakeModel?.sha256 ?? p.savedUserModel?.sha256;
    const sha = st.isFile() ? await sha256File(prev).catch(() => undefined) : undefined;
    try {
      if (pinned !== undefined && sha === pinned) await fs.promises.rename(prev, userWakeFile(this.#o.dataDir));
      else await fs.promises.rm(prev, { recursive: true, force: true });
    } catch (e) {
      this.#host.log('voice setup: previous model not recovered', { error: errText(e) });
    }
  }

  #trainError(code: SetupErrorCode, step?: SetupTrainStep): void {
    this.#phase = 'error';
    this.#lastError = code;
    this.#failedStep = step;
    this.#host.emit();
  }

  async #rm(dir: string): Promise<void> {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }

  /** The trainer's --out folders in `<dataDir>/voice/wake/` (only main's own names). */
  async #leftovers(): Promise<string[]> {
    const dir = wakeDirOf(this.#o.dataDir);
    const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
    return names.filter((n) => TRAIN_OUT.test(n)).map((n) => path.join(dir, n));
  }

  async #rmLeftovers(): Promise<void> {
    for (const d of await this.#leftovers()) await this.#rm(d);
  }

  #cancel(): void {
    if (!this.#active) return this.#ignore();
    if (this.#phase === 'training' && this.#step === 'train') {
      this.#cancelRequested = true;
      this.#audit('cancel');
      this.#runner.cancel();
      return;
    }
    if (this.#phase === 'recording' && this.#step === 'record') {
      this.#stopRecording();
      this.#audit('cancel');
      this.#host.emit();
      return;
    }
    this.#ignore();
  }

  async #prepare(): Promise<void> {
    if (this.#busy) return this.#ignore();
    if (!this.#available || !this.#o.commands.prepare) return this.#trainError('retrain_unavailable');
    this.#phase = 'training';
    this.#progress = { step: 'prepare', pct: 0 };
    this.#lastError = undefined;
    this.#failedStep = undefined;
    this.#audit('prepare_env');
    this.#host.emit();
    const r = await this.#runner.prepareEnv();
    if (this.#closed) return;
    this.#progress = undefined;
    this.#envReady = this.#o.commands.envReady();
    if (r === 'ok' && this.#envReady) {
      this.#phase = 'idle';
      this.#audit('env_ready');
      this.#host.emit();
      return;
    }
    this.#audit('env_failed');
    this.#trainError(r === 'cancelled' ? 'train_cancelled' : r === 'timeout' ? 'train_timeout' : 'env_failed', 'prepare');
  }

  async #useDefault(): Promise<void> {
    const pin = this.#host.prefs().wakeModel;
    if (!pin || this.#busy) return this.#ignore();
    await this.#host.savePrefs({ wakeModel: undefined, savedUserModel: pin });
    this.#audit('use_default_model');
    this.#host.reloadModels();
    this.#host.emit();
  }

  async #useUser(): Promise<void> {
    const p = this.#host.prefs();
    const pin = p.savedUserModel;
    if (this.#busy) return this.#ignore();
    if (!pin) {
      // the pinned model failed verification: "Usar o modelo da minha voz" checks it again (the pin stays)
      if (p.wakeModel === undefined || !this.#host.userModelInvalid()) return this.#ignore();
      this.#audit('use_user_model');
      this.#host.reloadModels();
      this.#host.emit();
      return;
    }
    await this.#host.savePrefs({ wakeModel: pin, savedUserModel: undefined });
    this.#audit('use_user_model');
    this.#host.reloadModels();
    this.#host.emit();
  }

  async #finish(): Promise<void> {
    await this.#host.savePrefs({ setupDone: true });
    if (this.#closed) return;
    this.#leave('finish');
  }
}
