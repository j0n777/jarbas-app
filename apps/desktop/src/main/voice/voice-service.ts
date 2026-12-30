import fs from 'node:fs';
import path from 'node:path';
import { type BridgeId,
  type BrainSayResult,
  type EngineState,
  type ServerMessage,
  VOICE_TEXT_MAX,
  type VoiceDownloadErrorCode,
  type VoiceEngineAction,
  type VoiceEventDetail,
  type VoiceEventName,
  type VoiceItemState,
  type VoiceNotice,
  type VoiceSettings,
  type VoiceState,
} from '@jarbas/protocol';
import {
  type Clock,
  type ControllerSnapshot,
  ECHO_MARGIN_DB,
  type GgmlModel,
  SpeechQueue,
  type SpeechSource,
  type SpokenCardAnswer,
  type Synth,
  type VoiceItemSpec,
  VoiceController,
  correctNames,
  isPinnedSha,
  levelFromDb,
  normalizeForSpeech,
  safeCut,
  sanitizeSpoken,
  stripLeadingWakeToken,
  tinyAsrContext,
  unreserveLead,
  whisperTimeoutMs,
  padForRetry,
  readsAsAnswer,
  secondHearingCounts,
} from '@jarbas/voice';
import type { AudioToMain, MainToAudio } from '../../shared/audio-ipc';
import type { MainToRenderer, VoiceRendererMessage } from '../../shared/ipc';
import type { Log } from '../layout-store';
import { VoiceAuditSink, type VoiceAuditName } from './audit';
import { DownloadError, type FetchLike, downloadItem, sweepTmp } from './downloader';
import { type EngineErrors, type EngineSet, type ItemCheck, VerifyCache, checkItem, engineStates, isRequired, resolveEngines, tinyAsrFiles, voiceDirOf } from './engines';
import { type UserWake, userWakeFile } from './models';
import { createKokoroEngine } from './kokoro';
import { PiperEngine, piperArgs } from './piper';
import { playbackRate, shapeKey, speechShape, synthSpeed } from './speech-shape';
import { runDirOf } from './runner';
import { DEFAULT_VOICE_PREFS, VoicePrefs, VoicePrefsStore } from './settings';
import { type PrefsPatch, VoiceSetupService, type VoiceSetupOptions } from './setup/voice-setup-service';
import { VoiceStatusWriter } from './status-file';
import { LatencyTracker } from './latency';
import { WakeCandidateGate, WakeRejectAggregator } from './wake-gate';
import { type VerifyWake, runWakeVerify, tinyAsrWakeVerifier, wakeVerifyTimeoutFor, whisperWakeVerifier } from './wake-verify';
import type { TinyAsrHost, TinyAsrOutcome } from './tinyasr';
import { WhisperEngine } from './whisper';
import { WHISPER_PERSISTENT, WhisperServer } from './whisper-server';

/**
 * voz-fluida: the brain's intermediate blocks (narration before a tool call) of a voice turn are spoken as they arrive
 * instead of waiting for the final answer. false: only the final answer is ever spoken (the previous behavior).
 */
export const SPEAK_NARRATION = true;

/** The hidden audio window as the service drives it (AudioWindow in production, a double in tests). */
export interface AudioWindowLike {
  open(): void;
  send(msg: MainToAudio): void;
  close(): void;
}

/** The parts of the Bridge the voice uses: main's own control client and the renderer channel. */
export interface VoiceBridge {
  sayVoice(text: string, opts?: { followUp?: boolean }): Promise<BrainSayResult>;
  /** A spoken answer to a permission card (voice_card_answer). */
  answerCard(answer: SpokenCardAnswer): Promise<BrainSayResult>;
  /** The daemon's sessions (control connection): their titles name the sessions in request phrases. */
  listSessions(): Promise<readonly { id: string; title: string }[]>;
  brainStop(): Promise<void>;
  voiceEvent<E extends VoiceEventName>(event: E, detail: VoiceEventDetail[E]): Promise<void>;
  send(msg: MainToRenderer): boolean;
}

export interface VoiceServiceOptions {
  /** The daemon's data dir: the voice lives in `<dataDir>/voice/`. */
  dataDir: string;
  /** Electron's profile dir: voice-settings.json lives here. */
  userDataDir: string;
  bridge: VoiceBridge;
  audio: AudioWindowLike;
  /** The fixed table for this OS/arch (itemsFor). */
  specs: readonly VoiceItemSpec[];
  /** JARBAS_TEST_VOICE=fake only (main's gate decides): these run instead of the table, and audio is injected. */
  fakeEngines?: EngineSet;
  /**
   * `wakeMismatch`: a wake-word file is present but does not match its pin (audited; `engines.wake` error).
   * `user` (Plan 3B.1): the pinned user model to use instead of jarbas.onnx (its SHA-256 from voice-settings.json);
   * `userInvalid`: it did not verify and the repository's model was sent instead.
   */
  loadModels(user?: UserWake): Promise<{ msg: Extract<MainToAudio, { type: 'models' }>; wake: boolean; wakeMismatch?: boolean; userInvalid?: boolean }>;
  /** Plan 3B.1: the voice assistant (absent: no assistant, no recordings, no retraining). */
  setup?: Omit<VoiceSetupOptions, 'host' | 'dataDir' | 'clock'>;
  fetch: FetchLike;
  /** The main window to the front and focused (spec §2 step 4). */
  focusMain(): void;
  /** The spoken island commands: put the windows away (`true`) or bring them back. */
  island?(collapse: boolean): void;
  log: Log;
  clock?: Clock;
  /**
   * Two-stage word wake, stage 2: checks that the ~1.6 s around a candidate holds "Jarbas". Default: the whisper
   * path (WhisperEngine's final pass on `base`/`tiny` if installed). The persistent engine plugs in here.
   */
  verifyWake?: VerifyWake;
  /** Stage 2's deadline (default WAKE_VERIFY_TIMEOUT_MS): past it the candidate is refused. */
  wakeVerifyTimeoutMs?: number;
  /** Tests: whisper's child-process timeout (default the controller's shared whisperTimeoutMs). */
  whisperTimeoutFor?(samples: number, stage: 'partial' | 'final'): number;
  /** spec §7: a removed device → the system default after this long (default 5 s). */
  deviceRetryMs?: number;
  /** spec §7: the hidden window died → reopened after these delays, then the error stays (default 1/3/9 s). */
  audioRetryMs?: readonly number[];
  /** Tests: the status.json throttle (default 1 s). */
  statusMinIntervalMs?: number;
  /**
   * Plan 3R: the routines. `phrase`: the controller's routine port (a final transcript; true = taken, the turn closes);
   * `claps3`: three claps (true = a claps3 routine ran; false = ignored, audited as a count). Absent: no routines.
   */
  routines?: {
    phrase(text: string): boolean;
    claps3(): boolean;
    /** The user asked for silence: the running routine (and its music) stops. */
    stop?(): void;
    /** A routine's music is on: its drums are not claps. */
    musicOn?(): boolean;
  };
  /** Plan 3R: a voice_state was delivered to the renderer (the start trigger waits for it). */
  onStateEmitted?(): void;
  /**
   * voz-fluida: the persistent whisper engine (default: a WhisperServer when the real engines are in use; none under
   * the fake gate). `false`: never (the per-call CLI only).
   */
  whisperServer?: WhisperServer | false;
  /** The fast recognition engine ("Rápido"); absent: only whisper can recognize. */
  tinyAsr?: TinyAsrHost;
  /** Kokoro: the worker script shipped with the app (resources/voice/kokoro-worker.mjs). Absent: Kokoro is never offered. */
  kokoroWorker?: string;
}

/** What "Ouvir" says (fixed here: the renderer only sends the action). */
export const VOICE_PREVIEW_TEXT = 'Às suas ordens. Todos os sistemas estão funcionando.';
const DETAIL_MAX = 500;
const MAX_TITLES = 500;
const MAX_REQUESTS = 500;
const PROGRESS_EMIT_MS = 250;
/** After the last chunk's expected end, a playback the window never reported idle is taken as over. */
const PLAYBACK_GRACE_MS = 1500;
/** A window "idle" that comes this much before the end of audio still in flight is stale (more chunks are coming). */
const PLAYBACK_EARLY_MS = 250;
/** Voice the VAD must have heard for an empty fast transcript to be tried on whisper (less is a click or a cough). */
const FALLBACK_MIN_VOICE_MS = 100;
/** A turn with less voice than this may be a short answer ("sim", "recuso dois"). */
const SHORT_ANSWER_MAX_VOICE_MS = 2_000;
const AUDIO_RETRY_MS: readonly number[] = [1000, 3000, 9000];
/** A window alive this long after `ready` has its failure count reset. */
export const AUDIO_HEALTHY_MS = 60_000;
/** device_lost → system default at most this many times in a row; then the error stays until "reiniciar". */
export const DEVICE_RETRY_MAX = 12;
const NO_CONNECTION = 'sem conexão com o Jarbas';
const LOST = 'conexão perdida';

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

/** Problems the service itself reports, in the order they win the caption. */
type ProblemKey = 'audio' | 'mic' | 'device' | 'models' | 'piper';
const PROBLEM_ORDER: readonly ProblemKey[] = ['audio', 'mic', 'device', 'models', 'piper'];
/**
 * The problems reported to the renderer as a `notice` code only (ledger, Task 9 ruling): their text stays in main (the
 * controller's error phase), `detail` is not set for them. models/piper are shown through `engines` instead.
 */
const NOTICE_OF: Partial<Record<ProblemKey, VoiceNotice>> = { audio: 'audio_failed', mic: 'mic_denied', device: 'device_lost' };
/** The device problem once the fallback gave up (notice `device_gave_up`). */
const DEVICE_GAVE_UP = 'nenhum dispositivo de áudio funcionou; use reiniciar';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Main's voice hub (spec §1): owns the VoiceController, the hidden window's messages, whisper and piper, the downloads
 * and the voice audit, and talks to the daemon only through the Bridge (brain_say {origin:'voice'}, voice_event).
 *
 * Privacy (spec §2, global constraints): the window streams PCM only while the controller's `capture` is on; the audio
 * stays in memory (whisper reads it as a WAV on stdin); the audit carries codes and counters only, to the daemon.
 */
/** The bridges as they are said: fixed names, the only variable part of the waiting phrases. */
const BRIDGE_SPOKEN: Record<BridgeId, string> = { hermes: 'Hermes', grok: 'Grok Bot', muse: 'Muse' };

export class VoiceService {
  readonly #o: VoiceServiceOptions;
  readonly #clock: Clock;
  readonly #voiceDir: string;
  readonly #store: VoicePrefsStore;
  readonly #audit: VoiceAuditSink;
  readonly #cache = new VerifyCache();
  readonly #controller: VoiceController;
  readonly #whisper: WhisperEngine;
  readonly #piper: PiperEngine;
  /** Kokoro (optional second engine); Piper speaks whenever it is not selected, not installed or not running. */
  readonly #kokoro: PiperEngine;
  readonly #queue: SpeechQueue;
  #prefs: VoicePrefs | undefined;
  #set: EngineSet = { whisper: [], models: {}, voices: {} };
  #checks: Record<string, ItemCheck> = {};
  #engineErrors: EngineErrors = {};
  readonly #downloading = new Map<string, { received: number; abort: AbortController }>();
  /** Why the last download of an item failed (shown as `items[].error`; cleared by its next download). */
  readonly #downloadErrors = new Map<string, VoiceDownloadErrorCode>();
  readonly #status: VoiceStatusWriter;
  #wake: EngineState = 'missing';
  /** The first #refreshEngines finished; until then `missing` only means "not checked yet". */
  #enginesChecked = false;
  /** The last model load found a wake-word file that does not match its pin (`ready` then reports wake: error). */
  #wakeMismatch = false;
  #piperDown = false;
  #kokoroDown = false;
  /** The Kokoro runtime (the in-process native addon and its wrapper) was re-verified since the last stop: starts are gated on it. */
  #kokoroVerified = false;
  #cpuFallback = false;
  #capture = false;
  #queueBusy = false;
  /** The window is (or is about to be) playing our audio. */
  #playing = false;
  #playEndsAt = 0;
  #playTimer: (() => void) | undefined;
  #speaking = false;
  /** Chunks of speech handed to the player: how a sentence that produced no audio is told apart. */
  #played = 0;
  #devices: VoiceState['devices'] = { inputs: [], outputs: [] };
  #windowOpen = false;
  readonly #problems = new Map<ProblemKey, string>();
  readonly #titles = new Map<string, string>();
  readonly #requestNumbers = new Map<string, number | undefined>();
  #closed = false;
  /** Bumped to make the hidden window restart its capture (a removed device). */
  #epoch = 0;
  #deviceFallback = false;
  #deviceRetry: (() => void) | undefined;
  #audioRetry: (() => void) | undefined;
  #audioFailures = 0;
  /** Armed by `ready`: after AUDIO_HEALTHY_MS without dying, the window's failure count is forgiven. */
  #audioHealthy: (() => void) | undefined;
  /** Consecutive device_lost fallbacks without a working capture (DEVICE_RETRY_MAX, then error until "reiniciar"). */
  #deviceFailures = 0;
  /** The model of the final pass in flight (the `voice_turn` audit names it). */
  #turnModel: GgmlModel | 'tinyasr' | undefined;
  #refs = 0;
  #lastEmitted = '';
  readonly #setup: VoiceSetupService | undefined;
  /** A clip of the assistant is being captured (the mic reads "recording"). */
  #recording = false;
  /** The pinned user wake model did not verify at the last load (notice `wake_user_invalid`). */
  #userInvalid = false;
  /** Plan 3R: the clap detector's triple mode (a claps3 routine is enabled), sent in config.claps3. */
  #claps3 = false;
  /** Two-stage wake: stage 2 of a candidate is running (one at a time; the window's refractory period keeps them apart). */
  #verifying = false;
  /** Lote B: which candidates get a whisper check (and the pause after repeated refusals) and the refusals' one-row-per-minute audit. */
  readonly #gate: WakeCandidateGate;
  readonly #rejects: WakeRejectAggregator;
  /** What a verified word wake adds to the controller's `voice_wake` row (numbers only), set around `controller.wake`. */
  #wakeMeta: { verified: true; verifyMs: number; score: number } | undefined;
  /** The verifier in use (the injected one, or the whisper path). */
  readonly #verify: VerifyWake;
  /** The Piper stop a disable started (close waits for it). */
  #piperStopping: Promise<void> = Promise.resolve();
  #kokoroStopping: Promise<void> = Promise.resolve();
  /** Plan 3S-1: a restore is replacing the files (suspendForRestore → reloadPrefs): no window, no change, no save. */
  #suspended = false;
  /** voz-fluida: the persistent whisper engine, and what it was last started for (model + builds; undefined: stopped). */
  readonly #server: WhisperServer | undefined;
  #serverKey: string | undefined;
  /** The files the fast engine was last started with (undefined: stopped). */
  #fastKey: string | undefined;
  /** The orb's microphone level of the turn being captured (0..1). */
  #level: number | undefined;
  readonly #latency = new LatencyTracker(() => Date.now());

  constructor(o: VoiceServiceOptions) {
    this.#o = o;
    this.#clock = o.clock ?? realClock;
    this.#gate = new WakeCandidateGate(() => this.#clock.now());
    this.#rejects = new WakeRejectAggregator(this.#clock, (row) => this.#auditRecord('voice_wake_reject', row));
    this.#voiceDir = voiceDirOf(o.dataDir);
    this.#server =
      o.whisperServer === false || (o.whisperServer === undefined && (o.fakeEngines || !WHISPER_PERSISTENT))
        ? undefined
        : (o.whisperServer ??
          new WhisperServer({
            cwd: runDirOf(this.#voiceDir, 'whisper-server'),
            publicDir: path.join(this.#voiceDir, 'run', 'whisper-server-public'),
            log: o.log,
          }));
    this.#store = new VoicePrefsStore(path.join(o.userDataDir, 'voice-settings.json'), o.log);
    this.#audit = new VoiceAuditSink({
      channel: o.bridge,
      send: (event, detail) => o.bridge.voiceEvent(event, detail),
      retryable: (e) => e instanceof Error && (e.message === NO_CONNECTION || e.message === LOST),
      log: o.log,
    });
    this.#status = new VoiceStatusWriter(path.join(this.#voiceDir, 'status.json'), {
      // the voice root may hold only its known entries: the temporary file lives under run/
      tmpFile: path.join(this.#voiceDir, 'run', 'status.json.tmp'),
      log: o.log,
      now: () => Date.now(),
      ...(o.statusMinIntervalMs !== undefined ? { minIntervalMs: o.statusMinIntervalMs } : {}),
    });
    this.#whisper = new WhisperEngine({
      set: () => this.#set,
      cwd: runDirOf(this.#voiceDir, 'whisper'),
      ...(o.whisperTimeoutFor ? { timeoutFor: o.whisperTimeoutFor } : {}),
      server: () => this.#server,
      // newest first: when the prompt is full it is the old sessions that stay out
      names: () => [...this.#titles.values()].reverse(),
      log: o.log,
      onCudaFailed: () => {
        this.#cpuFallback = true;
        // the CUDA build failed and the CPU build took over: its own action, not a crash of the engine
        this.#auditEngine('whisper', 'fallback');
        this.#emit();
      },
    });
    this.#verify =
      o.verifyWake ??
      this.#wakeVerifier(whisperWakeVerifier({
        // the persistent engine (already loaded on the GPU) beats a smaller model through a fresh per-call process
        transcribe: (pcm, model, signal) => {
          const srv = this.#server;
          return this.#whisper.transcribe(pcm, srv?.ready && srv.model ? srv.model : model, 'final', signal);
        },
        has: (m) => this.#set.models[m] !== undefined,
        configured: () => this.#settings.whisperModel,
      }));
    this.#piper = new PiperEngine({
      cmd: () => this.#set.piper,
      voice: () => {
        const v = this.#set.voices[this.#settings.voice];
        return v && { model: v.model, sampleRate: playbackRate(v.sampleRate, speechShape(this.#settings)) };
      },
      args: (v) => piperArgs(v.model, synthSpeed(speechShape(this.#settings))),
      cwd: runDirOf(this.#voiceDir, 'piper'),
      onPcm: (pcm, sampleRate) => this.#play(pcm, sampleRate),
      onStart: () => {
        this.#piperDown = false;
        this.#auditEngine('piper', 'start');
        this.#problem('piper', undefined);
      },
      onCrash: () => {
        this.#piperDown = true;
        this.#controller.speechFailed();
        this.#auditEngine('piper', 'crash');
        this.#problem('piper', 'o motor de fala parou; reiniciando');
      },
      onGaveUp: () => {
        this.#piperDown = true;
        this.#auditEngine('piper', 'gave_up');
        this.#problem('piper', 'o motor de fala parou; use reiniciar');
      },
    });
    this.#kokoro = createKokoroEngine({
      cmd: () => this.#set.kokoro,
      voice: () => this.#settings.kokoroVoice ?? 'jarbas',
      shape: () => speechShape(this.#settings),
      cwd: runDirOf(this.#voiceDir, 'kokoro'),
      onPcm: (pcm, sampleRate) => this.#play(pcm, sampleRate),
      onStart: () => this.#auditEngine('kokoro', 'start'),
      onCrash: () => {
        // Piper takes over at once (see #synth). No automatic restart: a start goes through #warmKokoro, which re-verifies
        // the native addon first; "reiniciar", a settings change or a fresh download tries Kokoro again.
        this.#kokoroDown = true;
        this.#kokoroVerified = false;
        this.#auditEngine('kokoro', 'crash');
        void this.#kokoro.stop();
      },
      onGaveUp: () => {
        this.#kokoroDown = true;
        this.#kokoroVerified = false;
        this.#auditEngine('kokoro', 'gave_up');
      },
    });
    this.#queue = new SpeechQueue(this.#synth, (busy) => {
      this.#queueBusy = busy;
      this.#updateSpeaking();
    });
    this.#controller = new VoiceController(
      {
        capture: (on) => {
          // no hidden window, no microphone: a turn (a follow-up after the window died) cannot open
          if (on && (!this.#windowOpen || this.#closed)) return false;
          this.#capture = on;
          this.#level = undefined;
          if (on) this.#latency.mark('turn_open');
          this.#sendConfig();
          return true;
        },
        // voz-fluida: with the persistent engine up the live caption is its model on the GPU; without it, CPU tiny
        transcribePartial: (pcm, signal) => (this.#fast ? this.#transcribeFast(pcm, 'partial', signal) : this.#transcribe(pcm, this.#partialModel(), 'partial', signal)),
        transcribeFinal: async (pcm, signal, info) => {
          const model = this.#settings.whisperModel;
          const fast = this.#fast;
          this.#turnModel = fast ? 'tinyasr' : model;
          this.#latency.mark('speech_end');
          const text = fast ? await this.#transcribeFast(pcm, 'final', signal, info) : await this.#transcribe(pcm, model, 'final', signal, info.speechMs);
          this.#latency.mark('final_text');
          return text;
        },
        send: (text, _signal, info) => this.#send(text, info?.followUp === true),
        speak: (text, source) => this.#speak(text, source),
        answerCard: async (answer) => {
          const notice = (await this.#o.bridge.answerCard(answer))?.notice;
          return notice !== undefined ? { notice: safeCut(notice, 500) } : undefined;
        },
        stopSpeaking: () => this.#stopSpeaking(),
        onUserStop: () => this.#o.routines?.stop?.(),
        brainStop: () => this.#o.bridge.brainStop(),
        playSound: () => this.#o.audio.send({ type: 'chime' }),
        focusWindow: () => this.#o.focusMain(),
        island: (collapse) => this.#o.island?.(collapse),
        // Deliberately a no-op: the hidden window's own player drives the clap detector's playback gate (and its echo
        // tail) from what it actually plays, which is more exact than main's view; the controller's call stays for
        // engines without that player (tests, other hosts).
        setPlaybackActive: () => {},
        audit: (event, detail) => this.#auditRecord(event, event === 'voice_turn' ? { ...detail, model: this.#turnModel ?? this.#settings.whisperModel } : detail),
        // Plan 3R: a routine phrase before local commands, confirmations and the brain (RoutineService.matchPhrase);
        // a closure: the controller calls the port detached
        routine: (text) => this.#o.routines?.phrase(text) ?? false,
        onState: () => this.#emit(),
      },
      this.#clock,
    );
    this.#setup = o.setup
      ? new VoiceSetupService({
          ...o.setup,
          dataDir: o.dataDir,
          clock: this.#clock,
          host: {
            prefs: () => this.#prefs ?? DEFAULT_VOICE_PREFS,
            savePrefs: (patch) => this.#savePrefs(patch),
            canRecord: () => this.#canRecord(),
            toAudio: (msg) => {
              if (!this.#windowOpen || this.#closed) return false;
              this.#o.audio.send(msg);
              return true;
            },
            setRecording: (on) => {
              this.#recording = on;
              this.#emit();
            },
            previewVoice: () => this.#previewVoice(),
            reloadModels: () => {
              this.#userInvalid = false;
              if (this.#windowOpen && !this.#closed) void this.#sendModels();
              this.#emit();
            },
            userModelInvalid: () => this.#userInvalid,
            audit: (detail) => this.#auditRecord('voice_setup', detail),
            emit: () => this.#emit(),
            log: o.log,
          },
        })
      : undefined;
  }

  get #settings(): VoiceSettings {
    return (this.#prefs ?? DEFAULT_VOICE_PREFS).settings;
  }

  async start(): Promise<void> {
    this.#prefs = await this.#store.load();
    await this.#setup?.start();
    this.#controller.setSpeakTyped(this.#prefs.settings.speakTyped);
    this.#controller.setMuted(this.#prefs.muted);
    await this.#housekeeping();
    await this.#refreshEngines();
    this.#enginesChecked = true;
    if (this.#closed) return;
    if (this.#prefs.enabled) this.#enable(true);
    else this.#emit();
  }

  /** The voice assistant is retraining or verifying the wake word (a quit asks first; a restore waits). */
  get training(): boolean {
    const phase = this.state.setup?.phase;
    return phase === 'training' || phase === 'verifying';
  }

  get state(): VoiceState {
    const snap: ControllerSnapshot = this.#controller.snapshot;
    const prefs = this.#prefs ?? DEFAULT_VOICE_PREFS;
    const eng = this.#engines();
    const s: VoiceState = {
      phase: snap.phase,
      // the hidden window holds the microphone: closed (engines missing, reopening after a failure) = off
      mic: !this.#windowOpen ? 'off' : this.#recording ? 'recording' : snap.mic,
      enabled: prefs.enabled,
      muted: prefs.muted,
      engines: { whisper: eng.whisper, piper: this.#piperDown ? 'error' : eng.piper, kokoro: eng.kokoro, wake: this.#wake },
      settings: { ...this.#settings },
      items: this.#o.specs.slice(0, 32).map((spec) => this.#itemState(spec)),
      devices: this.#devices,
    };
    if (!this.#enginesChecked) s.checking = true;
    if (snap.heard !== undefined) s.heard = safeCut(snap.heard, VOICE_TEXT_MAX);
    if (snap.phase === 'listening' && this.#level !== undefined) s.level = this.#level;
    if (snap.partial !== undefined) {
      s.partial = snap.partial;
      // voz-fluida: the same live caption under the name the new UI reads
      s.partialText = snap.partial;
    }
    const problem = PROBLEM_ORDER.find((k) => this.#problems.has(k));
    // a notice problem is the controller's engine error: its text is not sent as `detail` (codes only)
    const detail =
      snap.lastError !== undefined || (problem !== undefined && NOTICE_OF[problem] === undefined)
        ? snap.detail
        : problem === undefined && prefs.enabled && eng.whisper === 'error'
          ? 'arquivos de voz não conferem com a tabela: baixe de novo'
          : undefined;
    if (detail !== undefined) s.detail = safeCut(detail, DETAIL_MAX);
    if (snap.lastError !== undefined) s.lastError = snap.lastError;
    const notice = this.#notice(prefs.enabled, eng.whisper);
    if (notice !== undefined) s.notice = notice;
    if (this.#setup) s.setup = this.#setup.state;
    return s;
  }

  /** spec §7, as a code: the first standing problem, else engines missing, else the CPU build in use. */
  #notice(enabled: boolean, whisper: EngineState): VoiceNotice | undefined {
    if (!enabled) return undefined;
    for (const k of PROBLEM_ORDER) {
      const n = NOTICE_OF[k];
      if (n === undefined || !this.#problems.has(k)) continue;
      // the device fallback stopped retrying (DEVICE_RETRY_MAX): only "reiniciar" tries again
      return k === 'device' && this.#problems.get(k) === DEVICE_GAVE_UP ? 'device_gave_up' : n;
    }
    // Plan 3B.1: the pinned user wake model did not verify; the repository's model is in use
    if (this.#userInvalid) return 'wake_user_invalid';
    if (this.#enginesChecked && (whisper === 'missing' || whisper === 'downloading')) return 'engine_missing';
    if (this.#cpuFallback) return 'cpu_fallback';
    return undefined;
  }

  /** Plan 3B.1: the main window's page is going away or crashed: the voice assistant open in it is closed. */
  rendererReset(): void {
    if (this.#closed) return;
    this.#setup?.rendererReset();
  }

  /** The renderer reloaded: repeat the state. */
  resend(): void {
    this.#lastEmitted = '';
    this.#emit();
  }

  /**
   * The control connection opened: the audit events queued while disconnected go now, and the session titles are
   * seeded from the daemon's list (session_update only reports changes: a request for a session that did not change
   * since we connected would otherwise be spoken without its name).
   */
  onDaemonConnected(): void {
    void this.#audit.flush();
    void this.#seedTitles();
    // the renderer may have dropped the state sent before the connection opened (e.g. the first did-finish-load):
    // send the current one again, past the dedupe
    this.resend();
  }

  async #seedTitles(): Promise<void> {
    let sessions: readonly { id: string; title: string }[];
    try {
      sessions = await this.#o.bridge.listSessions();
    } catch (e) {
      this.#o.log('voice: session list failed', { error: errText(e) });
      return;
    }
    if (this.#closed || !Array.isArray(sessions)) return;
    for (const s of sessions.slice(0, MAX_TITLES)) {
      // a session_update that arrived while the list was in flight is newer: it stays
      if (typeof s?.id !== 'string' || typeof s.title !== 'string' || this.#titles.has(s.id)) continue;
      if (this.#titles.size >= MAX_TITLES) break;
      this.#titles.set(s.id, s.title);
    }
  }

  onRenderer(msg: VoiceRendererMessage): void {
    if (!this.#prefs || this.#closed || this.#suspended) return;
    switch (msg.type) {
      case 'voice_stop_speaking':
        this.#controller.stopSpeaking();
        return;
      case 'voice_download':
        void this.#download(msg.item);
        return;
      case 'voice_set':
        void this.#apply(msg).catch((e) => this.#o.log('voice: settings change failed', { error: errText(e) }));
        return;
      case 'voice_setup':
        // Plan 3B.1: the voice assistant (each action checks that the assistant is open on its step)
        void this.#setup?.handle(msg).catch((e) => this.#o.log('voice: setup action failed', { error: errText(e) }));
        return;
    }
  }

  onAudio(msg: AudioToMain): void {
    if (!this.#prefs?.enabled || this.#closed || this.#suspended || !this.#windowOpen) return;
    switch (msg.type) {
      case 'hello':
        void this.#sendModels();
        return;
      case 'ready':
        this.#wake = msg.wake ? 'ready' : this.#wakeMismatch ? 'error' : 'missing';
        // the failure count is forgiven only after a stretch of health: a window that dies right after `ready`
        // must not reopen (and re-grab the microphone) every second forever
        this.#audioHealthy?.();
        this.#audioHealthy = this.#clock.setTimeout(() => {
          this.#audioHealthy = undefined;
          this.#audioFailures = 0;
        }, AUDIO_HEALTHY_MS);
        this.#problem('audio', undefined);
        this.#problem('models', undefined);
        this.#emit();
        return;
      case 'wake':
        this.#onWake(msg);
        return;
      case 'wake_candidate':
        void this.#onCandidate(msg).catch((e) => {
          this.#verifying = false;
          this.#o.audio.send({ type: 'drop_preroll' });
          this.#o.log('voice: wake check failed', { error: errText(e) });
        });
        return;
      case 'pcm':
        if (this.#capture) this.#controller.frame(msg.samples, msg.prob, msg.pre === true);
        return;
      case 'playback':
        this.#onPlayback(msg.idle);
        return;
      case 'devices':
        // sent after a capture started: the device works again
        this.#deviceFailures = 0;
        this.#devices = { inputs: msg.inputs, outputs: msg.outputs };
        this.#emit();
        return;
      case 'error':
        this.#onAudioError(msg.code);
        return;
      // Plan 3B.1: the assistant's clip (matched by id there) and the step ② level meter
      case 'recorded':
        this.#setup?.onRecorded(msg.id, msg.pcm);
        return;
      case 'record_failed':
        this.#setup?.onRecordFailed(msg.id, msg.reason);
        return;
      case 'level':
        // voz-fluida: during a turn the level is the orb's (0..1, steps of 0.05 to keep the state quiet); outside one, the assistant's meter
        if (this.#controller.snapshot.mic === 'listening') {
          const q = Math.round(levelFromDb(msg.db) * 20) / 20;
          if (q !== this.#level) {
            this.#level = q;
            this.#emit();
          }
        } else this.#setup?.onLevel(msg.db);
        return;
    }
  }

  /** A wake from the window (a clap, a word, or a word candidate that stage 2 verified). */
  #onWake(msg: Extract<AudioToMain, { type: 'wake' }>, heard?: { text: string; audioMs: number; whisperMs: number }): void {
    if (!this.#prefs) return;
    if (msg.by === 'word' && !this.#settings.wakeWord) return;
    if (msg.by === 'clap' && (!this.#settings.claps || this.#o.routines?.musicOn?.())) return;
    // Plan 3B.1: the assistant is open — the wake is its step check, never a turn (nor a routine)
    if (this.#setup?.takesWake(msg.by)) {
      if (msg.by === 'word') this.#o.audio.send({ type: 'drop_preroll' });
      return;
    }
    // Plan 3R: three claps never open a turn — the claps3 routine runs, or the wake is audited as ignored (a count).
    // Muted or during a turn (the mic not watching): nothing at all.
    if (msg.by === 'clap' && msg.claps === 3) {
      if (this.#prefs.muted || this.#controller.snapshot.mic !== 'watching') return;
      let taken = false;
      try {
        taken = this.#o.routines?.claps3() === true;
      } catch (e) {
        this.#o.log('voice: claps3 routine failed', { error: errText(e) });
      }
      this.#auditRecord('voice_wake', taken ? { by: 'clap', claps: 3 } : { by: 'clap', claps: 3, ignored: true });
      return;
    }
    // nothing could be transcribed: the turn is not opened (the state already says "baixe os motores")
    if (!this.#sttReady()) {
      if (msg.by === 'word') this.#o.audio.send({ type: 'drop_preroll' });
      return;
    }
    // a one-breath command ("Jarbas, quantas sessões eu tenho abertas?", checked after the user stopped): the verified
    // transcript is the command — no listening turn would hear anything. Wake word alone / not leading: a normal turn.
    if (heard && this.#controller.wakeUtterance({ by: 'word', peakDb: msg.peakDb, outputDb: msg.outputDb }, heard.text, heard)) {
      this.#o.audio.send({ type: 'drop_preroll' });
      return;
    }
    const wasWatching = this.#controller.snapshot.mic === 'watching';
    this.#controller.wake({ by: msg.by, peakDb: msg.peakDb, outputDb: msg.outputDb });
    // a word wake that opened no turn (echo-gated, or a turn already open): its pre-roll must not wait in the window
    if (msg.by === 'word' && !(wasWatching && this.#controller.snapshot.mic === 'listening')) this.#o.audio.send({ type: 'drop_preroll' });
  }

  /**
   * Two-stage word wake, stage 2: the window's candidate (~1.6 s of audio around the trigger) is transcribed and wakes only
   * when the words hold "Jarbas". A timeout, a failure or a different word refuses it — never a wake. The clip and what
   * was heard stay in this function; the audit gets numbers only (stage 1's score in percent, the check's ms).
   */
  async #onCandidate(msg: Extract<AudioToMain, { type: 'wake_candidate' }>): Promise<void> {
    const drop = (): void => this.#o.audio.send({ type: 'drop_preroll' });
    if (!this.#settings.wakeWord || this.#prefs?.muted || this.#setup?.takesWake('word') || !this.#sttReady()) return drop();
    const score = Math.round(Math.max(0, Math.min(1, msg.score)) * 100);
    // never verify during a turn or a transcription: no whisper run
    if (this.#controller.snapshot.mic !== 'watching') return drop();
    // while the Jarbas speaks (its own voice is not a wake) only a voice that beats the output by the controller's echo margin
    // is checked — "Jarbas, para" over the answer; the controller applies the same gate again when the wake lands
    if ((this.#speaking || this.#playing) && !(msg.peakDb >= msg.outputDb + ECHO_MARGIN_DB)) return drop();
    // one check at a time: a candidate that finds one running is dropped and counted (the running one owns the pre-roll)
    if (this.#verifying) {
      this.#rejects.add('busy', 0, score);
      return;
    }
    // lote B: background speech must not cost a whisper run per segment — see wake-gate.ts for the ladder
    const gate = this.#gate.admit(msg.score, Math.round((msg.pcm.length * 1000) / 16_000));
    if (!gate.ok) {
      this.#rejects.add(gate.reason, 0, score);
      return drop();
    }
    this.#verifying = true;
    let r: Awaited<ReturnType<typeof runWakeVerify>>;
    try {
      r = await runWakeVerify(this.#verify, msg.pcm, this.#o.wakeVerifyTimeoutMs ?? wakeVerifyTimeoutFor(msg.pcm.length), () => this.#clock.now());
    } finally {
      this.#verifying = false;
    }
    // the world may have changed while whisper ran: disabled, closed, muted, the window gone
    if (this.#closed || this.#suspended || !this.#prefs?.enabled || !this.#windowOpen || this.#prefs.muted) return drop();
    // a weak candidate (stage 1 barely heard it) is not rescued by a fuzzy whisper match: the plain word, leading, or nothing
    if (r.ok && gate.weak && stripLeadingWakeToken(r.text, { exact: true }) === undefined) r = { ok: false, text: '', ms: r.ms, reason: 'no_match' };
    if (!r.ok) {
      this.#gate.result(false);
      this.#rejects.add(r.reason ?? 'error', Math.min(60_000, r.ms), score);
      return drop();
    }
    this.#gate.result(true);
    this.#wakeMeta = { verified: true, verifyMs: Math.min(60_000, r.ms), score };
    try {
      this.#onWake(
        { type: 'wake', by: 'word', peakDb: msg.peakDb, outputDb: msg.outputDb },
        // a weak candidate is never a one-breath command: it opens a normal turn (the pre-roll holds what was said)
        msg.complete === true && !gate.weak ? { text: r.text, audioMs: Math.round((msg.pcm.length * 1000) / 16_000), whisperMs: Math.min(60_000, r.ms) } : undefined,
      );
    } finally {
      this.#wakeMeta = undefined;
    }
  }

  onPush(msg: ServerMessage): void {
    if (this.#closed) return;
    switch (msg.type) {
      case 'session_update':
        if (!this.#titles.has(msg.session.id) && this.#titles.size >= MAX_TITLES) this.#titles.delete(this.#titles.keys().next().value as string);
        this.#titles.set(msg.session.id, msg.session.title);
        return;
      case 'brain_status':
        this.#controller.brainStatus(msg.status);
        return;
      case 'bridge_wait': {
        const w = msg.wait;
        if (w.state !== 'waiting') this.#controller.waitEnded(w.id);
        // the brain's own wait only: a send the user clicked on screen is not a conversation to speak into
        else if (w.origin === 'brain') this.#controller.waitStarted(w.id, `Perguntei ao ${BRIDGE_SPOKEN[w.bridge]}, estou esperando.`, `Ainda estou esperando o ${BRIDGE_SPOKEN[w.bridge]}.`, w.limitMs);
        return;
      }
      case 'brain_message': {
        // `spoken`: leading characters of the block already delivered as streamed sentences (SPEAK_NARRATION off: none were spoken)
        const skip = SPEAK_NARRATION ? (msg.spoken ?? 0) : 0;
        if (msg.streamed === true) {
          // one sentence of the answer still being written (a spoken turn only): spoken at once; the whole block follows
          if (SPEAK_NARRATION) {
            this.#latency.mark('brain_first');
            this.#controller.brainNarration(msg.text);
          }
        } else if (msg.final) {
          // the silence marker (a spoken turn that was not for Jarbas): nothing is spoken, no follow-up window
          if (msg.silent === true) this.#controller.brainSilent();
          else {
            this.#latency.mark('brain_first');
            this.#controller.brainFinal(msg.text, skip);
          }
        } else if (SPEAK_NARRATION) {
          // an intermediate block of a voice turn: spoken now, sentence by sentence (the controller ignores other turns)
          this.#latency.mark('brain_first');
          this.#controller.brainNarration(skip > 0 ? msg.text.slice(skip) : msg.text);
        }
        return;
      }
      case 'monitor_notice':
        // Lote G: a monitor saw a change; spoken like a routine's line when the voice is on (the chat shows it in any case)
        this.speakRoutine(`Monitor ${msg.name}: ${msg.text}`);
        return;
      case 'brain_request':
        if (this.#requestNumbers.size >= MAX_REQUESTS) this.#requestNumbers.delete(this.#requestNumbers.keys().next().value as string);
        this.#requestNumbers.set(msg.request.id, msg.request.number);
        this.#controller.request(msg.request, msg.request.sessionId ? this.#titles.get(msg.request.sessionId) : undefined);
        return;
      case 'permission_card': {
        const c = msg.card;
        const title = this.#titles.get(c.sessionId) ?? c.title;
        // without the daemon's spoken words (an older daemon) the card stays click only
        if (c.spoken) this.#controller.cardOpened({ id: c.id, number: c.number, spoken: c.spoken, ...(title !== undefined ? { title } : {}) });
        return;
      }
      case 'permission_card_resolved':
        this.#controller.cardClosed(msg.requestId);
        return;
      case 'brain_request_resolved': {
        const n = this.#requestNumbers.get(msg.requestId);
        this.#requestNumbers.delete(msg.requestId);
        if (msg.by === 'timeout') this.#controller.expired(n);
        else this.#controller.resolved(n);
        return;
      }
      default:
        return;
    }
  }

  /** The control connection closed: no wait can be reported as ended any more. */
  onDaemonDisconnected(): void {
    if (this.#closed) return;
    this.#controller.waitsCleared();
    this.#controller.cardsCleared();
  }

  /** The hidden window died (renderer gone / main-frame load failure): reopened with backoff (spec §7). */
  onAudioGone(): void {
    if (this.#closed) return;
    this.#cancelHealthy();
    this.#windowOpen = false;
    this.#capture = false;
    this.#setup?.onVoiceOff();
    this.#setPlaying(false);
    // suspended for a restore: the window was closed on purpose; reloadPrefs opens it again
    if (!this.#prefs?.enabled || this.#suspended) return;
    const delays = this.#o.audioRetryMs ?? AUDIO_RETRY_MS;
    if (this.#audioFailures >= delays.length) {
      this.#problem('audio', 'falha no áudio');
      return;
    }
    const delay = delays[this.#audioFailures]!;
    this.#audioFailures++;
    this.#problem('audio', 'falha no áudio; reabrindo');
    this.#audioRetry?.();
    this.#audioRetry = this.#clock.setTimeout(() => {
      this.#audioRetry = undefined;
      if (this.#closed || !this.#prefs?.enabled) return;
      this.#syncWindow();
    }, delay);
  }

  // ---- vision (camera): what the gestures use of the voice ----

  /** Open palm: stops the speech and drops an open listening turn (the stop button, plus the turn). False: the voice is off or closed. */
  gestureHush(): boolean {
    if (!this.#prefs?.enabled || this.#closed || this.#suspended) return false;
    this.#controller.hush();
    return true;
  }

  /**
   * Pointing up: opens a listening turn as if the wake had fired (the same controller path: barge-in over speech, the chime, the
   * window to the front), without any wake gate of the audio (no claps/word setting is read, no echo margin to beat). False: the
   * voice is off, muted or has no engine, or a turn is already open.
   */
  gestureWake(): boolean {
    if (!this.#prefs?.enabled || this.#prefs.muted || this.#closed || this.#suspended || !this.#windowOpen || !this.#sttReady()) return false;
    return this.#controller.wake({ by: 'clap', peakDb: 0, outputDb: -120 });
  }

  // ---- Plan 3R: what the routines use of the voice ----

  /** Writes the wake-refusal counts of the open minute now (the window closing, tests). */
  flushWakeRejects(): void {
    this.#rejects.flush();
  }

  /** A claps3 routine is enabled (or not): the hidden window's detector switches its triple mode. */
  setClaps3(on: boolean): void {
    if (this.#claps3 === on) return;
    this.#claps3 = on;
    this.#sendConfig();
  }

  /** The voice can speak now: on, the window open, Piper running (not crashed/given up) and the voice present (a routine's speak is voice_off otherwise). */
  voiceAvailable(): boolean {
    return !!this.#prefs?.enabled && this.#windowOpen && !this.#closed && this.#canSpeak();
  }

  /**
   * A routine's line: the same path as brain text — normalizeForSpeech, then the reserved request lead-in neutralized
   * ("Jarbas pede" → "Jarbas diz": a routine never sounds like a confirmable request). Through the controller's
   * announce, so the turn discipline holds: while a listening turn is open the line is held until it closes (never
   * spoken into the mic and transcribed as the user's words), and a line handed to Piper counts as pending speech.
   * False: nothing queued (voice off, no window, nothing speakable, or dropped).
   */
  speakRoutine(text: string): boolean {
    if (!this.#windowOpen || this.#closed) return false;
    return this.#controller.announce(text);
  }

  /** The stop button's path, for main's own callers ("Parar" on a routine). */
  stopSpeaking(): void {
    this.#controller.stopSpeaking();
  }

  /** A routine's `voice` action: exactly the dialog's voice_set path (saved, applied, emitted). */
  setVoice(patch: { enabled?: boolean; muted?: boolean }): Promise<void> {
    if (!this.#prefs || this.#closed || this.#suspended || (patch.enabled === undefined && patch.muted === undefined)) return Promise.resolve();
    return this.#apply({ type: 'voice_set', ...patch });
  }

  /**
   * Plan 3S-1: a restore is about to replace voice-settings.json, jarbas-user.onnx and the recordings. The voice lets go
   * of them: the assistant closes (a clip in progress dropped, the meter off), the turn and the speech stop, the hidden
   * window (the microphone) closes, Piper stops, a pending save of voice-settings.json lands. Until reloadPrefs nothing
   * reopens the window or writes the file. False (nothing touched): the assistant is training or verifying a model —
   * the restore waits for it.
   */
  async suspendForRestore(): Promise<boolean> {
    if (this.#closed) return true;
    if (this.training) return false;
    this.#suspended = true;
    this.#setup?.rendererReset();
    this.#deviceRetry?.();
    this.#deviceRetry = undefined;
    this.#audioRetry?.();
    this.#audioRetry = undefined;
    this.#controller.enable(false);
    this.#queue.clear();
    this.#closeWindow();
    this.#serverKey = undefined;
    await this.#server?.stop().catch(() => {});
    await this.#stopFast();
    try {
      await this.#piper.stop();
      await this.#stopKokoro();
      await this.#piperStopping;
      await this.#kokoroStopping;
    } catch (e) {
      // a code only on the restore path (never an error's text: it may carry paths)
      this.#o.log('voice: piper stop failed', { code: e instanceof Error ? e.name.slice(0, 40) : 'unknown' });
    }
    await this.#store.idle();
    this.#emit();
    return true;
  }

  /**
   * Plan 3S-1: voice-settings.json was replaced by a restore (or the restore failed and the original is back). Read it
   * again and apply it like a voice_set: enabled, muted, settings, and the wake model pin (the user model is checked
   * again by #sendModels). Ends a suspendForRestore: the window opens again when the voice is on.
   */
  async reloadPrefs(): Promise<void> {
    if (this.#closed) return;
    const prev = this.#prefs ?? DEFAULT_VOICE_PREFS;
    const next = await this.#store.load();
    if (this.#closed) return;
    const wasSuspended = this.#suspended;
    const windowWasOpen = this.#windowOpen;
    this.#prefs = next;
    this.#suspended = false;
    this.#userInvalid = false;
    if (wasSuspended) {
      // a fresh start for the window: no retry or failure count carried over the restore
      this.#audioFailures = 0;
      this.#deviceFailures = 0;
      this.#problem('audio', undefined);
      this.#problem('device', undefined);
    }
    this.#controller.setSpeakTyped(next.settings.speakTyped);
    this.#controller.setMuted(next.muted);
    const reshaped = shapeKey(next.settings) !== shapeKey(prev.settings);
    if (next.settings.voice !== prev.settings.voice || reshaped) await this.#piper.stop();
    if (next.settings.kokoroVoice !== prev.settings.kokoroVoice || next.settings.speech !== prev.settings.speech || reshaped) await this.#stopKokoro();
    if (this.#closed) return;
    // suspended: the controller and the window were turned off, so the voice is enabled again from scratch
    if (wasSuspended || next.enabled !== prev.enabled) this.#enable(next.enabled);
    else this.#syncWindow();
    // a window that stayed open gets the models again (the pin may have changed); a new one asks with `hello`
    if (windowWasOpen && this.#windowOpen) void this.#sendModels();
    this.#sendConfig();
    this.#emit();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    // the assistant first, while the window can still be told: the meter off, a clip dropped, a training killed
    this.#setup?.close();
    this.#closed = true;
    this.#rejects.flush();
    this.#deviceRetry?.();
    this.#audioRetry?.();
    this.#cancelHealthy();
    this.#playTimer?.();
    for (const d of this.#downloading.values()) d.abort.abort();
    // cancels (and aborts) the whisper runs and the send in flight; stops the speech
    this.#controller.enable(false);
    this.#queue.clear();
    // the window (and the microphone) goes first: a Piper slow to die must not keep it open (Task 8 M-c)
    this.#closeWindow();
    this.#serverKey = undefined;
    await this.#server?.stop().catch(() => {});
    await this.#stopFast();
    await this.#piper.stop();
    await this.#stopKokoro();
    // a stop started by a disable (voice off, a routine's `voice` action) is waited for too: no Piper outlives close
    await this.#piperStopping;
    await this.#kokoroStopping;
    // the last state emitted before closing stays in status.json; the console sees a dead pid ("último estado conhecido")
    await this.#status.flush();
  }

  // ---- internals ----

  /** Startup (Task 6): partial downloads swept, stale per-spawn run directories removed. */
  async #housekeeping(): Promise<void> {
    await sweepTmp(this.#voiceDir).catch(() => {});
    // test markers live directly in run/ under the fake gate; there only the engines' run dirs go
    const targets = this.#o.fakeEngines ? ['whisper', 'piper', 'kokoro', 'extract'].map((e) => runDirOf(this.#voiceDir, e)) : [path.join(this.#voiceDir, 'run')];
    for (const t of targets) await fs.promises.rm(t, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }

  #enable(on: boolean): void {
    this.#controller.enable(on);
    if (on) {
      this.#syncWindow();
      this.#warmKokoro();
    } else {
      this.#deviceRetry?.();
      this.#deviceRetry = undefined;
      this.#deviceFailures = 0;
      this.#audioRetry?.();
      this.#audioRetry = undefined;
      this.#audioFailures = 0;
      this.#piperDown = false;
      this.#kokoroDown = false;
      this.#problems.clear();
      this.#controller.engineError(undefined);
      // the window (and its wake stage) is gone: the next enable loads and reports the models again
      this.#wake = 'missing';
      this.#wakeMismatch = false;
      this.#userInvalid = false;
      // a clip in progress is lost and the meter goes off (told to the window before it closes)
      this.#setup?.onVoiceOff();
      this.#closeWindow();
      this.#piperStopping = this.#piper.stop().catch((e) => this.#o.log('voice: piper stop failed', { error: errText(e) }));
      this.#kokoroStopping = this.#stopKokoro().catch((e) => this.#o.log('voice: kokoro stop failed', { error: errText(e) }));
      this.#syncServer();
    }
    this.#emit();
  }

  /**
   * The window exists only while the voice is on and can be used (engines verified): otherwise it is closed (the
   * microphone released). Mute is the microphone only: the window opens (and stays open) muted — its capture graph never
   * runs then — so announcements are still played.
   */
  #syncWindow(): void {
    const p = this.#prefs;
    if (!p || this.#closed || this.#suspended) return;
    this.#syncServer();
    if (!p.enabled || !this.#sttReady()) {
      if (this.#windowOpen) this.#closeWindow();
      return;
    }
    if (this.#windowOpen || this.#audioRetry) return;
    this.#windowOpen = true;
    this.#o.audio.open();
  }

  #cancelHealthy(): void {
    this.#audioHealthy?.();
    this.#audioHealthy = undefined;
  }

  /** Idempotent (a window that died is already torn down by AudioWindow). */
  #closeWindow(): void {
    this.#cancelHealthy();
    this.#capture = false;
    this.#setPlaying(false);
    this.#windowOpen = false;
    this.#o.audio.close();
  }

  /** "Rápido" is the selected recognizer (and this app has it). */
  get #fast(): boolean {
    return this.#settings.sttEngine === 'tinyasr';
  }

  /** The selected recognizer can run. */
  #sttReady(): boolean {
    if (this.#fast) return this.#o.tinyAsr !== undefined && this.#set.tinyasr !== undefined;
    return this.#set.whisper.length > 0 && this.#set.models[this.#settings.whisperModel] !== undefined;
  }

  async #sendModels(): Promise<void> {
    try {
      const m = await this.#o.loadModels(this.#userWake());
      if (this.#closed || !this.#windowOpen) return;
      const mismatch = m.wakeMismatch === true;
      if (mismatch && !this.#wakeMismatch) this.#auditEngine('wake', 'verify_failed');
      this.#wakeMismatch = mismatch;
      // Plan 3B.1: the pinned user model is missing or tampered: the repository's went instead (notice, audited once)
      const invalid = m.userInvalid === true;
      if (invalid && !this.#userInvalid) {
        this.#auditEngine('wake', 'verify_failed');
        this.#setup?.onUserModelInvalid();
      }
      this.#userInvalid = invalid;
      if (invalid) this.#emit();
      if (mismatch) {
        this.#wake = 'error';
        this.#emit();
      }
      this.#o.audio.send(m.msg);
    } catch (e) {
      this.#o.log('voice: models failed', { error: errText(e) });
      this.#problem('models', 'modelos de voz ausentes ou adulterados');
    }
    this.#sendConfig();
  }

  #sendConfig(): void {
    if (!this.#prefs || !this.#windowOpen || this.#closed) return;
    const s = this.#prefs.settings;
    this.#o.audio.send({
      type: 'config',
      capture: this.#capture,
      muted: this.#prefs.muted,
      wakeWord: s.wakeWord,
      claps: s.claps,
      // Plan 3R: always present (an omitted key would leave the worklet's triple mode as it was)
      claps3: this.#claps3,
      wakeSensitivity: s.wakeSensitivity,
      // two-stage wake: on unless the setting says false; the fake engines (e2e: injected audio, a canned transcript) keep
      // the single stage unless a verifier is injected
      wakeTwoStage: s.wakeTwoStage !== false && (!this.#o.fakeEngines || this.#o.verifyWake !== undefined),
      clapSensitivity: s.clapSensitivity,
      inputDeviceId: this.#deviceFallback ? null : s.inputDeviceId,
      outputDeviceId: s.outputDeviceId,
      source: this.#o.fakeEngines ? 'inject' : 'mic',
      epoch: this.#epoch,
    });
  }

  async #apply(msg: Extract<VoiceRendererMessage, { type: 'voice_set' }>): Promise<void> {
    const prefs = this.#prefs!;
    const prevVoice = prefs.settings.voice;
    const prevShape = shapeKey(prefs.settings);
    const prevKokoro = `${prefs.settings.speech ?? 'piper'}/${prefs.settings.kokoroVoice ?? 'jarbas'}`;
    // the assistant's keys (setupDone, wakeModel, savedUserModel) stay: only what the message changes changes
    const next: VoicePrefs = {
      ...prefs,
      enabled: msg.enabled ?? prefs.enabled,
      muted: msg.muted ?? prefs.muted,
      settings: { ...prefs.settings, ...(msg.settings ?? {}) },
    };
    this.#prefs = next;
    // choosing a device (or the default) again leaves the "removed device" fallback
    if (msg.settings && 'inputDeviceId' in msg.settings) {
      this.#deviceFallback = false;
      this.#deviceFailures = 0;
    }
    try {
      await this.#store.save(next);
    } catch (e) {
      this.#o.log('voice: settings save failed', { error: errText(e) });
    }
    // Plan 3S-1: suspended for a restore meanwhile: the file is what counts now (reloadPrefs applies it)
    if (this.#closed || this.#suspended) return;
    this.#controller.setSpeakTyped(next.settings.speakTyped);
    // rate and pitch are start arguments of both engines
    const reshaped = shapeKey(next.settings) !== prevShape;
    if (next.settings.voice !== prevVoice || reshaped) await this.#piper.stop();
    // another Kokoro voice (or leaving Kokoro) stops the worker; the next sentence starts it with the new voice
    if (`${next.settings.speech ?? 'piper'}/${next.settings.kokoroVoice ?? 'jarbas'}` !== prevKokoro || (reshaped && !this.#kokoroDown)) {
      this.#kokoroDown = false;
      await this.#stopKokoro();
    }
    if (msg.restart) {
      this.#piperDown = false;
      this.#kokoroDown = false;
      this.#audioFailures = 0;
      this.#audioRetry?.();
      this.#audioRetry = undefined;
      this.#deviceRetry?.();
      this.#deviceRetry = undefined;
      this.#deviceFailures = 0;
      this.#problems.clear();
      this.#controller.engineError(undefined);
      // "reiniciar" tries the GPU build again (the next turn falls back again if CUDA still fails)
      this.#retryCuda();
      // …and the persistent engine again from scratch (syncWindow below restarts it)
      this.#serverKey = undefined;
      await this.#stopFast();
      await this.#refreshEngines();
      if (this.#closed) return;
      // the voice off: nothing is spawned (the next enable starts Piper on its first sentence)
      if (next.enabled) this.#piper.restart();
      else await this.#piper.stop();
      await this.#stopKokoro();
      this.#warmKokoro();
    }
    if (msg.muted !== undefined) this.#controller.setMuted(next.muted);
    if (msg.enabled !== undefined && msg.enabled !== prefs.enabled) this.#enable(next.enabled);
    else this.#syncWindow();
    this.#warmKokoro();
    this.#sendConfig();
    this.#emit();
  }

  async #refreshEngines(): Promise<void> {
    if (this.#o.fakeEngines) {
      this.#set = this.#o.fakeEngines;
      this.#checks = {};
      this.#engineErrors = {};
      // TEST ONLY (the gate's e2e): a real fast engine on the pinned files of the temporary data dir, verified as ever
      const specs = this.#o.specs.filter((s) => s.engine === 'tinyasr');
      if (this.#o.tinyAsr && !this.#set.tinyasr && specs.length > 0) {
        for (const s of specs) this.#checks[s.id] = await checkItem(this.#voiceDir, s, this.#cache);
        const files = tinyAsrFiles(this.#voiceDir, specs, this.#checks);
        if (files) this.#set = { ...this.#set, tinyasr: files };
      }
      return;
    }
    const r = await resolveEngines(this.#voiceDir, this.#o.specs, this.#cache, this.#o.kokoroWorker ? { kokoroWorker: this.#o.kokoroWorker } : {});
    const cudaWasReady = this.#cudaReady();
    this.#set = r.set;
    this.#checks = r.checks;
    // the GPU build became ready (downloaded again, or verified after a fix): the "transcrição em CPU" notice goes and
    // the next turn tries CUDA first again
    if (!cudaWasReady && this.#cudaReady()) this.#retryCuda();
    this.#engineErrors = r.errors;
    if (r.errors.whisper) this.#auditEngine('whisper', 'verify_failed');
    if (r.errors.piper) this.#auditEngine('piper', 'verify_failed');
    if (r.errors.tinyasr && this.#fast) this.#auditEngine('tinyasr', 'verify_failed');
    if (r.errors.kokoro && this.#settings.speech === 'kokoro') this.#auditEngine('kokoro', 'verify_failed');
  }

  #cudaReady(): boolean {
    return this.#o.specs.some((s) => s.role === 'whisper-cuda' && this.#checks[s.id] === 'ready');
  }

  /** Clears the CPU fallback (flag and `cpu_fallback` notice) and lets whisper try the CUDA build again. */
  #retryCuda(): void {
    this.#whisper.retryCuda();
    if (!this.#cpuFallback) return;
    this.#cpuFallback = false;
    this.#emit();
  }

  #engines(): { whisper: EngineState; piper: EngineState; kokoro: EngineState } {
    if (this.#o.fakeEngines) {
      const bad = this.#settings.speech === 'kokoro' && (this.#engineErrors.kokoro || this.#kokoroDown);
      const stt = !this.#fast ? 'ready' : this.#o.tinyAsr?.gaveUp ? 'error' : this.#sttReady() ? 'ready' : 'missing';
      return { whisper: stt, piper: 'ready', kokoro: bad ? 'error' : this.#set.kokoro ? 'ready' : 'missing' };
    }
    const e = engineStates({ checks: this.#checks, settings: this.#settings, downloading: new Set(this.#downloading.keys()), specs: this.#o.specs });
    // "ready" only when the verified set really holds what runs (a table without that engine is not ready)
    const whisper = e.whisper === 'ready' && !this.#sttReady() ? 'missing' : e.whisper;
    const sttError = this.#fast ? this.#engineErrors.tinyasr || this.#o.tinyAsr?.gaveUp : this.#engineErrors.whisper;
    const piper = e.piper === 'ready' && !(this.#set.piper && this.#set.voices[this.#settings.voice]) ? 'missing' : e.piper;
    // Kokoro: "ready" only when the verified set really holds it; an error only matters while it is the selected engine
    const kokoro = e.kokoro === 'ready' && !this.#set.kokoro ? 'missing' : e.kokoro;
    const kokoroSelected = this.#settings.speech === 'kokoro';
    return {
      whisper: sttError ? 'error' : whisper,
      piper: this.#engineErrors.piper ? 'error' : piper,
      kokoro: kokoroSelected && (this.#engineErrors.kokoro || this.#kokoroDown) ? 'error' : kokoro === 'error' && !kokoroSelected ? 'missing' : kokoro,
    };
  }

  /** An archive without a pinned tree digest (Linux/macOS until validated, ledger R6) is unavailable, never "Baixar". */
  #unverified(spec: VoiceItemSpec): boolean {
    return spec.kind !== 'file' && !isPinnedSha(spec.treeSha256);
  }

  #itemState(spec: VoiceItemSpec): VoiceItemState {
    const d = this.#downloading.get(spec.id);
    const check = this.#checks[spec.id];
    const state: VoiceItemState['state'] = this.#unverified(spec) || check === 'unverified' ? 'unavailable' : d ? 'downloading' : check === 'ready' ? 'ready' : check === 'mismatch' ? 'error' : 'missing';
    const item: VoiceItemState = { id: spec.id, engine: spec.engine, label: safeCut(spec.label, 120), bytes: spec.bytes, state, optional: !isRequired(spec, this.#settings) };
    if (d && spec.bytes > 0) item.progress = Math.min(1, d.received / spec.bytes);
    const error = this.#downloadErrors.get(spec.id);
    if (error !== undefined && state !== 'ready' && state !== 'downloading') item.error = error;
    return item;
  }

  async #download(id: string): Promise<void> {
    // only the fixed table, only after the user's click (this message), never an unverified archive
    const spec = this.#o.specs.find((s) => s.id === id);
    if (!spec || this.#downloading.has(id) || this.#o.fakeEngines || this.#unverified(spec)) return;
    const abort = new AbortController();
    const entry = { received: 0, abort };
    this.#downloading.set(id, entry);
    this.#auditEngine(spec.engine, 'download');
    this.#downloadErrors.delete(id);
    this.#emit();
    let lastEmit = 0;
    let downloaded = false;
    try {
      await downloadItem(spec, {
        fetch: this.#o.fetch,
        voiceDir: this.#voiceDir,
        signal: abort.signal,
        onProgress: (received) => {
          entry.received = received;
          const now = this.#clock.now();
          if (now - lastEmit >= PROGRESS_EMIT_MS) {
            lastEmit = now;
            this.#emit();
          }
        },
      });
      downloaded = true;
    } catch (e) {
      const code = e instanceof DownloadError ? e.code : 'io';
      if (code === 'hash' || code === 'size' || code === 'unverified') this.#auditEngine(spec.engine, 'verify_failed');
      // a code, never the message: the dialog shows its own fixed label (a cancelled download is no error)
      if (code !== 'aborted') this.#downloadErrors.set(id, code);
    } finally {
      this.#downloading.delete(id);
    }
    if (this.#closed) return;
    await this.#refreshEngines();
    // a fresh, verified copy of the GPU build (even over one that was already ready): try CUDA again
    if (downloaded && spec.role === 'whisper-cuda' && this.#cudaReady()) this.#retryCuda();
    this.#syncWindow();
    this.#warmKokoro();
    this.#emit();
  }

  /** The model of a live caption: the final's model while the persistent engine holds it, else CPU `tiny` (per-call CLI). */
  #partialModel(): GgmlModel {
    const m = this.#settings.whisperModel;
    return this.#server?.ready && this.#server.model === m ? m : 'tiny';
  }

  /**
   * Keeps the persistent engine in step with what the voice needs: running (for the final's model, the verified builds)
   * while the voice is on and usable, stopped otherwise. Idempotent: it restarts only when that need changes. A start
   * that fails leaves the per-call CLI in charge (the log line says so).
   */
  #syncServer(): void {
    this.#syncFast();
    const srv = this.#server;
    if (!srv) return;
    const model = this.#settings.whisperModel;
    const modelPath = this.#set.models[model];
    // with "Rápido" selected whisper is not kept loaded (nor in the graphics card's memory)
    const want = !this.#fast && !!this.#prefs?.enabled && !this.#closed && !this.#suspended && this.#sttReady() && modelPath !== undefined;
    const variants = this.#set.whisper.filter((v) => !(v.variant === 'cuda' && this.#whisper.cpuOnly));
    const key = want ? `${model}|${modelPath}|${variants.map((v) => v.command).join(',')}` : undefined;
    if (key === this.#serverKey) return;
    this.#serverKey = key;
    if (key === undefined || modelPath === undefined) {
      void srv.stop().catch(() => {});
      return;
    }
    void srv
      .start(variants, model, modelPath)
      .then((ok) => {
        if (this.#serverKey !== key || this.#closed) return;
        this.#o.log('voice: persistent whisper', { ok, model, variant: srv.variant ?? 'none' });
        this.#emit();
      })
      .catch((e) => this.#o.log('voice: persistent whisper failed', { error: errText(e) }));
  }

  /** The fast engine runs while the voice is on and it is the selected recognizer; idempotent. */
  #syncFast(): void {
    const engine = this.#o.tinyAsr;
    if (!engine) return;
    const files = this.#fast && !!this.#prefs?.enabled && !this.#closed && !this.#suspended ? this.#set.tinyasr : undefined;
    const key = files ? JSON.stringify(files) : undefined;
    if (key === this.#fastKey) return;
    this.#fastKey = key;
    if (!files) {
      void engine.stop().catch(() => {});
      return;
    }
    void engine
      .start(files)
      .then((ok) => {
        if (this.#fastKey !== key || this.#closed) return;
        this.#o.log('voice: fast engine', { ok });
        this.#emit();
      })
      .catch((e) => this.#o.log('voice: fast engine failed', { error: errText(e) }));
  }

  async #stopFast(): Promise<void> {
    this.#fastKey = undefined;
    await this.#o.tinyAsr?.stop().catch(() => {});
  }

  /** The fast engine's process started, died or was given up on: audited, and the state follows. */
  fastEngineEvent(action: VoiceEngineAction): void {
    if (this.#closed) return;
    this.#auditEngine('tinyasr', action);
    this.#emit();
  }

  /** The whisper model for the one fallback try: the configured one, else the best installed (never `tiny`). */
  #fallbackModel(): GgmlModel | undefined {
    if (this.#set.whisper.length === 0) return undefined;
    return [this.#settings.whisperModel, 'medium', 'small', 'base'].find((m): m is GgmlModel => this.#set.models[m as GgmlModel] !== undefined);
  }

  /** One decode on the fast engine, the known names spelled right. */
  async #fastDecode(pcm: Int16Array, stage: 'partial' | 'final', signal?: AbortSignal): Promise<TinyAsrOutcome> {
    const t0 = Date.now();
    const r = await this.#o.tinyAsr!.transcribe(pcm, {
      // newest first, like the whisper prompt
      context: tinyAsrContext([...this.#titles.values()].reverse()),
      timeoutMs: whisperTimeoutMs(pcm.length, stage),
      ...(signal ? { signal } : {}),
    });
    this.#o.log('voice: fast call', { stage, ok: r.ok, ms: Date.now() - t0, audioMs: Math.round(pcm.length / 16) });
    return r.ok ? { ok: true, text: correctNames(r.text) } : r;
  }

  /**
   * The port for "Rápido". A final with no text although the VAD heard speech (or a failed decode) gets one whisper try
   * when whisper is installed; otherwise the empty text takes the usual "não entendi" path. Never a guess.
   */
  async #transcribeFast(pcm: Int16Array, stage: 'partial' | 'final', signal: AbortSignal, info?: { speechMs: number; voiceMs: number; answering?: boolean }): Promise<string> {
    const r = await this.#fastDecode(pcm, stage, signal);
    // a short answer the engine could not read is heard once more with padding; only an answer replaces the first text
    if (info?.answering && info.voiceMs < SHORT_ANSWER_MAX_VOICE_MS && r.ok && !readsAsAnswer(r.text) && !signal.aborted) {
      const again = await this.#fastDecode(padForRetry(pcm), stage, signal);
      if (again.ok && secondHearingCounts(r.text, again.text)) return again.text;
    }
    if (r.ok && /[\p{L}\p{N}]/u.test(r.text)) return r.text;
    if (signal.aborted || (!r.ok && r.reason === 'aborted')) throw new Error('tinyasr: aborted');
    const model = stage === 'final' && (info?.voiceMs ?? 0) >= FALLBACK_MIN_VOICE_MS ? this.#fallbackModel() : undefined;
    if (model) {
      this.#turnModel = model;
      this.#auditEngine('tinyasr', 'fallback');
      return this.#transcribe(pcm, model, 'final', signal, info?.speechMs);
    }
    if (!r.ok) throw new Error(`tinyasr: ${r.reason}`);
    return r.text;
  }

  /** The wake check follows the selected recognizer (an injected verifier stays as it is). */
  #wakeVerifier(whisper: VerifyWake): VerifyWake {
    const fast = tinyAsrWakeVerifier({ transcribe: (pcm, signal) => this.#fastDecode(pcm, 'final', signal) });
    return (pcm, signal) => (this.#fast ? fast(pcm, signal) : whisper(pcm, signal));
  }

  /** A whisper port: the raw stdout, or a rejection (the controller turns it into its error code). */
  async #transcribe(pcm: Int16Array, model: GgmlModel, stage: 'partial' | 'final', signal: AbortSignal, speechMs?: number): Promise<string> {
    const r = await this.#whisper.transcribe(pcm, model, stage, signal, speechMs);
    if (!r.ok) throw new Error(`whisper: ${r.reason}`);
    // partials always run on the CPU build (WhisperEngine): only the final pass tells whether the GPU is in use
    if (stage === 'final' && r.cpu && !this.#cpuFallback) {
      this.#cpuFallback = true;
      this.#emit();
    }
    return r.text;
  }

  /** The send port: the dock records the line, then brain_say {origin:'voice'}; rejects when not delivered. */
  async #send(text: string, followUp: boolean): Promise<{ notice?: string; handled?: true } | undefined> {
    const ref = `voice:${++this.#refs}`;
    this.#o.bridge.send({ type: 'voice_utterance', ref, text: safeCut(text, VOICE_TEXT_MAX) });
    let r: BrainSayResult;
    try {
      r = await this.#o.bridge.sayVoice(text, { followUp });
    } catch (e) {
      const error = safeCut(sanitizeSpoken(errText(e)), 2000) || 'erro';
      this.#o.bridge.send({ type: 'voice_utterance_result', ref, ok: false, error });
      throw e;
    }
    // the router picked one of the user's routines and main ran it: the turn is taken (no brain answer will come)
    if (r?.routine !== undefined) {
      this.#o.bridge.send({ type: 'voice_utterance_result', ref, ok: true });
      return { handled: true };
    }
    const notice = r?.notice !== undefined ? safeCut(r.notice, 500) : undefined;
    this.#o.bridge.send({ type: 'voice_utterance_result', ref, ok: true, ...(notice !== undefined ? { notice } : {}) });
    return notice !== undefined ? { notice } : undefined;
  }

  /**
   * The speak port. Brain text is normalized and then loses the reserved lead-in of real request phrases ("Jarbas pede"
   * → "Jarbas diz", final fix wave I2); the controller's own phrases ('system') keep it.
   */
  #speak(text: string, source: SpeechSource): boolean {
    // no window, no player: nothing is synthesized, audited or queued (the controller treats the line as not spoken)
    if (!this.#windowOpen || this.#closed) return false;
    const n = normalizeForSpeech(text);
    const line = source === 'brain' ? unreserveLead(n.speak) : n.speak;
    if (line.length === 0) return false;
    // audited only when it can actually be spoken (Piper and the voice verified and present)
    if (this.#canSpeak()) this.#auditRecord('voice_spoken', { chars: line.length });
    this.#queue.enqueue(line);
    return true;
  }

  /**
   * Kokoro loads its model in the child (~3 s): start it when the voice is on and Kokoro is the selected, verified
   * engine, so the first sentence of a turn is not the one that pays for it.
   */
  #warmKokoro(): void {
    if (this.#closed || this.#suspended || !this.#prefs?.enabled || !this.#useKokoro()) return;
    void this.#startKokoro();
  }

  /**
   * Every Kokoro start is gated on re-verifying what is loaded into the process: the native addon (`kokoro-addon`) and its
   * JS wrapper (`kokoro-node`) against the table (size/hash, or tree digest, cached by file times), because the files sit
   * in the user's data dir. A mismatch takes Kokoro down (state `error`, audited) and Piper speaks. Without Kokoro items in
   * the table (fake engines in most tests) there is nothing to check.
   */
  async #startKokoro(): Promise<boolean> {
    if (!this.#kokoroVerified) {
      const specs = this.#o.specs.filter((s) => s.engine === 'kokoro' && (s.id === 'kokoro-addon' || s.id === 'kokoro-node'));
      for (const s of specs) {
        if ((await checkItem(this.#voiceDir, s, this.#cache)) === 'ready') continue;
        this.#engineErrors.kokoro = 'verify_failed';
        this.#kokoroDown = true;
        this.#auditEngine('kokoro', 'verify_failed');
        await this.#kokoro.stop();
        this.#emit();
        return false;
      }
      if (this.#closed || !this.#useKokoro()) return false;
      this.#kokoroVerified = true;
    }
    return this.#kokoro.ensure();
  }

  #stopKokoro(): Promise<void> {
    this.#kokoroVerified = false;
    return this.#kokoro.stop();
  }

  /** Kokoro is the selected engine and can speak now (verified, present, not given up). */
  #useKokoro(): boolean {
    return this.#settings.speech === 'kokoro' && !!this.#set.kokoro && !this.#kokoroDown;
  }

  /** Something can speak now: Kokoro (when selected and running) or else Piper with its voice. */
  #canSpeak(): boolean {
    return this.#useKokoro() || (!this.#piperDown && !!this.#set.piper && this.#set.voices[this.#settings.voice] !== undefined);
  }

  /**
   * The speech queue's synthesizer: Kokoro when selected and available; if it cannot start (missing, tampered, gave up)
   * or fails to take the sentence, Piper speaks it instead: the voice never goes silent for lack of Kokoro.
   */
  readonly #synth: Synth = async (sentence, signal) => {
    // a sentence cut, failed or silent was not heard: the controller must not take a card line as said. The cut is told
    // as it happens, never after: by then another line may be waiting.
    const cut = (): void => this.#controller.speechFailed();
    signal.addEventListener('abort', cut, { once: true });
    const before = this.#played;
    try {
      await this.#say(sentence, signal);
    } catch (e) {
      if (!signal.aborted) this.#controller.speechFailed();
      throw e;
    } finally {
      signal.removeEventListener('abort', cut);
    }
    if (!signal.aborted && this.#played === before) this.#controller.speechFailed();
  };

  readonly #say: Synth = async (sentence, signal) => {
    if (this.#useKokoro() && (await this.#startKokoro())) {
      try {
        return await this.#kokoro.synth(sentence, signal);
      } catch {
        // the worker died or never answered: THIS sentence goes to Piper, and Piper keeps the voice until Kokoro is restarted
        this.#kokoroDown = true;
        this.#kokoroVerified = false;
        this.#emit();
      }
    }
    return this.#piper.synth(sentence, signal);
  };

  /** "Ouvir" (Voz and the tutorial): the fixed sentence in the current voice, only when Piper and that voice are in place. */
  #previewVoice(): boolean {
    if (!this.#windowOpen || this.#closed || this.#suspended || !this.#canSpeak()) return false;
    this.#queue.enqueue(VOICE_PREVIEW_TEXT);
    return true;
  }

  #stopSpeaking(): void {
    this.#queue.clear();
    this.#piper.flush();
    this.#kokoro.flush();
    this.#o.audio.send({ type: 'stop_playback' });
    this.#setPlaying(false);
  }

  /** Raw Piper PCM → the hidden window's player (chunks within the IPC bound). */
  #play(pcm: Int16Array, sampleRate: number): void {
    if (this.#closed || !this.#windowOpen) return;
    this.#noteFirstAudio();
    this.#played++;
    const MAX = 48_000 * 20;
    const robot = this.#settings.speechRobot ?? 0;
    for (let i = 0; i < pcm.length; i += MAX) this.#o.audio.send({ type: 'play', pcm: pcm.subarray(i, i + MAX), sampleRate, ...(robot > 0 ? { robot } : {}) });
    const now = this.#clock.now();
    this.#playEndsAt = Math.max(now, this.#playEndsAt) + (pcm.length / sampleRate) * 1000;
    this.#setPlaying(true);
    this.#playTimer?.();
    this.#playTimer = this.#clock.setTimeout(() => {
      this.#playTimer = undefined;
      this.#setPlaying(false);
    }, this.#playEndsAt - now + PLAYBACK_GRACE_MS);
  }

  /** The first audio of a turn's answer reached the player: the stopwatch is read (numbers only) and cleared. */
  #noteFirstAudio(): void {
    if (!this.#latency.has('speech_end') || this.#latency.has('audio_first')) return;
    this.#latency.mark('audio_first');
    const s = this.#latency.summary();
    this.#latency.clear();
    // a stale stopwatch (a routine speaking long after a silent turn) is not a turn's latency
    if (s.totalMs !== undefined && s.totalMs < 120_000) this.#o.log('voice: latency', { ...s, persistent: this.#server?.ready === true });
  }

  #onPlayback(idle: boolean): void {
    if (!idle) return this.#setPlaying(true);
    // more of our audio is still in flight to the window: this idle is stale (the grace timer covers a lost chunk)
    if (this.#clock.now() < this.#playEndsAt - PLAYBACK_EARLY_MS) return;
    this.#setPlaying(false);
  }

  #setPlaying(on: boolean): void {
    if (!on) {
      this.#playTimer?.();
      this.#playTimer = undefined;
      this.#playEndsAt = 0;
    }
    if (this.#playing === on) return;
    this.#playing = on;
    this.#updateSpeaking();
  }

  #updateSpeaking(): void {
    const speaking = this.#queueBusy || this.#playing;
    if (speaking === this.#speaking) return;
    this.#speaking = speaking;
    this.#controller.speechBusy(speaking);
  }

  #onAudioError(code: Extract<AudioToMain, { type: 'error' }>['code']): void {
    if (code === 'device_lost') {
      this.#deviceRetry?.();
      this.#deviceRetry = undefined;
      // no device works (none plugged in, or the default fails too): stop retrying until "reiniciar"
      if (this.#deviceFailures >= DEVICE_RETRY_MAX) {
        this.#problem('device', DEVICE_GAVE_UP);
        return;
      }
      this.#deviceFailures++;
      this.#problem('device', 'dispositivo de áudio removido; tentando o padrão do sistema em 5 s');
      this.#deviceRetry = this.#clock.setTimeout(() => {
        this.#deviceRetry = undefined;
        if (this.#closed) return;
        this.#deviceFallback = true;
        this.#epoch++;
        this.#problem('device', undefined);
        this.#sendConfig();
      }, this.#o.deviceRetryMs ?? 5000);
      return;
    }
    if (code === 'model_failed') {
      this.#wake = 'error';
      this.#problem('models', 'modelos de voz não carregaram');
      return;
    }
    this.#problem(code === 'mic_denied' ? 'mic' : 'audio', code === 'mic_denied' ? 'microfone negado pelo sistema' : 'falha no áudio');
  }

  /** Sets (or clears) one of the service's problems; the first in PROBLEM_ORDER is the controller's engine error. */
  #problem(key: ProblemKey, text: string | undefined): void {
    if (text === undefined) this.#problems.delete(key);
    else this.#problems.set(key, text);
    const first = PROBLEM_ORDER.map((k) => this.#problems.get(k)).find((t) => t !== undefined);
    this.#controller.engineError(first);
    this.#emit();
  }

  #auditRecord(name: VoiceAuditName, detail: unknown): void {
    // a verified word wake (two-stage): the controller's `voice_wake` row gains the check's numbers (never the text)
    if (name === 'voice_wake' && this.#wakeMeta && typeof detail === 'object' && detail !== null) detail = { ...detail, ...this.#wakeMeta };
    this.#audit.record(name, detail);
  }

  #auditEngine(engine: 'whisper' | 'piper' | 'kokoro' | 'wake' | 'tinyasr', action: VoiceEngineAction): void {
    this.#auditRecord('voice_engine', { engine, action });
  }

  /** Plan 3B.1: the assistant's preferences (setupDone, the pin); a key set to undefined is removed. */
  async #savePrefs(patch: PrefsPatch): Promise<void> {
    const next: Record<string, unknown> = { ...(this.#prefs ?? DEFAULT_VOICE_PREFS) };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    // validated first: an invalid shape throws and changes nothing (in memory or on disk); in memory before the await,
    // like #apply, so a settings change landing meanwhile builds on it (the store serializes the writes)
    const parsed = VoicePrefs.safeParse(next);
    if (!parsed.success) throw new Error('preferências de voz inválidas');
    const prev = this.#prefs;
    this.#prefs = parsed.data;
    try {
      await this.#store.save(parsed.data);
    } catch (e) {
      // not written: memory goes back too (unless a later change already replaced it)
      if (this.#prefs === parsed.data) this.#prefs = prev;
      throw e;
    }
  }

  /** A clip can be captured now (spec 3B.1 §1): voice on, not muted, the window open, no turn, no audio problem. */
  #canRecord(): boolean {
    const p = this.#prefs;
    return (
      !!p?.enabled &&
      !p.muted &&
      this.#windowOpen &&
      !this.#closed &&
      !this.#capture &&
      this.#controller.snapshot.phase === 'sleeping' &&
      !this.#problems.has('audio') &&
      !this.#problems.has('mic') &&
      !this.#problems.has('device')
    );
  }

  /** The pinned user wake model, if any (Plan 3B.1 §3): the stored pin is what the loader checks the file against. */
  #userWake(): UserWake | undefined {
    const pin = this.#prefs?.wakeModel;
    return pin ? { file: userWakeFile(this.#o.dataDir), sha256: pin.sha256 } : undefined;
  }

  #emit(): void {
    if (!this.#prefs || this.#closed) return;
    const state = this.state;
    if (state.partialText !== undefined) this.#latency.mark('first_partial');
    const key = JSON.stringify(state);
    if (key === this.#lastEmitted) return;
    this.#status.write(state, this.#cpuFallback);
    // remembered only once delivered: a dropped state (no window yet, validation) is sent again next time
    if (this.#o.bridge.send({ type: 'voice_state', state })) {
      this.#lastEmitted = key;
      this.#notifyEmitted();
    }
  }

  /** Plan 3R: the start trigger's signal; a throwing callback never breaks the emit. */
  #notifyEmitted(): void {
    try {
      this.#o.onStateEmitted?.();
    } catch (e) {
      this.#o.log('voice: onStateEmitted failed', { error: errText(e) });
    }
  }
}
