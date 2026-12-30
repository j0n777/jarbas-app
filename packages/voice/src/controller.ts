import { SAMPLE_RATE, concatInt16 } from './audio';
import { type CardAnswer, type LocalCommand, localCommand, spokenCardAnswer, spokenConfirm, spokenBare, spokenConfirmText, spokenPermit } from './commands';
import { PHRASE_END_SILENCE_MS, PHRASE_MAX_MS, PHRASE_NO_VOICE_MS, type PhraseEvent, PhraseSegmenter } from './segmenter';
import { foldLookalike, foldText, safeCut, sanitizeSpoken } from './text';
import { stripLeadingWakeToken } from './wake-match';
import { NOT_UNDERSTOOD, type RequestAction, type VoiceCard, cardPhrase, expiredPhrase, requestPhrase, splitSentences } from './tts';
import { PARTIAL_MAX, WAKE_GREETINGS, WAKE_SPELLINGS, cleanTranscript, confirmBody, judgeTranscript, stripWakeWord } from './whisper-output';

/** Lote B: the longest one-breath command (wake word + request): 12 words and 6 s of audio (lead and trail included). */
export const ONE_BREATH_MAX_WORDS = 12;
export const ONE_BREATH_MAX_MS = 6_000;

/** Spec §3 (enforced by PhraseSegmenter from VAD frames and sample counts, never by a wall clock). */
export const END_OF_PHRASE_MS = PHRASE_END_SILENCE_MS;
export const MAX_TURN_MS = PHRASE_MAX_MS;
export const NO_VOICE_MS = PHRASE_NO_VOICE_MS;
/** The continuous-conversation window is a fresh segmenter turn: the same "no voice" limit. */
export const FOLLOW_UP_MS = PHRASE_NO_VOICE_MS;
/** Spec §2 eco-gate: while speaking and this long after, a wake must beat the output by ECHO_MARGIN_DB. */
export const ECHO_TAIL_MS = 300;
export const ECHO_MARGIN_DB = 12;
/** A line handed to `speak` that has not made the speech busy after this long no longer holds the follow-up window. */
export const SPEECH_START_MS = 2_000;
/** A bridge wait still open after this long gets one spoken reminder. */
export const WAIT_REMINDER_MS = 30_000;
/** How long after its limit a wait is forgotten when its end was never reported. */
export const WAIT_EXPIRY_GRACE_MS = 5_000;
const MAX_WAITS_ENDED = 100;
/**
 * A provisional pass every ~700 ms of turn audio after the voice started (samples, not wall time; voz-fluida: it was 1 s
 * on the CPU tiny model — the persistent GPU engine makes a faster, better live caption affordable). One at a time.
 */
export const PARTIAL_EVERY_SAMPLES = Math.round(SAMPLE_RATE * 0.7);
/**
 * A provisional pass hears at most the LAST this much audio (a sliding window): a long dictation does not make every
 * partial slower than the one before. The final pass always gets the whole phrase.
 */
export const PARTIAL_WINDOW_SAMPLES = 12 * SAMPLE_RATE;

/** The last `max` samples of `pcm` (all of it when shorter). */
export function tailWindow(pcm: Int16Array, max: number): Int16Array {
  return pcm.length <= max ? pcm : pcm.slice(pcm.length - max);
}
/** Turn audio kept in memory at most (30 s ≥ 8 s without voice + 20 s of phrase + the closing silence). */
export const MAX_TURN_SAMPLES = 30 * SAMPLE_RATE;
/** Spec §7: a whisper call is given 3× the audio length + 5 s… */
export const WHISPER_TIMEOUT_FACTOR = 3;
export const WHISPER_TIMEOUT_EXTRA_MS = 5_000;
/**
 * …and the final pass at least this long (hotfix voz-turno): on a short command 3× + 5 s is ~9 s, less than `medium`'s
 * first load on the GPU plus its run, and the turn ended in "não entendi, repete" with the answer on its way.
 */
export const WHISPER_FINAL_MIN_TIMEOUT_MS = 20_000;

/**
 * The one whisper budget, shared by the controller's own timer and main's child-process kill (whisper.ts): partials
 * 3× the audio + 5 s, the final max(3× the audio + 5 s, 20 s).
 */
export function whisperTimeoutMs(samples: number, stage: 'partial' | 'final'): number {
  const n = Number.isFinite(samples) && samples > 0 ? samples : 0;
  const ms = Math.ceil((WHISPER_TIMEOUT_FACTOR * n * 1000) / SAMPLE_RATE) + WHISPER_TIMEOUT_EXTRA_MS;
  return stage === 'final' ? Math.max(ms, WHISPER_FINAL_MIN_TIMEOUT_MS) : ms;
}
/** An open turn that receives no audio frame for this long is closed (the capture stalled; the mic must not stay "listening"). */
export const FRAME_STALL_MS = 3_000;
/** Lines that arrive while a turn is listening wait (Jarbas's voice must not be transcribed as the user's); at most this many. */
export const DEFERRED_SPEECH_MAX = 10;
/** Spoken when a confirm-like utterance is not the exact `confirmo|recuso <1–20>` form (it is never sent). */
export const CONFIRM_REFUSED_NOTICE = 'para confirmar diga confirmo e o número; pedidos destrutivos só pelo clique no botão do cartão';

/** A spoken answer to a card; the daemon decides what each form may release. */
export interface SpokenCardAnswer {
  number: number;
  yes: boolean;
  /** `bound`: a bare word right after that card's line. `only`: a bare word after a wake. `numbered` / `phrase`: with the number. */
  form: 'bound' | 'only' | 'numbered' | 'phrase';
}

/** Said when a bare word could mean more than one card, or one the user did not hear. */
export const CARD_NEEDS_NUMBER = 'diga autorizo ou recuso, o pedido e o número';
export const cardNotUnderstood = (n: number): string => `não entendi; o pedido ${n} continua no cartão`;

export type VoicePhaseName = 'off' | 'sleeping' | 'listening' | 'thinking' | 'speaking' | 'error';
export type MicMode = 'off' | 'watching' | 'listening';
export type WakeSource = 'word' | 'clap';
/** Who wrote a spoken line: the brain (untrusted text) or the voice itself (fixed phrases). */
export type SpeechSource = 'brain' | 'system';
export type ControllerAudit ='voice_wake' | 'voice_turn' | 'voice_local_command';
/** Error codes in `lastError` (the PT-BR text goes to `detail`). */
export type ControllerErrorCode =
  | 'transcribe_failed'
  | 'transcribe_timeout'
  | 'send_failed'
  | 'speak_failed'
  | 'brain_stop_failed'
  | 'audio_stalled'
  | 'port_failed';

export interface Clock {
  now(): number;
  /** Returns a cancel function. */
  setTimeout(fn: () => void, ms: number): () => void;
}

export interface WakeEvent {
  by: WakeSource;
  /** Level of the triggering sound at the microphone (dBFS; ClapEvent.peakDb for claps). */
  peakDb: number;
  /** Level of what Jarbas is playing right now (dBFS; -120 when silent). */
  outputDb: number;
}

/** What `onState` receives (the controller's part of `voice_state`, spec §5). */
export interface ControllerSnapshot {
  phase: VoicePhaseName;
  mic: MicMode;
  heard?: string;
  partial?: string;
  /** PT-BR text for the caption (send/transcription failure or an engine error). */
  detail?: string;
  /** Code of the last controller failure; cleared by the next wake. */
  lastError?: ControllerErrorCode;
}

type MaybeAsync<T> = T | PromiseLike<T>;

/**
 * Everything the controller does to the world. Any port may be async; a throw or a rejection never escapes the
 * controller: it becomes the `error` phase with a code (recovered on the next wake).
 */
export interface ControllerPorts {
  /**
   * The hidden window streams PCM to main only while this is on (spec §2: nothing leaves outside a turn). `false`
   * returned synchronously to `capture(true)`: there is no microphone to listen with (window closed) — no turn opens.
   */
  capture(on: boolean): MaybeAsync<void | boolean>;
  /**
   * Whisper `tiny` over the turn so far → raw stdout. `signal` aborts on timeout, when the turn ends, on mute and on
   * disable (the child should be killed then).
   */
  transcribePartial(pcm: Int16Array, signal: AbortSignal): MaybeAsync<string>;
  /**
   * Whisper with the configured model over the whole phrase → raw stdout. `signal`: timeout, mute, disable.
   * `info.answering`: a permission card or a confirmation waits for a spoken answer.
   * `info.voiceMs`: how much of it the VAD called voice (0: nothing). `info.speechMs`: the audio from the speech start to the end of the phrase (the leading wait excluded) — what
   * decides a command-length final.
   */
  transcribeFinal(pcm: Int16Array, signal: AbortSignal, info: { speechMs: number; voiceMs: number; answering?: boolean }): MaybeAsync<string>;
  /**
   * brain_say through the Bridge: origin 'voice', or 'voice_followup' when `info.followUp` (the turn was opened by the
   * follow-up window, after Jarbas spoke). Rejects when not delivered. `signal`: mute, disable.
   */
  send(text: string, signal: AbortSignal, info?: SendInfo): MaybeAsync<{ notice?: string; handled?: true } | undefined | void>;
  /**
   * Queues a line for Piper. `source`: 'brain' for text the brain authored (answers, notify_user) — the service
   * neutralizes the reserved request lead-in in it —, 'system' for the controller's own fixed phrases (requests,
   * expiries, notices, the daemon's confirmation notice). Returning `false` synchronously means nothing was queued (no
   * player, nothing speakable): the line counts as not spoken (no follow-up window, not remembered for "repete").
   */
  speak(text: string, source: SpeechSource): MaybeAsync<void | boolean>;
  /** A spoken answer to a permission card. Never a transcript: a number, yes or no, and the form. */
  answerCard?(answer: SpokenCardAnswer, signal: AbortSignal): MaybeAsync<{ notice?: string } | undefined | void>;
  /** Clears the speech queue and the playback now. */
  stopSpeaking(): MaybeAsync<void>;
  /** The USER asked for silence (the stop button, "parar", the open palm), not a barge-in: a running routine stops too. */
  onUserStop?(): void;
  brainStop(): MaybeAsync<void>;
  /** The short "online" chime (spec §2 step 4). */
  playSound(name: 'online'): MaybeAsync<void>;
  /** The main window to the front and focused (spec §2 step 4). */
  focusWindow(): MaybeAsync<void>;
  /** The island commands: put the windows away (`true`) or bring them back. Absent: a host without windows. */
  island?(collapse: boolean): MaybeAsync<void>;
  /** The clap detector's playback gate (Task 1). */
  setPlaybackActive(active: boolean): MaybeAsync<void>;
  /** Codes and counters only, never spoken or transcribed text. */
  audit(event: ControllerAudit, detail: Record<string, string | number | boolean>): MaybeAsync<void>;
  /**
   * Plan 3R: a final transcript as a routine phrase (RoutineService.matchPhrase). Synchronous by design: `true` means
   * the routine took it — the turn closes now without an echo, nothing goes to the brain and no follow-up window opens.
   * Absent (or false): the usual cascade (local command → spoken confirmation → brain). It runs BEFORE them (spec 3R §3).
   */
  routine?(text: string): boolean;
  onState(state: ControllerSnapshot): void;
}

/** The parts of PhraseSegmenter the controller drives (injectable so tests can script events). */
export interface SegmenterLike {
  /** `pre`: a word wake's pre-roll frame (PhraseSegmenter.push). */
  push(prob: number, samples?: number, pre?: boolean): PhraseEvent | undefined;
  reset(): void;
  /** Voiced audio of the turn so far (the `voice_turn` diagnostics; absent: reported as 0). */
  readonly voicedSamples?: number;
}

/** What the send port is told about the turn being sent. */
export interface SendInfo {
  /** The turn was opened by the follow-up window (not by a wake). */
  followUp: boolean;
}

/** How a turn ended and what came of it (`voice_turn` diagnostics: codes and numbers only). */
export type TurnEndReason = 'silence' | 'max' | 'idle';
export type TurnOutcome = 'ok' | 'empty' | 'hallucination' | 'timeout' | 'error';

export interface ControllerOptions {
  segmenter?: SegmenterLike;
}

interface Turn {
  id: number;
  followUp: boolean;
  /** Opened by a word wake (review r1): only such a turn carries the wake word — its pre-roll, and the strip. */
  byWord: boolean;
  /** A live (non pre-roll) frame arrived: a pre-roll frame after it is dropped. */
  live: boolean;
  startedAt: number;
  chunks: Int16Array[];
  samples: number;
  /** Turn sample offset where the next partial is due (-1 before the voice started). */
  nextPartialAt: number;
  partialInFlight: boolean;
  /** Provisional passes started in this turn. */
  partials: number;
  /** Lote B: the last provisional text with at least two words — the fallback when the final pass comes back empty. */
  lastPartial: string | undefined;
  /** Cancels (and aborts) the partial in flight when the turn ends. */
  cancelPartial: (() => void) | undefined;
  lastFrameAt: number;
  stall: (() => void) | undefined;
}

/** What a spoken line is: the answer to a voice turn, a brain request phrase, or anything else (notices, announcements). */
type SpeechKind = 'answer' | 'request' | 'card' | 'other';

/** `ms`: from the call to its outcome (clock time). */
type Outcome<T> = ({ ok: true; value: T } | { ok: false; reason: 'error' | 'timeout' | 'cancelled' }) & { ms: number };

/** The phrase whose final pass is running, with the numbers its `voice_turn` will carry. */
interface Transcribing {
  id: number;
  followUp: boolean;
  startedAt: number;
  endReason: TurnEndReason;
  voiceMs: number;
  audioMs: number;
  partials: number;
  byWord: boolean;
  lastPartial: string | undefined;
}

const CONFIRM_VERBS: readonly string[] = ['confirmo', 'recuso'];
/** Words skipped before the verb: every wake spelling and every greeting (review r1: "jarbas, jarvis, confirmo 3 …"). */
const CONFIRM_PREFIX: ReadonlySet<string> = new Set([...WAKE_SPELLINGS, ...WAKE_GREETINGS]);
const CONFIRM_SCAN_MAX = 200;

/**
 * First word (after any run of wake spellings and greetings — "jarbas", "ei jarbas", "ok", "jarbas jarvis") starts with
 * confirmo/recuso ("confirmo3" included, look-alike letters from other scripts included — foldLookalike, Task 14:
 * "cоnfirmo 3" with a Cyrillic "о" is refused locally like any malformed confirmation instead of reaching the brain as
 * conversation): a confirmation attempt, whatever follows.
 */
function looksLikeConfirm(text: string): boolean {
  const folded = foldText(sanitizeSpoken(safeCut(text, CONFIRM_SCAN_MAX)));
  const words: string[] = [];
  let cur = '';
  for (const raw of folded) {
    const ch = foldLookalike(raw);
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) cur += ch;
    else if (cur.length > 0) {
      words.push(cur);
      cur = '';
    }
  }
  if (cur.length > 0) words.push(cur);
  let i = 0;
  while (i < words.length && CONFIRM_PREFIX.has(words[i]!)) i++;
  const first = words[i];
  return first !== undefined && CONFIRM_VERBS.some((v) => first.startsWith(v));
}

const audioMs = (samples: number) => Math.ceil((samples / SAMPLE_RATE) * 1000);

/**
 * The voice state machine (spec §2–§4), pure: every side effect goes through `ports`, the eco-gate and the whisper
 * timeouts through `clock`, and the 1200/800 ms / 20 s / 8 s turn timing through the PhraseSegmenter (sample-driven).
 * Phases: off → sleeping ⇄ listening → thinking → speaking → (follow-up) listening → sleeping.
 */
export class VoiceController {
  readonly #ports: ControllerPorts;
  readonly #clock: Clock;
  readonly #seg: SegmenterLike;
  #enabled = false;
  #muted = false;
  #speakTyped = true;
  #seq = 0;
  #turn: Turn | undefined;
  /** Turn id whose final transcription is running. */
  #transcribing: Transcribing | undefined;
  /** Turn id whose brain_say is in flight. */
  #sending: number | undefined;
  /**
   * A voice turn was sent and the brain has not finished it: every final until the brain leaves `thinking` is spoken
   * as its answer (a `notify_user` mid-run included); the follow-up window waits for the brain to be idle.
   */
  #awaitingAnswer = false;
  /** Something of the awaited answer was spoken (the follow-up window opens only then). */
  #answerSpoken = false;
  /** The brain ran (or produced a final) since the voice turn was sent: an idle now really ends that turn. */
  #brainRan = false;
  #brainBusy = false;
  #speaking = false;
  /** A line was handed to `speak` and its playback has not ended yet (speechBusy(false) not seen since). */
  #speechPending = false;
  /** Clears `#speechPending` when the speech never went busy (SPEECH_START_MS). */
  #pendingTimer: (() => void) | undefined;
  #echoUntil = Number.NEGATIVE_INFINITY;
  #followUp = false;
  /**
   * The number of the request Jarbas announced in its LAST spoken line (undefined once anything else is spoken, the request ends,
   * or a bare yes consumed it). A bare "sim"/"não" in the follow-up window is bound to exactly this number.
   */
  #announced: number | undefined;
  /** `#announced` as it was when the current turn opened: a request announced while the user is already answering is not what they answer. */
  #turnAnnounced: number | undefined;
  /** The open permission cards, oldest first. */
  readonly #cards = new Map<string, VoiceCard>();
  /** Cards whose line was said (each is said once), and of those the ones whose line played to the end. */
  readonly #cardsSaid = new Set<string>();
  readonly #cardsHeard = new Set<string>();
  /** The card announced now: the next one waits for it to end. */
  #cardCurrent: string | undefined;
  /** The card whose line is the last thing handed to `speak` and has not finished playing. */
  #cardSounding: string | undefined;
  /** The card a bare word means: the one Jarbas's LAST spoken line was about, heard to the end. */
  #cardAnnounced: { id: string; number: number } | undefined;
  /** `#cardAnnounced` as it was when the current turn opened. */
  #turnCard: { id: string; number: number } | undefined;
  /** A wake is cutting the speech: no card line may slip in before its turn opens. */
  #holdCards = false;
  /** The last reply and who wrote it ("repete" speaks it again with the same source). */
  #lastReply: { text: string; source: SpeechSource } | undefined;
  #heard: string | undefined;
  #partial: string | undefined;
  #error: { code: ControllerErrorCode; detail?: string } | undefined;
  #engineDetail: string | undefined;
  /** Speech held back while a turn listens; `answer` (the reply to a voice turn) is dropped by mute. */
  readonly #deferred: { text: string; source: SpeechSource; kind: SpeechKind }[] = [];
  /** A voice turn was muted/disabled while its answer was pending: that answer is not spoken. */
  #dropNextAnswer = false;
  /** The open bridge waits of a spoken turn (id → cancel of its expiry timer), and the ids that already ended. */
  readonly #waits = new Map<string, () => void>();
  readonly #waitsEnded = new Set<string>();
  /** The start phrase held because something else was being said: spoken when that ends, if the wait is still open. */
  #waitLine: string | undefined;
  /** The waiting phrase is the last line handed to `speak` and may still be sounding (so an end may cut it). */
  #waitSounding = false;
  #waitReminder: (() => void) | undefined;
  /** Cancel functions of the port calls in flight (cleared on disable/mute). */
  readonly #inflight = new Set<() => void>();
  #last = '';

  constructor(ports: ControllerPorts, clock: Clock, o: ControllerOptions = {}) {
    this.#ports = ports;
    this.#clock = clock;
    this.#seg = o.segmenter ?? new PhraseSegmenter();
  }

  get snapshot(): ControllerSnapshot {
    const phase: VoicePhaseName = !this.#enabled
      ? 'off'
      : this.#turn
        ? 'listening'
        : this.#speaking
          ? 'speaking'
          : this.#transcribing || this.#sending !== undefined || this.#awaitingAnswer
            ? 'thinking'
            : this.#error || this.#engineDetail !== undefined
              ? 'error'
              : 'sleeping';
    const mic: MicMode = !this.#enabled || this.#muted ? 'off' : this.#turn ? 'listening' : 'watching';
    const s: ControllerSnapshot = { phase, mic };
    if (!this.#enabled) return s;
    if (this.#heard !== undefined) s.heard = this.#heard;
    if (this.#partial !== undefined) s.partial = this.#partial;
    const detail = this.#error?.detail ?? this.#engineDetail;
    if (detail !== undefined) s.detail = detail;
    if (this.#error) s.lastError = this.#error.code;
    return s;
  }

  // ── settings ──────────────────────────────────────────────────────────────

  enable(on: boolean): void {
    if (on === this.#enabled) return;
    if (!on) {
      this.#stopAll(true);
      this.#heard = undefined;
      this.#error = undefined;
    }
    this.#enabled = on;
    this.#emit();
  }

  /** Mute from any state stops everything (turn, transcriptions, speech) and clears the buffers. */
  setMuted(m: boolean): void {
    if (m === this.#muted) return;
    this.#muted = m;
    if (m && this.#enabled) this.#stopAll(false);
    this.#emit();
  }

  setSpeakTyped(on: boolean): void {
    this.#speakTyped = on;
  }

  // ── audio side ───────────────────────────────────────────────────────────

  /** A wake word or a double clap. True when it opened a turn. */
  wake(e: WakeEvent): boolean {
    // while the final pass runs (bounded by its timeout) the phrase is not dropped for a new wake;
    // while the brain answers, a wake is welcome ("cancela", a correction)
    if (!this.#enabled || this.#muted || this.#turn || this.#transcribing) return false;
    const echo = this.#speaking || this.#clock.now() < this.#echoUntil;
    if (echo && !(e.peakDb >= e.outputDb + ECHO_MARGIN_DB)) return false;
    this.#holdCards = true;
    if (this.#speaking) {
      // barge-in: stop now; the follow-up of the interrupted answer is replaced by this turn
      this.#followUp = false;
      this.#cardSounding = undefined;
      this.#fire('port_failed', () => this.#ports.stopSpeaking());
    }
    this.#error = undefined;
    this.#fire('port_failed', () => this.#ports.audit('voice_wake', { by: e.by }));
    this.#fire('port_failed', () => this.#ports.playSound('online'));
    this.#fire('port_failed', () => this.#ports.focusWindow());
    this.#holdCards = false;
    this.#openTurn(false, e.by === 'word');
    return this.#turn !== undefined;
  }

  /**
   * A verified word wake whose candidate held the WHOLE utterance ("Jarbas, quantas sessões eu tenho abertas?" said in one
   * breath, checked after the user stopped): when the transcript starts with the wake word and real words follow it, they
   * are the command — delivered like a finished turn's (heard, `voice_turn` with `oneBreath`, routines, local commands,
   * the brain) with no listening turn. False (nothing done, the caller opens a normal turn) for anything else: the wake
   * word alone, text that does not start with it ("Jamais apague…"), a refused wake (echo, a turn open).
   */
  wakeUtterance(e: WakeEvent, raw: string, d: { audioMs: number; whisperMs: number }): boolean {
    if (!this.#enabled || this.#muted || this.#turn || this.#transcribing) return false;
    const echo = this.#speaking || this.#clock.now() < this.#echoUntil;
    if (echo && !(e.peakDb >= e.outputDb + ECHO_MARGIN_DB)) return false;
    const judged = typeof raw === 'string' ? judgeTranscript(raw) : ({ outcome: 'empty' } as const);
    if (judged.outcome !== 'ok') return false;
    // the text must START with the wake word (its first word passes the stage-2 matcher; "Jamais…" does not): else not an utterance
    const text = stripLeadingWakeToken(judged.text);
    if (text === undefined || (text.match(/\p{L}/gu) ?? []).length < 2) return false;
    // lote B: a one-breath command is short. Longer speech after the wake word (a video line, other people talking) needs a
    // pause — a normal turn, where the listening window and the pre-roll decide — so it can never become a command by itself.
    if (d.audioMs > ONE_BREATH_MAX_MS || (text.match(/[\p{L}\p{N}]+/gu) ?? []).length > ONE_BREATH_MAX_WORDS) return false;
    this.#holdCards = true;
    if (this.#speaking) {
      this.#followUp = false;
      this.#cardSounding = undefined;
      this.#fire('port_failed', () => this.#ports.stopSpeaking());
    }
    this.#error = undefined;
    this.#fire('port_failed', () => this.#ports.audit('voice_wake', { by: e.by }));
    this.#fire('port_failed', () => this.#ports.focusWindow());
    this.#partial = undefined;
    this.#submit(++this.#seq, judged.text, text, true, false, () =>
      this.#auditTurn({ chars: text.length, ms: d.whisperMs, endReason: 'silence', voiceMs: d.audioMs, audioMs: d.audioMs, outcome: 'ok', whisperMs: d.whisperMs, partials: 0, oneBreath: true }),
    );
    this.#holdCards = false;
    this.#emit();
    return true;
  }

  /**
   * One VAD frame of turn audio: its PCM and Silero's speech probability. Ignored outside a turn. `pre` (fix voz-real):
   * a word wake's pre-roll (the audio from the wake word on, before the turn opened) — part of the phrase's audio; the
   * segmenter decides whether its voice is the phrase or only the wake word. Review r1: a pre-roll frame counts only at
   * the head of a turn a word wake opened — for a clap's or a follow-up's turn, or after a live frame, it is dropped.
   */
  frame(pcm: Int16Array, prob: number, pre = false): void {
    const t = this.#turn;
    if (!t || pcm.length === 0) return;
    if (pre && (!t.byWord || t.live)) return;
    if (!pre) t.live = true;
    this.#armStall(t);
    const room = MAX_TURN_SAMPLES - t.samples;
    if (room > 0) {
      const part = pcm.length > room ? pcm.slice(0, room) : pcm.slice();
      t.chunks.push(part);
      t.samples += part.length;
    }
    const ev = this.#seg.push(prob, pcm.length, pre);
    if (ev?.kind === 'idle') {
      // a wake that heard no voice (a lapsing follow-up window is the normal end of a conversation: not audited)
      if (!t.followUp) {
        this.#auditTurn({ chars: 0, ms: this.#clock.now() - t.startedAt, endReason: 'idle', voiceMs: 0, audioMs: audioMs(t.samples), outcome: 'empty', whisperMs: 0, partials: t.partials });
      }
      return this.#endTurn(t);
    }
    if (ev?.kind === 'phrase') return this.#closePhrase(t, ev.reason, ev.start);
    if (ev?.kind === 'voice') t.nextPartialAt = ev.start + PARTIAL_EVERY_SAMPLES;
    if (t.nextPartialAt >= 0 && t.samples >= t.nextPartialAt && !t.partialInFlight) this.#runPartial(t);
  }

  // ── speech side ──────────────────────────────────────────────────────────

  /** The speech queue / playback became busy or idle. */
  speechBusy(busy: boolean): void {
    if (busy === this.#speaking) return;
    this.#speaking = busy;
    this.#fire('port_failed', () => this.#ports.setPlaybackActive(busy));
    this.#cancelPendingTimer();
    if (!busy) {
      this.#waitSounding = false;
      this.#speechPending = false;
      this.#echoUntil = this.#clock.now() + ECHO_TAIL_MS;
      const card = this.#cardSounding === undefined ? undefined : this.#cards.get(this.#cardSounding);
      this.#cardSounding = undefined;
      if (card) {
        // its line played to the end: the window opens and a bare word means this card
        this.#cardsHeard.add(card.id);
        this.#cardAnnounced = { id: card.id, number: card.number };
        this.#followUp = true;
      }
      if (this.#followUp) {
        this.#followUp = false;
        // never over a final pass in flight: that phrase's own outcome decides what comes next
        if (this.#enabled && !this.#muted && !this.#turn && !this.#transcribing) this.#openTurn(true, false);
      }
      const line = this.#waitLine;
      this.#waitLine = undefined;
      // the start phrase that had to wait for another line (never into a turn the follow-up window just opened)
      if (line !== undefined) this.#sayWaiting(line);
    }
    this.#emit();
  }

  // ── bridge waits ──────────────────────────────────────────────────────────

  /**
   * The brain sent something to another agent and waits for the answer. Only a spoken turn hears about it: `phrase` once
   * (after whatever is being said, never over it) and `reminder` once, WAIT_REMINDER_MS later. Both are fixed words of
   * ours, never anything from the message, the reply or the profile. A second wait while one is open adds no speech.
   */
  waitStarted(id: string, phrase: string, reminder: string, limitMs: number): void {
    if (!this.#enabled || this.#muted || !this.#awaitingAnswer || this.#waits.has(id) || this.#waitsEnded.has(id)) return;
    const first = this.#waits.size === 0;
    this.#waits.set(
      id,
      this.#clock.setTimeout(() => this.waitEnded(id), Math.max(0, limitMs) + WAIT_EXPIRY_GRACE_MS),
    );
    if (!first) return;
    this.#waitReminder = this.#clock.setTimeout(() => {
      this.#waitReminder = undefined;
      this.#waitLine = undefined;
      // only into silence: while something else is said (or a turn listens) the reminder is simply skipped
      if (this.#awaitingAnswer && !this.#speaking && !this.#speechPending) this.#sayWaiting(reminder);
    }, WAIT_REMINDER_MS);
    if (this.#speaking || this.#speechPending) this.#waitLine = phrase;
    else this.#sayWaiting(phrase);
    this.#emit();
  }

  /** The wait is over, however it ended: nothing more is said about it, and our phrase stops if it is still sounding. */
  waitEnded(id: string): void {
    this.#waitsEnded.add(id);
    if (this.#waitsEnded.size > MAX_WAITS_ENDED) this.#waitsEnded.delete(this.#waitsEnded.values().next().value as string);
    const expiry = this.#waits.get(id);
    if (!expiry) return;
    expiry();
    this.#waits.delete(id);
    if (this.#waits.size > 0) return;
    const sounding = this.#waitSounding;
    this.#dropWaitSpeech();
    if (sounding) {
      this.#speechPending = false;
      this.#cancelPendingTimer();
      this.#fire('port_failed', () => this.#ports.stopSpeaking());
    }
    this.#emit();
  }

  /** The daemon is gone: every wait is over, and its ids may be used again. */
  waitsCleared(): void {
    for (const id of [...this.#waits.keys()]) this.waitEnded(id);
    this.#waitsEnded.clear();
  }

  /** Into an open turn nothing is said, now or later (a deferred line could outlive the wait). */
  #sayWaiting(line: string): void {
    if (!this.#enabled || this.#muted || this.#turn || this.#transcribing || this.#waits.size === 0) return;
    this.#waitSounding = this.#say(line, 'system');
  }

  #dropWaitSpeech(): void {
    this.#waitLine = undefined;
    this.#waitSounding = false;
    this.#waitReminder?.();
    this.#waitReminder = undefined;
  }

  /** The stop button (or "parar"): speech stops and the follow-up window is cancelled. */
  stopSpeaking(): void {
    this.#followUp = false;
    this.#cardSounding = undefined;
    // "parar" also means: no reminder about the wait
    this.#dropWaitSpeech();
    // what was said so far of a pending answer opens no window when the brain finishes
    this.#answerSpoken = false;
    this.#fire('port_failed', () => this.#ports.stopSpeaking());
    this.#fire('port_failed', () => this.#ports.onUserStop?.());
  }

  /**
   * Vision (open palm = "calar"): what the stop button does, plus dropping an open listening turn (its audio is discarded,
   * nothing is transcribed or sent). Touches no answer in flight and no request; a running routine stops, as with the button.
   */
  hush(): void {
    this.stopSpeaking();
    if (this.#turn) this.#endTurn(this.#turn);
  }

  // ── brain side ───────────────────────────────────────────────────────────

  brainStatus(s: 'idle' | 'thinking' | 'stopped' | 'error'): void {
    const wasBusy = this.#brainBusy;
    this.#brainBusy = s === 'thinking';
    // the brain is working again: a "não enviado" from the time it could not start no longer stands
    if (this.#brainBusy && this.#error?.code === 'send_failed') this.#error = undefined;
    if (this.#brainBusy && this.#awaitingAnswer) this.#brainRan = true;
    if (wasBusy && !this.#brainBusy) {
      // the muted turn's brain run is over: later finals are not its answer
      this.#dropNextAnswer = false;
      // the brain finished (or failed) our spoken turn; a brain_say still in flight finishes it when it resolves
      if (this.#awaitingAnswer && this.#sending === undefined) this.#finishAnswer();
    }
    if (this.#awaitingAnswer && (s === 'error' || s === 'stopped')) {
      // the brain failed or was stopped without ever reporting `thinking` for our turn: that run is over too (a
      // brain_say still in flight finishes it when it resolves)
      this.#brainRan = true;
      if (this.#sending === undefined) this.#finishAnswer();
    }
    this.#emit();
  }

  /**
   * A `brain_message final:true`. Spoken when it belongs to a voice turn (every final until the brain is idle, a
   * `notify_user` mid-run included; the follow-up window opens once the brain is idle and the playback is over), when it
   * arrives with the brain idle (`notify_user`), or for typed turns with "falar respostas do teclado".
   * `alreadySpoken`: the leading characters of `text` that were already delivered sentence by sentence while the brain was
   * still writing (`brainNarration`): only the rest is spoken now, and "repete" still repeats the whole answer.
   */
  brainFinal(text: string, alreadySpoken = 0): void {
    if (!this.#enabled) return;
    const fromVoice = this.#awaitingAnswer;
    if (!fromVoice && this.#dropNextAnswer && this.#brainBusy) {
      // mute = silence: the answer to the muted voice turn is not spoken, even with "falar respostas do teclado"
      this.#dropNextAnswer = false;
      return;
    }
    const unsolicited = !this.#brainBusy && !fromVoice;
    if (!fromVoice && !unsolicited && !this.#speakTyped) return;
    const skip = fromVoice && Number.isInteger(alreadySpoken) && alreadySpoken > 0 && alreadySpoken <= text.length ? alreadySpoken : 0;
    const spoken = this.#reply(skip > 0 ? text.slice(skip) : text, 'brain', fromVoice ? 'answer' : 'other');
    if (skip > 0) this.#lastReply = { text, source: 'brain' };
    if (fromVoice) {
      if (spoken) this.#answerSpoken = true;
      if (!this.#brainBusy) {
        // a final with the brain not running: its run is over (or never reported); it closes the turn now, or when
        // the brain_say in flight resolves
        this.#brainRan = true;
        if (this.#sending === undefined) this.#finishAnswer();
      }
    }
    this.#emit();
  }

  /**
   * A `brain_message final:false` of a voice turn: a whole intermediate block (narration before a tool call), spoken as
   * soon as it arrives — sentence by sentence through the speech queue — instead of waiting for the turn's final answer
   * (voz-fluida). It is also what a `streamed` sentence of the answer being written is (spoken the moment its sentence is
   * complete; `brainFinal` then skips what was delivered this way). Held while a turn listens, dropped by mute,
   * like any answer. It is not remembered for "repete" (that stays the final answer). Ignored when no voice turn awaits
   * an answer (typed turns, routines) — their narration was never spoken.
   */
  brainNarration(text: string): void {
    if (!this.#enabled || !this.#awaitingAnswer) return;
    if (this.#say(text, 'brain', 'answer')) this.#answerSpoken = true;
    this.#emit();
  }

  /**
   * The answer to a spoken turn was the silence marker (the speech was not for Jarbas): nothing is spoken and no
   * follow-up window opens; the turn ends like any answered one and the mic goes back to watching. Not a spoken turn's
   * answer (typed text, nothing awaited): ignored. Even when a line of the turn was already spoken (a notify_user),
   * no follow-up window opens afterwards.
   */
  brainSilent(): void {
    if (!this.#enabled || !this.#awaitingAnswer) return;
    // a line already spoken in this turn (a notify_user) must not open the window after a silent final answer: the
    // turn ends back at watching, regardless of what was said before
    this.#answerSpoken = false;
    this.#followUp = false;
    if (!this.#brainBusy) {
      this.#brainRan = true;
      if (this.#sending === undefined) this.#finishAnswer();
    }
    this.#emit();
  }

  /**
   * Brain text always spoken (notify_user and the like; a routine's line too); never opens the follow-up window. Held
   * while a turn is open (never spoken into the mic). False: disabled, nothing speakable, or dropped/not queued.
   */
  announce(text: string): boolean {
    return this.#enabled && this.#say(text, 'brain');
  }

  /** A new brain_request, as its short phrase (a request with risk: click or typed only). */
  request(r: { number?: number; action: RequestAction; risk?: unknown; reviewOnly?: boolean }, sessionTitle?: string): void {
    if (!this.#enabled) return;
    const said = this.#say(requestPhrase(r, sessionTitle), 'system', 'request');
    // only a request that can be confirmed by voice (no risk) and has a number is something a bare yes may mean
    this.#announced = said && r.risk === undefined && r.reviewOnly !== true && typeof r.number === 'number' ? r.number : undefined;
  }

  /** A brain_request ended some other way (answered, cancelled): a bare yes no longer means it. */
  resolved(number?: number): void {
    if (number !== undefined && this.#announced === number) this.#announced = undefined;
  }

  /** A brain_request resolved by timeout. */
  expired(number?: number): void {
    this.resolved(number);
    if (this.#enabled) this.#say(expiredPhrase(number), 'system');
  }

  // ── permission cards ─────────────────────────────────────────────────────

  /**
   * The engine could not say all of what it was handed (it failed, died, timed out or was cut): a card line that was
   * sounding does not count as heard.
   */
  speechFailed(): void {
    this.#cardSounding = undefined;
  }

  /** A session's request the daemon could not decide: announced when nothing else is going on, one card at a time. */
  cardOpened(card: VoiceCard): void {
    this.#cards.set(card.id, card);
    this.#emit();
  }

  /** The card ended, however it did. A line not said yet is dropped; one still sounding is cut. */
  cardClosed(id: string): void {
    if (!this.#cards.delete(id)) return;
    this.#cardsSaid.delete(id);
    this.#cardsHeard.delete(id);
    if (this.#cardCurrent === id) this.#cardCurrent = undefined;
    if (this.#cardAnnounced?.id === id) this.#cardAnnounced = undefined;
    if (this.#cardSounding === id) {
      this.#cardSounding = undefined;
      this.#speechPending = false;
      this.#cancelPendingTimer();
      this.#fire('port_failed', () => this.#ports.stopSpeaking());
    }
    this.#emit();
  }

  /** The daemon is gone: no card can be answered any more. */
  cardsCleared(): void {
    for (const id of [...this.#cards.keys()]) this.cardClosed(id);
  }

  #announceCard(): void {
    if (!this.#enabled || this.#muted || this.#holdCards || this.#cards.size === 0 || this.#cardCurrent !== undefined) return;
    if (this.#turn || this.#transcribing || this.#sending !== undefined || this.#speaking || this.#speechPending || this.#followUp) return;
    const card = [...this.#cards.values()].find((c) => !this.#cardsSaid.has(c.id));
    if (!card) return;
    this.#cardsSaid.add(card.id);
    this.#cardCurrent = card.id;
    this.#cardSounding = card.id;
    if (!this.#say(cardPhrase(card), 'system', 'card')) this.#cardSounding = undefined;
  }

  /**
   * A transcript as an answer to a card. True: it was taken (sent to the daemon as a card answer, or answered here) and
   * goes nowhere else.
   */
  #cardAnswer(id: number, answer: CardAnswer | undefined, raw: string, followUp: boolean): boolean {
    if (!this.#ports.answerCard) return false;
    const bound = followUp ? this.#turnCard : undefined;
    if (answer?.n !== undefined) {
      const n = answer.n;
      // a number that is no card's stays with the older forms ("confirmo N" for a request of the brain)
      const known = [...this.#cards.values()].some((c) => c.number === n);
      if (!known && (this.#cards.size === 0 || spokenConfirm(raw) !== undefined)) return false;
      this.#sendCard(id, { number: n, yes: answer.yes, form: answer.form === 'phrase' ? 'phrase' : 'numbered' });
      return true;
    }
    if (bound) {
      if (answer) {
        this.#cardAnnounced = undefined;
        this.#turnCard = undefined;
        this.#sendCard(id, { number: bound.number, yes: answer.yes, form: 'bound' });
        return true;
      }
      if (looksLikeConfirm(raw)) return false;
      if (this.#reply(cardNotUnderstood(bound.number), 'system')) this.#followUp = false;
      this.#emit();
      return true;
    }
    // after a wake, with no window: only the one open card, and only if the user heard it
    if (!answer || followUp || this.#cards.size === 0) return false;
    const [only] = this.#cards.values();
    if (this.#cards.size === 1 && only && this.#cardsHeard.has(only.id)) this.#sendCard(id, { number: only.number, yes: answer.yes, form: 'only' });
    else {
      this.#reply(CARD_NEEDS_NUMBER, 'system');
      this.#emit();
    }
    return true;
  }

  #sendCard(id: number, answer: SpokenCardAnswer): void {
    this.#deliver(id, (signal) => this.#ports.answerCard!(answer, signal), false);
  }

  /** An engine problem reported by the service (whisper/piper/audio); undefined clears it. */
  engineError(detail: string | undefined): void {
    this.#engineDetail = detail;
    this.#emit();
  }

  // ── internals ────────────────────────────────────────────────────────────

  #openTurn(followUp: boolean, byWord: boolean): void {
    // an in-flight final pass is never dropped by a new turn
    if (this.#transcribing) return;
    const id = ++this.#seq;
    this.#seg.reset();
    const t: Turn = {
      id,
      followUp,
      byWord,
      live: false,
      startedAt: this.#clock.now(),
      chunks: [],
      samples: 0,
      nextPartialAt: -1,
      partialInFlight: false,
      partials: 0,
      lastPartial: undefined,
      cancelPartial: undefined,
      lastFrameAt: this.#clock.now(),
      stall: undefined,
    };
    this.#turn = t;
    this.#turnAnnounced = this.#announced;
    this.#turnCard = this.#cardAnnounced;
    this.#followUp = false;
    // a new turn replaces the window of what was said before it
    this.#answerSpoken = false;
    this.#transcribing = undefined;
    this.#heard = undefined;
    this.#partial = undefined;
    this.#armStall(t);
    let refused = false;
    this.#fire('port_failed', () => {
      const r = this.#ports.capture(true);
      if (r === false) refused = true;
      return r;
    });
    if (refused && this.#turn === t) {
      // no microphone to listen with (the hidden window is closed): there is no turn
      t.stall?.();
      t.stall = undefined;
      this.#turn = undefined;
    }
    this.#emit();
  }

  /** One watchdog timer per turn, re-armed lazily from the time of the last frame (no timer churn per frame). */
  #armStall(t: Turn): void {
    t.lastFrameAt = this.#clock.now();
    if (t.stall) return;
    const check = (wait: number) => {
      t.stall = this.#clock.setTimeout(() => {
        t.stall = undefined;
        if (this.#turn !== t) return;
        const idle = this.#clock.now() - t.lastFrameAt;
        if (idle < FRAME_STALL_MS) return check(FRAME_STALL_MS - idle);
        this.#error = { code: 'audio_stalled', detail: 'o áudio do microfone parou' };
        this.#endTurn(t);
      }, wait);
    };
    check(FRAME_STALL_MS);
  }

  /** Drops the open turn (no voice, mute, disable): capture off, audio discarded. */
  #endTurn(t: Turn, keepPartial = false): void {
    if (this.#turn !== t) return;
    t.stall?.();
    t.stall = undefined;
    t.chunks.length = 0;
    t.cancelPartial?.();
    t.cancelPartial = undefined;
    this.#turn = undefined;
    if (!keepPartial) this.#partial = undefined;
    this.#fire('port_failed', () => this.#ports.capture(false));
    // what arrived while listening is spoken now, in order (the mic no longer streams)
    for (const d of this.#deferred.splice(0)) this.#speakNow(d.text, d.source);
    this.#emit();
  }

  #closePhrase(t: Turn, endReason: 'silence' | 'max', speechStart: number): void {
    const pcm = concatInt16(t.chunks);
    const voiced = this.#seg.voicedSamples;
    this.#transcribing = {
      id: t.id,
      followUp: t.followUp,
      startedAt: t.startedAt,
      endReason,
      voiceMs: typeof voiced === 'number' && Number.isFinite(voiced) && voiced > 0 ? audioMs(voiced) : 0,
      audioMs: audioMs(pcm.length),
      partials: t.partials,
      byWord: t.byWord,
      lastPartial: t.lastPartial,
    };
    // voz-fluida: the last live caption stays up while the final pass runs (no blank gap); the final text, or the turn
    // being dropped, clears it (#onFinal / #stopAll)
    this.#endTurn(t, true);
    // the audio from the speech start on decides whether the turn is command-length (the engine's fast decoding), not
    // the whole turn with the wait before the user spoke (turn sample offsets: the same count as `pcm`)
    const start = Number.isFinite(speechStart) && speechStart > 0 ? Math.min(speechStart, pcm.length) : 0;
    const answering = this.#cards.size > 0 || this.#announced !== undefined || this.#turnAnnounced !== undefined;
    const info = { speechMs: audioMs(pcm.length - start), voiceMs: this.#transcribing.voiceMs, ...(answering ? { answering } : {}) };
    void this.#run((signal) => this.#ports.transcribeFinal(pcm, signal, info), whisperTimeoutMs(pcm.length, 'final')).promise.then((o) =>
      this.#onFinal(t.id, o),
    );
  }

  #runPartial(t: Turn): void {
    t.partialInFlight = true;
    t.partials++;
    t.nextPartialAt = t.samples + PARTIAL_EVERY_SAMPLES;
    const pcm = tailWindow(concatInt16(t.chunks), PARTIAL_WINDOW_SAMPLES);
    const call = this.#run((signal) => this.#ports.transcribePartial(pcm, signal), whisperTimeoutMs(pcm.length, 'partial'));
    t.cancelPartial = call.cancel;
    void call.promise.then((o) => {
      if (this.#turn !== t) return;
      t.partialInFlight = false;
      t.cancelPartial = undefined;
      // a provisional pass that failed is just skipped: the final pass decides
      if (!o.ok) return;
      const text = typeof o.value === 'string' ? cleanTranscript(o.value) : undefined;
      const shown = text === undefined || !t.byWord ? text : stripWakeWord(text);
      this.#partial = shown === undefined || shown === '' ? undefined : safeCut(shown, PARTIAL_MAX);
      if (shown !== undefined && (shown.match(/[\p{L}\p{N}]+/gu) ?? []).length >= 2) t.lastPartial = safeCut(shown, PARTIAL_MAX);
      this.#emit();
    });
  }

  #onFinal(id: number, o: Outcome<string>): void {
    const tr = this.#transcribing;
    if (!tr || tr.id !== id) return;
    this.#transcribing = undefined;
    this.#partial = undefined;
    const turn = (outcome: TurnOutcome, chars: number, fromPartial = false) =>
      this.#auditTurn({
        ...(fromPartial ? { fromPartial: true as const } : {}),
        chars,
        ms: this.#clock.now() - tr.startedAt,
        endReason: tr.endReason,
        voiceMs: tr.voiceMs,
        audioMs: tr.audioMs,
        outcome,
        whisperMs: o.ms,
        partials: tr.partials,
      });
    // lote B: an empty (or failed) final pass after a turn whose provisional passes heard words must not drop the turn
    // silently: the last partial with at least two words stands in for it
    const lastPartial = tr.lastPartial;
    const useLastPartial = (): boolean => {
      if (lastPartial === undefined) return false;
      const j = judgeTranscript(lastPartial);
      if (j.outcome !== 'ok') return false;
      const text = tr.byWord ? stripWakeWord(j.text) : j.text;
      if (text === '' || (text.match(/[\p{L}\p{N}]+/gu) ?? []).length < 2) return false;
      this.#submit(id, j.text, text, tr.byWord, tr.followUp, () => turn('ok', text.length, true));
      return true;
    };
    if (!o.ok) {
      if (o.reason === 'cancelled') return this.#emit();
      if (useLastPartial()) return;
      turn(o.reason === 'timeout' ? 'timeout' : 'error', 0);
      // spec §7: the turn is dropped with "não entendi, repete?"; nothing is resent
      this.#error =
        o.reason === 'timeout'
          ? { code: 'transcribe_timeout', detail: 'a transcrição demorou demais' }
          : { code: 'transcribe_failed', detail: 'a transcrição falhou' };
      this.#say(NOT_UNDERSTOOD, 'system');
      return this.#emit();
    }
    const judged = typeof o.value === 'string' ? judgeTranscript(o.value) : ({ outcome: 'empty' } as const);
    // fix voz-real: a word wake's turn carries the wake word (its pre-roll): "Jarbas, que dia é hoje?" asks "Que dia é
    // hoje?"; "Jarbas." alone asked nothing. Review r1: only a word wake's turn (a clap's or a follow-up's never)
    const stripped = judged.outcome !== 'ok' ? '' : tr.byWord ? stripWakeWord(judged.text) : judged.text;
    const verdict = judged.outcome !== 'ok' ? judged : stripped === '' ? ({ outcome: 'empty' } as const) : { outcome: 'ok' as const, text: stripped };
    if (verdict.outcome !== 'ok') {
      if (verdict.outcome === 'empty' && useLastPartial()) return;
      turn(verdict.outcome, 0);
      // empty or a known hallucination: asked once, and no continuous window
      this.#say(NOT_UNDERSTOOD, 'system');
      return this.#emit();
    }
    this.#submit(id, judged.outcome === 'ok' ? judged.text : verdict.text, verdict.text, tr.byWord, tr.followUp, () => turn('ok', verdict.text.length));
  }

  /** A transcript that is a command, from the final pass or a one-breath wake: heard, audited, then routines → local commands → the brain. */
  #submit(id: number, raw: string, text: string, byWord: boolean, followUp: boolean, audit: () => void): void {
    this.#heard = text;
    audit();
    // Plan 3R: a routine phrase ends the turn here (no echo, no brain, no follow-up); a throwing port is port_failed
    // and the phrase goes on as if no routine matched
    const routine = this.#ports.routine;
    if (routine) {
      let taken = false;
      this.#fire('port_failed', () => {
        taken = routine(text) === true;
      });
      if (taken) {
        this.#followUp = false;
        return this.#emit();
      }
    }
    const cmd = localCommand(text);
    if (cmd) return this.#local(cmd);
    const spoken = byWord ? confirmBody(raw) : raw;
    if (this.#cardAnswer(id, spokenCardAnswer(spoken), spoken, followUp)) return;
    // orchestrator ruling (r1): on the confirmation path, at most ONE leading wake word (optionally after "ei") — a word
    // wake's own, so a clap's turn gets none — before the exact form; looksLikeConfirm sees the unstripped transcript
    const confirm = spokenConfirm(byWord ? confirmBody(raw) : raw);
    // a bare "sim"/"não" in the window that opens after Jarbas spoke (a card was just announced): the fixed word travels
    // bound to the request Jarbas announced in its last line: `confirmo N` / `recuso N` for THAT number. With nothing announced it
    // is ordinary conversation (it goes on to the brain as the transcript); the daemon never sees a bare word from the voice.
    const bare = !confirm && followUp && this.#turnAnnounced !== undefined ? spokenBare(byWord ? confirmBody(raw) : raw) : undefined;
    if (bare) {
      const n = this.#turnAnnounced!;
      this.#announced = undefined;
      this.#turnAnnounced = undefined;
      return this.#send(id, spokenConfirmText({ kind: bare === 'sim' ? 'confirmo' : 'recuso', n }), followUp);
    }
    if (!confirm && looksLikeConfirm(raw)) {
      // never sent: a spoken confirmation is only `confirmo|recuso <1–20>` (destructive ones: the click on the card only)
      this.#fire('port_failed', () => this.#ports.audit('voice_local_command', { command: 'confirm_refused' }));
      if (this.#reply(CONFIRM_REFUSED_NOTICE, 'system')) this.#followUp = true;
      return this.#emit();
    }
    // "permite" (permission card, once): the fixed word travels, never the transcript
    const permit = !confirm && spokenPermit(byWord ? confirmBody(raw) : raw);
    this.#send(id, confirm ? spokenConfirmText(confirm) : permit ? 'permite' : text, followUp);
  }

  #send(id: number, text: string, followUp: boolean): void {
    this.#deliver(id, (signal) => this.#ports.send(text, signal, { followUp }), true);
  }

  /** `window`: a notice answered by the daemon itself opens the follow-up window (not after a card answer: the next card speaks). */
  #deliver(id: number, call: (signal: AbortSignal) => MaybeAsync<{ notice?: string; handled?: true } | undefined | void>, window: boolean): void {
    this.#sending = id;
    this.#dropNextAnswer = false;
    // optimistic: the brain may answer before brain_say resolves
    this.#awaitingAnswer = true;
    this.#answerSpoken = false;
    this.#brainRan = this.#brainBusy;
    this.#emit();
    void this.#run(call).promise.then((o) => {
      if (this.#sending !== id) {
        // superseded (a newer turn is being sent): a real failure is still shown
        if (!o.ok && o.reason !== 'cancelled' && this.#enabled) {
          this.#error = { code: 'send_failed', detail: 'não enviado' };
          this.#emit();
        }
        return;
      }
      this.#sending = undefined;
      if (!o.ok) {
        this.#awaitingAnswer = false;
        this.#answerSpoken = false;
        if (o.reason !== 'cancelled') this.#error = { code: 'send_failed', detail: 'não enviado' };
      } else {
        // the send worked: a standing error (a failed send, a failed transcription, a speech failure) is over — the phase
        // goes back to sleeping/thinking by itself instead of staying on "error" until the next wake
        this.#error = undefined;
        const notice = o.value && typeof o.value === 'object' ? o.value.notice : undefined;
        if (o.value && typeof o.value === 'object' && o.value.handled === true) {
          // a routine took the request (the daemon's router picked it): no brain turn follows, nothing is echoed
          this.#awaitingAnswer = false;
          this.#answerSpoken = false;
        } else if (typeof notice === 'string' && notice.length > 0) {
          // answered by the daemon itself (a spoken confirmation): no brain turn follows
          this.#awaitingAnswer = false;
          this.#answerSpoken = false;
          if (this.#reply(notice, 'system') && window) this.#followUp = true;
        } else if (this.#awaitingAnswer && this.#brainRan && !this.#brainBusy) {
          // the brain already ran this turn and is idle: nothing else will end it
          this.#finishAnswer();
        }
      }
      this.#emit();
    });
  }

  /**
   * `voice_turn` (hotfix voz-turno): every turn outcome, codes and numbers only — how it ended (silence / the 20 s cap /
   * no voice), voiced and total audio, the transcript's length and verdict, the final pass's time and the partials run.
   */
  #auditTurn(d: {
    chars: number;
    ms: number;
    endReason: TurnEndReason;
    voiceMs: number;
    audioMs: number;
    outcome: TurnOutcome;
    whisperMs: number;
    partials: number;
    /** A one-breath wake: the command came from the wake check, with no listening turn. */
    oneBreath?: true;
    /** Lote B: the final pass was empty or failed and the last provisional text stood in for it. */
    fromPartial?: true;
  }): void {
    const n = (v: number) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
    const oneBreath: Record<string, boolean> = { ...(d.oneBreath ? { oneBreath: true } : {}), ...(d.fromPartial ? { fromPartial: true } : {}) };
    this.#fire('port_failed', () =>
      this.#ports.audit('voice_turn', {
        chars: n(d.chars),
        ms: n(d.ms),
        endReason: d.endReason,
        voiceMs: n(d.voiceMs),
        audioMs: n(d.audioMs),
        outcome: d.outcome,
        whisperMs: n(d.whisperMs),
        partials: n(d.partials),
        ...oneBreath,
      }),
    );
  }

  #local(cmd: LocalCommand): void {
    this.#fire('port_failed', () => this.#ports.audit('voice_local_command', { command: cmd }));
    if (cmd === 'parar') this.stopSpeaking();
    else if (cmd === 'cancela') {
      this.#awaitingAnswer = false;
      this.#answerSpoken = false;
      this.stopSpeaking();
      this.#fire('brain_stop_failed', () => this.#ports.brainStop());
    } else if (cmd === 'ilha' || cmd === 'abrir') {
      this.#fire('port_failed', () => this.#ports.island?.(cmd === 'ilha'));
    } else if (this.#lastReply !== undefined && this.#say(this.#lastReply.text, this.#lastReply.source)) {
      this.#followUp = true;
    }
    this.#emit();
  }

  /** A reply to the user: spoken and remembered for "repete". False when there is nothing to speak. */
  #reply(text: string, source: SpeechSource, kind: SpeechKind = 'other'): boolean {
    if (!this.#say(text, source, kind)) return false;
    this.#lastReply = { text, source };
    return true;
  }

  /**
   * Speaks now, or after the open turn closes (never into the mic). False when the text has no speakable sentence or
   * was dropped (then it opens no follow-up window and is not remembered for "repete").
   * Held lines are capped at DEFERRED_SPEECH_MAX: on overflow the oldest plain line goes first; when only request
   * phrases and the answer are held, the new line is the one dropped. Every drop is audited as `speech_dropped`.
   */
  #say(text: string, source: SpeechSource, kind: SpeechKind = 'other'): boolean {
    // whatever is spoken last decides what a bare yes means: only a request phrase (set by request()) keeps it
    if (kind !== 'request') this.#announced = undefined;
    this.#cardAnnounced = undefined;
    if (kind !== 'card') this.#cardSounding = undefined;
    if (typeof text !== 'string' || splitSentences(text).length === 0) return false;
    if (this.#turn) {
      if (this.#deferred.length >= DEFERRED_SPEECH_MAX) {
        const i = this.#deferred.findIndex((d) => d.kind === 'other');
        this.#fire('port_failed', () => this.#ports.audit('voice_local_command', { command: 'speech_dropped' }));
        if (i < 0) return false;
        this.#deferred.splice(i, 1);
      }
      this.#deferred.push({ text, source, kind });
      return true;
    }
    return this.#speakNow(text, source);
  }

  /** Hands the line to the speak port; false when the port said nothing was queued. */
  #speakNow(text: string, source: SpeechSource): boolean {
    // any newer line takes the queue: a wait that ends must not cut it (`#sayWaiting` marks its own again)
    this.#waitSounding = false;
    this.#speechPending = true;
    let queued = true;
    this.#fire('speak_failed', () => {
      const r = this.#ports.speak(text, source);
      if (r === false) queued = false;
      return r;
    });
    if (!queued) this.#speechPending = this.#speaking;
    else if (!this.#speaking) this.#armPendingTimer();
    return queued;
  }

  /**
   * A line handed to `speak` must make the speech go busy within SPEECH_START_MS; one that never does (lost by the
   * engine) stops holding the follow-up window, and that window is dropped (the mic never opens without a wake).
   */
  #armPendingTimer(): void {
    if (this.#pendingTimer) return;
    this.#pendingTimer = this.#clock.setTimeout(() => {
      this.#pendingTimer = undefined;
      if (this.#speaking || !this.#speechPending) return;
      this.#speechPending = false;
      this.#followUp = false;
      // a card line that never sounded was not heard
      this.#cardSounding = undefined;
      this.#emit();
    }, SPEECH_START_MS);
  }

  #cancelPendingTimer(): void {
    this.#pendingTimer?.();
    this.#pendingTimer = undefined;
  }

  /**
   * The voice turn's brain run is over (idle, or a final with the brain not running and brain_say resolved): if
   * something of its answer was spoken, the follow-up window opens — now when nothing is playing any more, else when
   * the last playback ends. Never over an open turn or a final pass (a newer phrase decides what comes next).
   */
  #finishAnswer(): void {
    this.#awaitingAnswer = false;
    this.#brainRan = false;
    const spoken = this.#answerSpoken;
    this.#answerSpoken = false;
    if (!spoken || !this.#enabled || this.#muted || this.#turn || this.#transcribing) return;
    if (this.#speaking || this.#speechPending) {
      this.#followUp = true;
      return;
    }
    this.#openTurn(true, false);
  }

  /** Disable/mute: everything stops, buffers cleared, late results ignored, ports aborted. */
  #stopAll(disable: boolean): void {
    this.#holdCards = true;
    this.#cardSounding = undefined;
    this.#cardAnnounced = undefined;
    // mute = silence: the pending answer of a voice turn is never spoken
    if (this.#awaitingAnswer || this.#sending !== undefined) this.#dropNextAnswer = true;
    // disable drops every held line; mute drops the voice turn's answer and keeps announcements
    for (let i = this.#deferred.length - 1; i >= 0; i--) if (disable || this.#deferred[i]!.kind === 'answer') this.#deferred.splice(i, 1);
    for (const cancel of [...this.#inflight]) cancel();
    this.#inflight.clear();
    this.#transcribing = undefined;
    this.#sending = undefined;
    this.#awaitingAnswer = false;
    this.#answerSpoken = false;
    this.#brainRan = false;
    this.#followUp = false;
    this.#dropWaitSpeech();
    for (const cancel of this.#waits.values()) cancel();
    this.#waits.clear();
    this.#partial = undefined;
    this.#speechPending = false;
    this.#cancelPendingTimer();
    this.#fire('port_failed', () => this.#ports.stopSpeaking());
    if (this.#speaking) {
      this.#speaking = false;
      this.#fire('port_failed', () => this.#ports.setPlaybackActive(false));
    }
    // last: closing the turn speaks what is left of the deferred lines (announcements kept on mute)
    if (this.#turn) this.#endTurn(this.#turn);
    this.#deferred.length = 0;
    this.#seg.reset();
    this.#holdCards = false;
  }

  /** Fire-and-forget port call: a throw or a rejection becomes the error phase with `code`. */
  #fire(code: ControllerErrorCode, fn: () => MaybeAsync<unknown>): void {
    try {
      const r = fn();
      if (r && typeof (r as PromiseLike<unknown>).then === 'function') {
        (r as PromiseLike<unknown>).then(undefined, () => this.#fail(code));
      }
    } catch {
      this.#fail(code);
    }
  }

  #fail(code: ControllerErrorCode): void {
    if (!this.#enabled) return;
    if (code === 'speak_failed') {
      this.#followUp = false;
      this.#answerSpoken = false;
      this.#speechPending = false;
      this.#cardSounding = undefined;
    }
    this.#error = { code, detail: code === 'speak_failed' ? 'a fala falhou' : code === 'brain_stop_failed' ? 'não parou o cérebro' : 'falha interna da voz' };
    this.#emit();
  }

  /**
   * An awaited port call with an optional clock timeout. Timeout and cancel (disable/mute, end of turn) abort its
   * signal. The promise never rejects.
   */
  #run<T>(fn: (signal: AbortSignal) => MaybeAsync<T>, timeoutMs?: number): { promise: Promise<Outcome<T>>; cancel: () => void } {
    const ac = new AbortController();
    const startedAt = this.#clock.now();
    let cancel: () => void = () => {};
    const promise = new Promise<Outcome<T>>((resolve) => {
      let settled = false;
      let stopTimer: (() => void) | undefined;
      type Result = { ok: true; value: T } | { ok: false; reason: 'error' | 'timeout' | 'cancelled' };
      const done = (o: Result) => {
        if (settled) return;
        settled = true;
        stopTimer?.();
        this.#inflight.delete(cancel);
        if (!o.ok && o.reason !== 'error') ac.abort();
        resolve({ ...o, ms: this.#clock.now() - startedAt });
      };
      cancel = () => done({ ok: false, reason: 'cancelled' });
      this.#inflight.add(cancel);
      if (timeoutMs !== undefined) stopTimer = this.#clock.setTimeout(() => done({ ok: false, reason: 'timeout' }), timeoutMs);
      try {
        Promise.resolve(fn(ac.signal)).then(
          (value) => done({ ok: true, value }),
          () => done({ ok: false, reason: 'error' }),
        );
      } catch {
        done({ ok: false, reason: 'error' });
      }
    });
    return { promise, cancel };
  }

  #emit(): void {
    // every state change is a chance for a waiting card to be announced
    this.#announceCard();
    const s = this.snapshot;
    const key = JSON.stringify(s);
    if (key === this.#last) return;
    this.#last = key;
    try {
      this.#ports.onState(s);
    } catch {
      // the UI callback cannot wedge the controller
    }
  }
}
