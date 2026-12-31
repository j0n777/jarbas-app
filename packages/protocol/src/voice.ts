import { z } from 'zod';
import { ROUTINE_ACTIONS_MAX, RoutineCode, RoutineTriggerSource } from './routines';

/**
 * Who wrote a brain_say: typed in a client (default), transcribed from the microphone (Plan 3B), or transcribed from the
 * follow-up window that opens after Jarbas spoke (`voice_followup`: the channel marker tells the brain, which may then
 * stay silent). `voice_followup` carries every restriction of `voice`. `routine` (set by main's routine runner only, through
 * its own Bridge method): a text a routine sends. It is never confirmatory (the daemon refuses any `confirmo|recuso N`
 * from it) and the brain's silence token is never honored for it.
 */
export const BrainSayOrigin = z.enum(['typed', 'voice', 'voice_followup', 'routine', 'remote']);
export type BrainSayOrigin = z.infer<typeof BrainSayOrigin>;

export const VOICE_TEXT_MAX = 20_000;
export const VOICE_PARTIAL_MAX = 500;
export const VOICE_DETAIL_MAX = 500;

export const VoicePhase = z.enum(['off', 'sleeping', 'listening', 'thinking', 'speaking', 'error']);
export type VoicePhase = z.infer<typeof VoicePhase>;
/**
 * The island's mic icon: off, watching (energy/VAD/word only, nothing transcribed), listening (being transcribed) or
 * recording (Plan 3B.1: the voice assistant capturing one clip after the user's click on "Gravar").
 */
export const MicState = z.enum(['off', 'watching', 'listening', 'recording']);
export type MicState = z.infer<typeof MicState>;
export const EngineState = z.enum(['ready', 'missing', 'downloading', 'error']);
export type EngineState = z.infer<typeof EngineState>;
export const VoiceEngineName = z.enum(['whisper', 'piper', 'kokoro', 'wake', 'tinyasr']);
export type VoiceEngineName = z.infer<typeof VoiceEngineName>;
/** The final pass model (tiny is always the provisional one, never configurable). */
export const WhisperModel = z.enum(['base', 'small', 'medium']);
export type WhisperModel = z.infer<typeof WhisperModel>;
/** Any model a transcription may have used (tiny: the provisional pass). Audit only. */
export const TranscribeModel = z.enum(['tiny', 'base', 'small', 'medium', 'tinyasr']);
export type TranscribeModel = z.infer<typeof TranscribeModel>;
/** "Preciso" (whisper.cpp) or "Rápido" (TinyASR, CPU only). */
export const SttEngine = z.enum(['whisper', 'tinyasr']);
export type SttEngine = z.infer<typeof SttEngine>;
export const PiperVoice = z.enum(['pt_BR-faber-medium', 'pt_BR-edresson-low']);
export type PiperVoice = z.infer<typeof PiperVoice>;
/** The speech engine: Piper (default) or Kokoro-82M (natural voice, optional download; Piper stays the fallback). */
export const SpeechEngine = z.enum(['piper', 'kokoro']);
export type SpeechEngine = z.infer<typeof SpeechEngine>;
/**
 * The Kokoro voices offered (pt-BR): the `jarbas*` ones are fixed blends of two stock voicepacks (the desktop builds
 * them from the verified model files); the others are Kokoro's stock Brazilian voices.
 */
export const KokoroVoice = z.enum(['jarbas', 'jarbas_grave', 'jarbas_britanico', 'pm_alex', 'pm_santa', 'pf_dora']);
export type KokoroVoice = z.infer<typeof KokoroVoice>;
/** `lastError` of the voice controller (packages/voice `ControllerErrorCode`); the PT-BR text goes to `detail`. */
export const VoiceErrorCode = z.enum([
  'transcribe_failed',
  'transcribe_timeout',
  'send_failed',
  'speak_failed',
  'brain_stop_failed',
  'audio_stalled',
  'port_failed',
]);
export type VoiceErrorCode = z.infer<typeof VoiceErrorCode>;
/**
 * A standing condition of the voice service (spec §7) as a code; the renderer shows its own fixed PT-BR label
 * ("transcrição em CPU", "dispositivo de áudio removido", "microfone negado", "falha no áudio", "motores ausentes",
 * "nenhum dispositivo de áudio funcionou; use reiniciar", "o modelo da sua voz não conferiu: usando o modelo padrão").
 */
export const VoiceNotice = z.enum(['cpu_fallback', 'device_lost', 'mic_denied', 'audio_failed', 'engine_missing', 'device_gave_up', 'wake_user_invalid']);
export type VoiceNotice = z.infer<typeof VoiceNotice>;
/** Why the last download of an item failed (the desktop downloader's codes; a cancelled download is no error). */
export const VoiceDownloadErrorCode = z.enum(['scheme', 'host', 'redirects', 'status', 'size', 'hash', 'unverified', 'io']);
export type VoiceDownloadErrorCode = z.infer<typeof VoiceDownloadErrorCode>;

const deviceId = z.string().min(1).max(256);
const unit = z.number().min(0).max(1);

/** How the voice is shaped, whatever the engine: the speaking rate, the pitch (semitones) and the metallic effect (0..1). */
export const SPEECH_RATE = Object.freeze({ min: 0.7, max: 1.3, step: 0.05, default: 1 });
export const SPEECH_PITCH = Object.freeze({ min: -6, max: 6, step: 1, default: 0 });
export const SPEECH_ROBOT = Object.freeze({ min: 0, max: 1, step: 0.1, default: 0 });

/** The "Voz" dialog settings (spec §2). Nothing here touches autonomy, projects, rules, pairing or memory. */
export const VoiceSettings = z
  .object({
    wakeWord: z.boolean(),
    claps: z.boolean(),
    wakeSensitivity: unit,
    /** Two-stage word wake (a sensitive detector + a whisper check of the words). Absent = on; false = the single-stage detector. */
    wakeTwoStage: z.boolean().optional(),
    clapSensitivity: unit,
    inputDeviceId: deviceId.nullable(),
    outputDeviceId: deviceId.nullable(),
    whisperModel: WhisperModel,
    /** The speech recognition engine. Absent = whisper (settings written before TinyASR existed keep their engine). */
    sttEngine: SttEngine.optional(),
    voice: PiperVoice,
    /** Absent = piper (settings written before Kokoro existed stay valid). */
    speech: SpeechEngine.optional(),
    /** The Kokoro voice (absent = jarbas); used only with speech 'kokoro'. */
    kokoroVoice: KokoroVoice.optional(),
    /** Absent = the engine's own voice, untouched (SPEECH_*.default). */
    speechRate: z.number().min(SPEECH_RATE.min).max(SPEECH_RATE.max).optional(),
    speechPitch: z.number().int().min(SPEECH_PITCH.min).max(SPEECH_PITCH.max).optional(),
    speechRobot: unit.optional(),
    /** Speak the answers to typed messages too (default on). */
    speakTyped: z.boolean(),
  })
  .strict();
export type VoiceSettings = z.infer<typeof VoiceSettings>;

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = Object.freeze({
  wakeWord: true,
  claps: true,
  wakeSensitivity: 0.5,
  clapSensitivity: 0.5,
  inputDeviceId: null,
  outputDeviceId: null,
  whisperModel: 'small',
  voice: 'pt_BR-faber-medium',
  speakTyped: true,
}) as VoiceSettings;

export const VoiceItemId = z.string().regex(/^[a-z0-9-]{1,40}$/);
/**
 * An item's state: an engine state, or `unavailable` — an archive not yet validated on this platform (no pinned tree
 * digest: ledger R6). It never runs and is never offered for download ("indisponível nesta plataforma").
 */
export const VoiceItemStatus = z.enum(['ready', 'missing', 'downloading', 'error', 'unavailable']);
export type VoiceItemStatus = z.infer<typeof VoiceItemStatus>;
/** One downloadable file of the fixed engine table, as the "Voz" dialog lists it. */
export const VoiceItemState = z
  .object({
    id: VoiceItemId,
    engine: z.enum(['whisper', 'piper', 'kokoro', 'tinyasr']),
    label: z.string().max(120),
    bytes: z.number().int().nonnegative(),
    state: VoiceItemStatus,
    progress: unit.optional(),
    optional: z.boolean(),
    /** The last download of this item failed (cleared by the next download or once the item is ready). */
    error: VoiceDownloadErrorCode.optional(),
  })
  .strict();
export type VoiceItemState = z.infer<typeof VoiceItemState>;

export const VoiceDevice = z.object({ id: deviceId, label: z.string().max(200) }).strict();
export type VoiceDevice = z.infer<typeof VoiceDevice>;

/*
 * Plan 3B.1 — the voice onboarding (spec 3B.1 §1–§4). The state is codes, counters and enums only: no text, no path.
 */
const nat = z.number().int().nonnegative();
export const SetupStep = z.enum(['engines', 'mic', 'record', 'train', 'test']);
export type SetupStep = z.infer<typeof SetupStep>;
export const SetupPhase = z.enum(['idle', 'recording', 'training', 'verifying', 'done', 'error']);
export type SetupPhase = z.infer<typeof SetupPhase>;
/** `prepare`: setup.ps1 ("Preparar ambiente"); the others are run_pipeline.py's steps. */
export const SetupTrainStep = z.enum(['prepare', 'fetch', 'generate', 'train', 'evaluate', 'verify']);
export type SetupTrainStep = z.infer<typeof SetupTrainStep>;
export const SetupPhrase = z.enum(['Jarbas', 'ei Jarbas']);
export type SetupPhrase = z.infer<typeof SetupPhrase>;
export const SetupErrorCode = z.enum([
  'record_unavailable',
  'record_failed',
  'record_silent',
  'disk_failed',
  'too_few_clips',
  'retrain_unavailable',
  'env_missing',
  'env_failed',
  'train_failed',
  'train_timeout',
  'train_cancelled',
  'train_interrupted',
  'train_protocol',
  'verify_failed',
  'model_invalid',
]);
export type SetupErrorCode = z.infer<typeof SetupErrorCode>;
/** Clips (spec 3B.1 §2 ③): aim for 24, at least 16 to retrain, never more than 40 per session. */
export const SETUP_CLIP_TARGET = 24;
/** 12 (was 16): generate.py augments every user clip into train/val, so fewer recordings still go a long way. */
export const SETUP_CLIP_MIN = 12;
export const SETUP_CLIP_MAX = 40;
/** One clip: 2 s of 16 kHz PCM, after a 3-2-1 countdown. */
export const SETUP_RECORD_MS = 2000;
export const SETUP_COUNTDOWN = 3;
/** The variations suggested on screen (perto/longe, normal/rápido/baixo). */
export const SETUP_HINTS: readonly string[] = Object.freeze([
  'perto, voz normal',
  'perto, mais rápido',
  'perto, mais baixo',
  'a 1 metro, voz normal',
  'a 1 metro, mais rápido',
  'do outro lado da mesa, voz normal',
]);
/** What the clip number `index` (0-based) asks for: "Jarbas" and "ei Jarbas" alternate, each with every hint. */
export function setupPrompt(index: number): { phrase: SetupPhrase; hint: string } {
  const i = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0;
  return { phrase: i % 2 === 0 ? 'Jarbas' : 'ei Jarbas', hint: SETUP_HINTS[Math.floor(i / 2) % SETUP_HINTS.length]! };
}
export const VoiceSetupClip = z.object({ n: z.number().int().min(1).max(99), phrase: SetupPhrase }).strict();
export type VoiceSetupClip = z.infer<typeof VoiceSetupClip>;
/** The last retraining's numbers (synthetic test set) and whether the model was verified and activated. */
export const SetupResult = z
  .object({
    detection: z.number().min(0).max(1).nullable(),
    falsePerHour: z.number().min(0).max(10_000).nullable(),
    verified: z.boolean(),
    trainedAt: nat,
    clips: nat,
  })
  .strict();
export type SetupResult = z.infer<typeof SetupResult>;
export const VoiceSetupState = z
  .object({
    /** voice-settings.json has `setupDone` (the assistant no longer opens by itself). */
    setupDone: z.boolean(),
    step: SetupStep,
    phase: SetupPhase,
    /** 3-2-1 before a clip; absent otherwise. */
    countdown: z.number().int().min(1).max(SETUP_COUNTDOWN).optional(),
    clips: z.object({ count: nat.max(999), target: nat.max(999), min: nat.max(999), items: z.array(VoiceSetupClip).max(SETUP_CLIP_MAX) }).strict(),
    /** A recorded clip is waiting for "Manter" / "Regravar" (in memory only). */
    pending: z.boolean(),
    progress: z.object({ step: SetupTrainStep, pct: z.number().min(0).max(100) }).strict().optional(),
    lastError: SetupErrorCode.optional(),
    /** The training step that failed (with lastError train_failed / train_timeout / train_cancelled). */
    failedStep: SetupTrainStep.optional(),
    /** tools/wakeword/.venv exists (otherwise step ④ offers "Preparar ambiente"). */
    envReady: z.boolean(),
    /** tools/wakeword/run_pipeline.py exists in this installation (dev) and the recordings folder is allowed. */
    retrainAvailable: z.boolean(),
    /** A clip can be recorded now: voice on, not muted, the hidden window up, no turn. */
    recordReady: z.boolean(),
    modelKind: z.enum(['repo', 'user']),
    /** A verified user model that is not active ("Voltar ao modelo padrão" kept it): can be reactivated. */
    savedUserModel: z.boolean(),
    result: SetupResult.optional(),
    meterOn: z.boolean(),
    meter: z.object({ db: z.number().finite().min(-120).max(20) }).strict().optional(),
    /** Step ② (claps) and ⑤ (word and claps) checks since the step was opened. */
    checks: z.object({ clap: z.boolean(), word: z.boolean() }).strict(),
  })
  .strict();
export type VoiceSetupState = z.infer<typeof VoiceSetupState>;

/** `whisper` is the state of the SELECTED recognition engine (whisper.cpp or TinyASR). */
const Engines = z.object({ whisper: EngineState, piper: EngineState, kokoro: EngineState.optional(), wake: EngineState }).strict();

/** Push main→renderer `voice_state` (spec §5). Never travels through the daemon. */
export const VoiceState = z
  .object({
    phase: VoicePhase,
    mic: MicState,
    enabled: z.boolean(),
    muted: z.boolean(),
    heard: z.string().max(VOICE_TEXT_MAX).optional(),
    partial: z.string().max(VOICE_PARTIAL_MAX).optional(),
    /**
     * Voz-fluida: the live caption of the turn being spoken (same text as `partial`, the name the new UI reads). Present
     * from the first provisional transcription while the user speaks — and until the final text (`heard`) replaces it or
     * the turn is dropped; absent otherwise. Provisional: it may change wholesale from one state to the next.
     */
    partialText: z.string().max(VOICE_PARTIAL_MAX).optional(),
    /** Voz-fluida: the microphone level of the turn being captured, 0..1 (≈15 Hz, steps of 0.05); only while listening. */
    level: z.number().finite().min(0).max(1).optional(),
    engines: Engines,
    /** The first check of the engine files has not finished: `engines` says nothing yet (never "baixe os motores"). */
    checking: z.literal(true).optional(),
    detail: z.string().max(VOICE_DETAIL_MAX).optional(),
    /** Code of the last controller failure (cleared by the next wake). */
    lastError: VoiceErrorCode.optional(),
    /** A standing condition of the service (spec §7), as a code: the renderer shows a fixed label, never `detail`. */
    notice: VoiceNotice.optional(),
    settings: VoiceSettings,
    items: z.array(VoiceItemState).max(32),
    devices: z.object({ inputs: z.array(VoiceDevice).max(32), outputs: z.array(VoiceDevice).max(32) }).strict(),
    /** Plan 3B.1: the voice assistant (absent in a host without it). */
    setup: VoiceSetupState.optional(),
  })
  .strict();
export type VoiceState = z.infer<typeof VoiceState>;

/** `<dataDir>/voice/status.json`, written by the desktop for `pnpm console voice status`: codes only, never text. */
export const VoiceStatusFile = z
  .object({
    pid: z.number().int().positive(),
    updatedAt: z.number().int().nonnegative(),
    phase: VoicePhase,
    mic: MicState,
    enabled: z.boolean(),
    muted: z.boolean(),
    engines: Engines,
    cpuFallback: z.boolean(),
  })
  .strict();
export type VoiceStatusFile = z.infer<typeof VoiceStatusFile>;

/*
 * Renderer → main requests (spec §5, strict allowlist). Handled by the desktop's main process itself: they are NOT
 * daemon messages (ClientMessage never accepts them). Settings only: nothing here reaches autonomy, projects, rules,
 * pairing or memory.
 */
export const VoiceSetRequest = z
  .object({
    type: z.literal('voice_set'),
    enabled: z.boolean().optional(),
    muted: z.boolean().optional(),
    settings: VoiceSettings.partial().strict().optional(),
    restart: z.literal(true).optional(),
  })
  .strict()
  .refine((m) => m.enabled !== undefined || m.muted !== undefined || m.settings !== undefined || m.restart !== undefined, {
    message: 'empty voice_set',
  });
export type VoiceSetRequest = z.infer<typeof VoiceSetRequest>;
/** One item of the fixed engine table (spec §6): only after the user's click on "Baixar". */
export const VoiceDownloadRequest = z.object({ type: z.literal('voice_download'), item: VoiceItemId }).strict();
export type VoiceDownloadRequest = z.infer<typeof VoiceDownloadRequest>;
export const VoiceStopSpeakingRequest = z.object({ type: z.literal('voice_stop_speaking') }).strict();
export type VoiceStopSpeakingRequest = z.infer<typeof VoiceStopSpeakingRequest>;
export const VoiceSetupAction = z.enum([
  'open',
  'close',
  'record',
  'keep',
  'discard',
  'play',
  'delete',
  'delete_all',
  'meter',
  'train',
  'cancel',
  'prepare_env',
  'use_default_model',
  'use_user_model',
  'finish',
  /** The tutorial's "Ouvir o Jarbas": main speaks a fixed sentence in the current voice (never a text from the renderer). */
  'preview_voice',
]);
export type VoiceSetupAction = z.infer<typeof VoiceSetupAction>;
/**
 * One click in the voice assistant (spec 3B.1 §4): strict, and never a path, a duration or a command — every folder,
 * file and argv is main's. `step` only (and always) with `open`; `on` only (and always) with `meter`; `clip` always with
 * `delete`, optionally with `play` (absent = the clip waiting for "Manter"), never with anything else.
 */
export const VoiceSetupRequest = z
  .object({
    type: z.literal('voice_setup'),
    action: VoiceSetupAction,
    step: SetupStep.optional(),
    clip: z.number().int().min(1).max(99).optional(),
    on: z.boolean().optional(),
  })
  .strict()
  .refine(
    (m) =>
      (m.action === 'open') === (m.step !== undefined) &&
      (m.action === 'meter') === (m.on !== undefined) &&
      (m.action === 'delete' ? m.clip !== undefined : m.action === 'play' || m.clip === undefined),
    { message: 'invalid voice_setup' },
  );
export type VoiceSetupRequest = z.infer<typeof VoiceSetupRequest>;
export const VoiceRendererRequest = z.discriminatedUnion('type', [VoiceSetRequest, VoiceDownloadRequest, VoiceStopSpeakingRequest, VoiceSetupRequest]);
export type VoiceRendererRequest = z.infer<typeof VoiceRendererRequest>;

/*
 * `voice_event` (client → daemon, control only; ledger R1): the desktop reports a voice event and the daemon audits it
 * as `voice_<event>` with exactly this detail. Every detail is a strict object of enums and non-negative integers, so
 * no spoken or transcribed text can travel here by construction.
 */
const count = z.number().int().nonnegative();
const reqId = z.string().min(1).max(64);
export const VoiceEventName = z.enum(['wake', 'wake_reject', 'turn', 'spoken', 'engine', 'local_command', 'setup', 'routine']);
export type VoiceEventName = z.infer<typeof VoiceEventName>;
/** Local commands plus the controller's codes: confirm_refused (a malformed spoken confirmation), speech_dropped (deferred speech discarded). */
export const VoiceLocalCommand = z.enum(['parar', 'cancela', 'repete', 'ilha', 'abrir', 'confirm_refused', 'speech_dropped']);
export type VoiceLocalCommand = z.infer<typeof VoiceLocalCommand>;
/** `fallback`: whisper's CUDA build failed and the CPU build took over (not a crash of the engine). */
export const VoiceEngineAction = z.enum(['download', 'verify_failed', 'start', 'crash', 'gave_up', 'fallback']);
export type VoiceEngineAction = z.infer<typeof VoiceEngineAction>;

/** The assistant's audited actions (clicks and outcomes; play and meter are not audited). */
export const SetupAuditAction = z.enum([
  'open',
  'close',
  'record',
  'keep',
  'discard',
  'delete',
  'delete_all',
  'train',
  'cancel',
  'prepare_env',
  'use_default_model',
  'use_user_model',
  'finish',
  'trained',
  'train_failed',
  'env_ready',
  'env_failed',
  'model_invalid',
]);
export type SetupAuditAction = z.infer<typeof SetupAuditAction>;

/** How a voice turn ended: the end-of-phrase silence, the 20 s cap, or no voice at all after a wake. */
export const VoiceTurnEndReason = z.enum(['silence', 'max', 'idle']);
export type VoiceTurnEndReason = z.infer<typeof VoiceTurnEndReason>;
/** What came of it: a transcript, an empty one or a known hallucination (discarded), a timeout or a failed whisper. */
export const VoiceTurnOutcome = z.enum(['ok', 'empty', 'hallucination', 'timeout', 'error']);
export type VoiceTurnOutcome = z.infer<typeof VoiceTurnOutcome>;

/** The exact detail of each event (audited as `voice_<event>`). */
export const VOICE_EVENT_DETAIL = {
  /** Plan 3R: `claps: 3` for three claps (never a turn); `ignored` when no claps3 routine was enabled (a count only). */
  wake: z
    .object({
      by: z.enum(['word', 'clap']),
      claps: z.literal(3).optional(),
      ignored: z.literal(true).optional(),
      /** Two-stage word wake: the verification passed (always true on a row; a failed one is a `wake_reject`), its time (ms) and stage 1's score (percent). Numbers only, never the transcript. */
      verified: z.boolean().optional(),
      verifyMs: count.max(60_000).optional(),
      score: count.max(100).optional(),
    })
    .strict(),
  /** Two-stage word wake: a stage-1 candidate that stage 2 refused (counts only: never the text it heard). */
  wake_reject: z.union([
    z.object({ reason: z.enum(['no_match', 'timeout', 'error', 'busy']), verifyMs: count.max(60_000), score: count.max(100) }).strict(),
    /**
     * Lote B: one row per minute with the counts by reason (never the text): the checks that ran and were refused
     * (`no_match`, `timeout`, `error`), the ones that found another running (`busy`) and the candidates the gate stopped
     * before any whisper run (`gated_weak`: stage 1 scored low and the clip was long; `gated_backoff`: the pause after
     * repeated refusals). `verifyMs` is the sum of the checks' time; `maxScore` the highest stage-1 score seen (percent).
     */
    z
      .object({
        windowMs: count.max(3_600_000),
        no_match: count,
        timeout: count,
        error: count,
        busy: count,
        gated_weak: count,
        gated_backoff: count,
        verifyMs: count,
        maxScore: count.max(100),
      })
      .strict(),
  ]),
  /**
   * Hotfix voz-turno: the turn diagnostics (optional: an older desktop sends only chars/ms/model) — how it ended, the
   * voiced and total audio (ms), the outcome, the final pass's time (ms) and the provisional passes run. Enums and
   * counts only: never text, paths or audio.
   */
  turn: z
    .object({
      chars: count,
      ms: count,
      model: TranscribeModel,
      endReason: VoiceTurnEndReason.optional(),
      voiceMs: count.optional(),
      audioMs: count.optional(),
      outcome: VoiceTurnOutcome.optional(),
      whisperMs: count.optional(),
      partials: count.optional(),
      /** Two-stage wake: the command was in the wake check's transcript (said in one breath), so no listening turn ran. */
      oneBreath: z.literal(true).optional(),
      /** Lote B: the final pass came back empty or failed and the last provisional text (two words or more) was used. */
      fromPartial: z.literal(true).optional(),
    })
    .strict(),
  spoken: z.object({ chars: count }).strict(),
  engine: z.object({ engine: VoiceEngineName, action: VoiceEngineAction }).strict(),
  local_command: z.object({ command: VoiceLocalCommand }).strict(),
  setup: z.object({ step: SetupStep, action: SetupAuditAction, clips: count.max(999) }).strict(),
  /** Plan 3R: a routine ran (codes and counts: never its name, phrase or text). */
  routine: z
    .object({
      trigger: RoutineTriggerSource,
      actions: count.max(ROUTINE_ACTIONS_MAX),
      ok: z.boolean(),
      failedAt: count.max(ROUTINE_ACTIONS_MAX).optional(),
      code: RoutineCode.optional(),
    })
    .strict(),
} as const satisfies Record<VoiceEventName, z.ZodType>;
export type VoiceEventDetail = { [E in VoiceEventName]: z.infer<(typeof VOICE_EVENT_DETAIL)[E]> };

/**
 * One plain object schema (not a nested union): code that walks `ClientMessage.options` reads `.shape.type` of every
 * member. The refinement ties the detail to its event, so `{event:'wake', detail:{chars:1}}` is refused.
 */
export const VoiceEventMessage = z
  .object({
    type: z.literal('voice_event'),
    reqId,
    event: VoiceEventName,
    detail: z.union([
      VOICE_EVENT_DETAIL.wake,
      VOICE_EVENT_DETAIL.wake_reject,
      VOICE_EVENT_DETAIL.turn,
      VOICE_EVENT_DETAIL.spoken,
      VOICE_EVENT_DETAIL.engine,
      VOICE_EVENT_DETAIL.local_command,
      VOICE_EVENT_DETAIL.setup,
      VOICE_EVENT_DETAIL.routine,
    ]),
  })
  .strict()
  .refine((m) => VOICE_EVENT_DETAIL[m.event].safeParse(m.detail).success, { message: 'detail does not match the event', path: ['detail'] });
export type VoiceEventMessage = z.infer<typeof VoiceEventMessage>;
