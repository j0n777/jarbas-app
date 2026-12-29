import { ECHO_MARGIN_DB, RingBuffer, VadSegmenter, floatToInt16 } from '@jarbas/voice';
import type { AudioToMain, MainToAudio } from '../shared/audio-ipc';
import { CANDIDATE_MAX_SAMPLES, CANDIDATE_MIN_SAMPLES,RECORD_DEADLINE_SLACK_MS, RECORD_ID_MAX, RECORD_MAX_MS, RECORD_MIN_MS, type RecordFailReason } from '../shared/audio-limits';
import type { WorkletControl, WorkletOut } from './capture-core';
import { ConsecutiveTrigger, wakeThreshold, wakeThresholdTwoStage } from './wake';

export type AudioConfig = Extract<MainToAudio, { type: 'config' }>;
export interface VadLike {
  prob(frame: Float32Array): Promise<number>;
  reset(): void;
}
export interface WakeLike {
  push(samples: Float32Array): Promise<number[]>;
  reset(): void;
}
export interface PipelineDeps {
  send(msg: AudioToMain): void;
  toWorklet(msg: WorkletControl): void;
  /** dBFS of what the player is playing now (echo gate input for the controller). */
  outputDb(): number;
}

/** 1.5 s of 16 kHz audio: the wake word's look-back when speech starts (spec §2 stage 2). */
const RING_SAMPLES = 24_000;
/** At most ~1 s of frames waiting for analysis outside a turn (during a turn every frame must reach main). */
export const MAX_PENDING_IDLE = 30;
/**
 * Post-roll: 20 frames = 8 wake chunks (640 ms) still scored after the VAD's speech end. The trained model often
 * crosses its threshold 1–3 chunks after the word ends, and the VAD ends speech ~96 ms into the silence. Events only:
 * no PCM leaves the window for these frames.
 */
export const WAKE_TAIL_FRAMES = 20;
/**
 * Fix voz-real — pre-roll: analysed frames kept (with their VAD probability) so a word wake can hand the turn the audio
 * from the wake word on ("Jarbas, que dia é hoje" in one breath: the command starts before main opens the turn).
 * 260 frames ≈ 8.3 s: the two-stage wake sends one candidate per segment — at its end for up to 6 s of speech (the clip is
 * the segment + lead + trail, ≈ 218 frames) or its first 1.8 s at the 6 s mark — and the turn opens up to
 * PRE_ROLL_WAIT_FRAMES later, so the pre-roll (PRE_ROLL_MAX_FRAMES_2S back from the candidate) must still be here.
 */
export const HISTORY_FRAMES = 260;
/**
 * Frames before the VAD's speech start kept in the pre-roll: 16 ≈ 0.5 s, as Alexa's AVS asks of a wake-word stream
 * (500 ms + the wake word + the speech in one stream); soft onsets, and the start event comes on the run's 2nd frame.
 */
export const PRE_ROLL_LEAD_FRAMES = 16;
/**
 * Review r1 (privacy): the pre-roll reaches back at most this many frames before the wake (44 ≈ 1.4 s: the wake word
 * and its 20-frame tail fit), however long the earlier speech segment ran. Plus PRE_ROLL_WAIT_FRAMES it stays in the history.
 */
export const PRE_ROLL_MAX_FRAMES = 44;
/** A word wake's pre-roll waits this long for main's capture (47 frames ≈ 1.5 s), then it is dropped (no turn came). */
export const PRE_ROLL_WAIT_FRAMES = 47;
/** Two-stage wake, edge case (stage 1 fired with no speech segment): the clip is the last 50 frames (1.6 s) of the history. */
export const CANDIDATE_FRAMES = 50;
/** Two-stage wake: a segment up to this long (188 speech frames ≈ 6 s) waits for its end; one still running sends its one candidate now. */
export const CANDIDATE_LONG_FRAMES = 188;
/** …and then the candidate holds only the segment's first 56 frames (1.8 s) + lead, `complete: false`. */
export const CANDIDATE_FIRST_FRAMES = 56;
/** A segment shorter than this (8 ≈ 250 ms) is no word, unless stage 1 vouched for it. */
export const CANDIDATE_MIN_FRAMES = 8;
/** Padding before the segment (22 ≈ 700 ms: Silero flags the start late, and at 9 frames a real speaker->mic run heard "Arbas"/"Abus" for "Jarbas") and after its end (5 more frames after the VAD's own 3). */
export const CANDIDATE_LEAD_FRAMES = 22;
export const CANDIDATE_TRAIL_FRAMES = 5;
/** Edge case: stage 1 fired outside a segment: the candidate waits this many frames (13 ≈ 400 ms) for the word to finish. */
export const CANDIDATE_EDGE_FRAMES = 13;
/** Two-stage pre-roll: from the segment's lead (PRE_ROLL_LEAD_FRAMES) but never more than this far (84 ≈ 2.7 s) before the candidate. */
export const PRE_ROLL_MAX_FRAMES_2S = 84;
/** A frame counts toward a word wake's `peakDb` only when the VAD scores it as speech (the segmenter's start level). */
export const SPEECH_PROB = 0.5;
/** One level report per this many frames (8 × 32 ms = 256 ms: at most ~3.9 per second, spec 3B.1 §2 ②). */
export const METER_EVERY_FRAMES = 8;
/** During a captured turn: one level report per 2 frames (64 ms ≈ 15.6 per second). */
export const TURN_LEVEL_EVERY_FRAMES = 2;
const clampDb =(v: number): number => (Number.isFinite(v) ? Math.max(-120, Math.min(20, v)) : -120);

/**
 * The hidden page's logic (spec §2 stages 2–3), free of Web Audio and ONNX so it can be tested:
 * - every frame from the worklet goes through Silero (fix voz-real: no energy gate in front of it);
 * - the wake word runs only on speech, outside a listening turn, with its model loaded and the setting on;
 * - PCM goes to main ONLY while `config.capture` is on and not muted — one `pcm {samples, prob}` per 512-sample frame;
 *   the turn's first frame is preceded by a word wake's pre-roll (`pre: true`: the audio from just before the wake
 *   word's speech segment on, at most HISTORY_FRAMES, only when the turn opens within PRE_ROLL_WAIT_FRAMES of the wake);
 * - outside a turn only events cross: `wake` (no mic level is sent: nothing shows one);
 * - Plan 3B.1: main's `record {ms}` gets ONE bounded `recorded` clip (never during a turn or mute), and `level {db}`
 *   crosses only while main's `meter` is on.
 */
export class AudioPipeline {
  #config: AudioConfig | undefined;
  #vad: VadLike | undefined;
  #wake: WakeLike | undefined;
  readonly #trigger = new ConsecutiveTrigger({ threshold: wakeThreshold(0.5) });
  readonly #seg = new VadSegmenter();
  readonly #ring = new RingBuffer(RING_SAMPLES);
  #queue: Promise<void> = Promise.resolve();
  /** Frames waiting for analysis (bounded outside a turn: a slow model must not pile up audio). */
  #pending = 0;
  #playback = false;
  /** Frames still fed to the wake word after the VAD's speech end. */
  #wakeTail = 0;
  /** Loudest frame (dBFS) of the current speech segment: a word wake's `peakDb`. */
  #speechPeakDb = -120;
  /** The clip main asked for (Plan 3B.1): every frame from the worklet until `want` samples. */
  #record: { id: number; want: number; parts: Float32Array[]; got: number; deadline: ReturnType<typeof setTimeout> } | undefined;
  #meter = false;
  #meterFrames = 0;
  #meterPeak = -120;
  #turnFrames = 0;
  #turnPeak = -120;
  /** The last HISTORY_FRAMES analysed frames, oldest first, numbered by #frameNo. */
  readonly #history: { no: number; samples: Float32Array; prob: number }[] = [];
  #frameNo = 0;
  /** #frameNo of the current speech segment's start event. */
  #segStartNo = 0;
  /** A word wake's pending pre-roll: history from `from` on, until the turn's first frame (or `wakeNo` + the wait). */
  #preroll: { from: number; wakeNo: number } | undefined;
  /** Silero is parked (nothing needs it outside a turn): its next run starts from a fresh state. */
  #vadIdle = false;
  /**
   * Two-stage wake: the current (or last) speech segment's candidate bookkeeping. One candidate per segment (`sent`);
   * `dueAt`: the frame number it goes out at (segment end + trail, or the edge case's wait), `fromNo`: its first frame.
   */
  #cand: { startNo: number; fromNo: number; maxScore: number; triggered: boolean; sent: boolean; dueAt?: number; edge?: true } | undefined;

  constructor(private readonly deps: PipelineDeps) {}

  get config(): AudioConfig | undefined {
    return this.#config;
  }

  get #capturing(): boolean {
    const c = this.#config;
    return !!c && c.capture && !c.muted;
  }

  setModels(vad: VadLike | undefined, wake: WakeLike | undefined): void {
    this.#vad = vad;
    this.#wake = wake;
    this.resetStreams();
  }

  /** Applies main's config; true when the capture graph must (re)start (device, source, mute or epoch changed). */
  configure(c: AudioConfig): boolean {
    const prev = this.#config;
    this.#config = c;
    // a turn or mute in the middle of a clip: the clip is lost (never a turn's audio in a recording)
    if (this.#record && (c.capture || c.muted)) this.#failRecord('interrupted');
    this.#trigger.setThreshold(c.wakeTwoStage === true ? wakeThresholdTwoStage(c.wakeSensitivity) : wakeThreshold(c.wakeSensitivity));
    this.syncWorklet();
    return !prev || prev.inputDeviceId !== c.inputDeviceId || prev.source !== c.source || prev.muted !== c.muted || prev.epoch !== c.epoch;
  }

  /** (Re)sends the current flags to the worklet (also to a freshly created one). */
  syncWorklet(): void {
    const c = this.#config;
    if (!c) return;
    // `playback` too: a restarted graph keeps the clap detector's eco-gate while the Jarbas is speaking
    this.deps.toWorklet({
      capture: c.capture && !c.muted,
      claps: c.claps,
      clapSensitivity: c.clapSensitivity,
      playback: this.#playback,
      // Plan 3R: only when main said so (older configs and tests never carry it)
      ...(c.claps3 !== undefined ? { triple: c.claps3 } : {}),
    });
  }

  /** The capture graph restarted: no stale audio survives into the new one. */
  resetStreams(): void {
    this.#seg.reset();
    this.#vad?.reset();
    this.#wake?.reset();
    this.#trigger.reset();
    this.#ring.clear();
    this.#wakeTail = 0;
    this.#history.length = 0;
    this.#preroll = undefined;
    this.#cand = undefined;
    // the capture graph restarted (or the models changed): a clip in progress would mix two graphs
    if (this.#record) this.#failRecord('interrupted');
    this.#meterFrames = 0;
    this.#meterPeak = -120;
  }

  /** main refused the word wake (echo-gated, a turn already open): its pre-roll never leaves the window. */
  dropPreroll(): void {
    this.#preroll = undefined;
  }

  playback(active: boolean): void {
    this.#playback = active;
    this.deps.toWorklet({ playback: active });
  }

  /**
   * main's `record {ms}` (Plan 3B.1 §1): exactly `ms`·16 samples of the frames that arrive from now on, as one
   * `recorded`. Refused (`record_failed {reason}`) before the first config, during a turn, while muted, with a clip
   * already in progress, or outside RECORD_MIN_MS–RECORD_MAX_MS (whole milliseconds). Every answer echoes `id`. A clip
   * not complete `ms + RECORD_DEADLINE_SLACK_MS` after the request (wall clock: frames stopped coming) fails as
   * `interrupted`. An id outside 1..RECORD_ID_MAX gets no answer (nothing to correlate; the schema never lets one in).
   */
  record(ms: number, id: number): void {
    if (!Number.isInteger(id) || id < 1 || id > RECORD_ID_MAX) return;
    const c = this.#config;
    const reason: RecordFailReason | undefined = !c
      ? 'not_ready'
      : c.capture
        ? 'turn'
        : c.muted
          ? 'muted'
          : this.#record
            ? 'busy'
            : !Number.isInteger(ms) || ms < RECORD_MIN_MS || ms > RECORD_MAX_MS
              ? 'length'
              : undefined;
    if (reason) {
      this.deps.send({ type: 'record_failed', id, reason });
      return;
    }
    const deadline = setTimeout(() => {
      if (this.#record?.id === id) this.#failRecord('interrupted');
    }, ms + RECORD_DEADLINE_SLACK_MS);
    this.#record = { id, want: (ms * 16_000) / 1000, parts: [], got: 0, deadline };
  }

  /** main's `meter {on}`: `level {db}` every METER_EVERY_FRAMES frames while on (never during a turn or mute). */
  meter(on: boolean): void {
    this.#meter = on;
    this.#meterFrames = 0;
    this.#meterPeak = -120;
  }

  #failRecord(reason: RecordFailReason): void {
    const r = this.#record;
    if (!r) return;
    clearTimeout(r.deadline);
    this.#record = undefined;
    this.deps.send({ type: 'record_failed', id: r.id, reason });
  }

  /**
   * The assistant's taps on every frame, before the analysis queue (a slow model never delays or drops them). A frame
   * the worklet captured for a turn never enters a clip nor the meter, even when it arrives after the turn closed.
   */
  #take(samples: Float32Array, levelDb: number, captured: boolean): void {
    if (captured) {
      if (this.#record) this.#failRecord('interrupted');
      // voz-fluida: the orb follows the voice — the loudest frame of every TURN_LEVEL_EVERY_FRAMES (~15 Hz) of a turn
      // already being captured for main (the same stream: no second microphone, no extra audio crosses)
      const cfg = this.#config;
      if (cfg && !cfg.muted && cfg.capture) {
        this.#turnPeak = Math.max(this.#turnPeak, levelDb);
        if (++this.#turnFrames >= TURN_LEVEL_EVERY_FRAMES) {
          this.deps.send({ type: 'level', db: clampDb(this.#turnPeak) });
          this.#turnFrames = 0;
          this.#turnPeak = -120;
        }
      }
      return;
    }
    this.#turnFrames = 0;
    this.#turnPeak = -120;
    const c = this.#config;
    if (!c || c.muted || c.capture) return;
    const r = this.#record;
    if (r) {
      r.parts.push(samples);
      r.got += samples.length;
      if (r.got >= r.want) {
        clearTimeout(r.deadline);
        this.#record = undefined;
        const all = new Float32Array(r.want);
        let o = 0;
        for (const p of r.parts) {
          if (o >= r.want) break;
          const part = p.subarray(0, r.want - o);
          all.set(part, o);
          o += part.length;
        }
        this.deps.send({ type: 'recorded', id: r.id, pcm: floatToInt16(all) });
      }
    }
    if (this.#meter) {
      this.#meterPeak = Math.max(this.#meterPeak, levelDb);
      if (++this.#meterFrames >= METER_EVERY_FRAMES) {
        this.deps.send({ type: 'level', db: clampDb(this.#meterPeak) });
        this.#meterFrames = 0;
        this.#meterPeak = -120;
      }
    }
  }

  onWorklet(m: WorkletOut): void {
    const c = this.#config;
    if (!c || c.muted) return;
    switch (m.t) {
      case 'clap':
        // a clap wake opens a turn with no pre-roll (the clap is not speech to transcribe)
        if (!c.capture) this.#preroll = undefined;
        if (c.claps && !c.capture)
          this.deps.send({ type: 'wake', by: 'clap', ...(m.claps === 3 ? { claps: 3 as const } : {}), peakDb: clampDb(m.peakDb), outputDb: clampDb(this.deps.outputDb()) });
        return;
      case 'frame':
        this.#take(m.samples, m.levelDb, m.captured);
        // outside a turn a backlog is only stale audio for the wake word: drop instead of queueing without bound
        if (!m.captured && this.#pending >= MAX_PENDING_IDLE) return;
        this.#pending++;
        // frames are analysed in order, one at a time (Silero and the wake word are stateful)
        this.#queue = this.#queue
          .then(() => this.#frame(m.samples, m.levelDb, m.captured))
          .catch(() => {})
          .finally(() => void this.#pending--);
        return;
    }
  }

  /** Resolves once every frame received so far has been analysed. */
  idle(): Promise<void> {
    return this.#queue;
  }

  /** The analysed frames numbered `fromNo`…`toNo` as one Int16 clip (zero-padded in front when it is shorter than the schema minimum). */
  #candidateClip(fromNo: number, toNo: number): Int16Array {
    const frames = this.#history.filter((h) => h.no >= fromNo && h.no <= toNo).slice(-Math.floor(CANDIDATE_MAX_SAMPLES / 512));
    const out = new Int16Array(Math.max(CANDIDATE_MIN_SAMPLES, frames.length * 512));
    let o = out.length - frames.length * 512;
    for (const h of frames) {
      out.set(floatToInt16(h.samples), o);
      o += 512;
    }
    return out;
  }

  /**
   * Sends the segment's one candidate (two-stage): never during a turn or mute, nor for the Jarbas' own playback (echo: see the margin below). The
   * pre-roll for the turn it may open reaches back to the segment's lead; an earlier candidate's pre-roll (main may
   * still be verifying it) is kept, not replaced.
   */
  #sendCandidate(no: number, toNo: number, complete: boolean): void {
    const c = this.#cand;
    const cfg = this.#config;
    if (!c || c.sent) return;
    c.sent = true;
    c.dueAt = undefined;
    if (!cfg || !cfg.wakeWord || cfg.wakeTwoStage !== true || cfg.muted || cfg.capture) return;
    // the Jarbas is speaking: only a voice that beats its own output by the controller's echo margin is a candidate (barge-in,
    // "Jarbas, para"); anything quieter is its echo and goes no further
    if (this.#playback && !(this.#speechPeakDb >= clampDb(this.deps.outputDb()) + ECHO_MARGIN_DB)) return;
    if (!this.#preroll) this.#preroll = { from: Math.max(c.startNo - PRE_ROLL_LEAD_FRAMES, no - PRE_ROLL_MAX_FRAMES_2S), wakeNo: no };
    this.deps.send({
      type: 'wake_candidate',
      peakDb: clampDb(this.#speechPeakDb),
      outputDb: clampDb(this.deps.outputDb()),
      score: Math.max(0, Math.min(1, c.maxScore)),
      pcm: this.#candidateClip(c.fromNo, toNo),
      // true: sent at the segment's end, so the clip holds the whole utterance (main may take it as the command)
      complete: complete && !c.edge,
    });
  }

  /** Two-stage: the speech segment's candidate rules (start, the 1.8 s mark, end + trail, the edge case), once per frame. */
  #trackSegment(ev: 'start' | 'end' | undefined, wasSpeaking: boolean, no: number): void {
    if (ev === 'start') this.#cand = { startNo: no, fromNo: no - 1 - CANDIDATE_LEAD_FRAMES, maxScore: 0, triggered: false, sent: false };
    const c = this.#cand;
    if (!c || c.sent) return;
    if (this.#seg.speaking && no - c.startNo + 1 >= CANDIDATE_LONG_FRAMES) return this.#sendCandidate(no, c.startNo + CANDIDATE_FIRST_FRAMES - 1, false);
    if (ev === 'end' && wasSpeaking) {
      if (no - c.startNo + 2 >= CANDIDATE_MIN_FRAMES || c.triggered) c.dueAt = no + CANDIDATE_TRAIL_FRAMES;
      else c.sent = true; // a click or a syllable: no word
    }
    if (c.dueAt !== undefined && no >= c.dueAt) this.#sendCandidate(no, no, true);
  }

  async #frame(frame: Float32Array, levelDb: number, captured: boolean): Promise<void> {
    if (frame.length !== 512) return;
    const vad = this.#vad;
    const cfg = this.#config;
    // review r1 (idle CPU): outside a turn Silero only feeds the wake word — with that off (or its model absent, or
    // muted) nothing needs it. It restarts from a clean state when it is needed again.
    if (!(captured && this.#capturing) && (!cfg || cfg.muted || !cfg.wakeWord || !this.#wake)) {
      if (!this.#vadIdle) {
        this.#vadIdle = true;
        this.#seg.reset();
        this.#ring.clear();
        this.#history.length = 0;
        this.#preroll = undefined;
        this.#cand = undefined;
        this.#wakeTail = 0;
      }
      return;
    }
    if (this.#vadIdle) {
      this.#vadIdle = false;
      vad?.reset();
      this.#seg.reset();
      this.#wake?.reset();
      this.#trigger.reset();
    }
    // fix voz-real: Silero scores EVERY frame. The energy gate (prob 0 below the adaptive floor + 9 dB) dropped real
    // speech: with Windows' processed stream (AGC, noise suppression) the floor climbs during speech and the softer
    // syllables fell under it — the turn saw 96 ms of voice in a 1.5 s command. Silero alone decides what is speech.
    const prob = vad ? await vad.prob(frame) : 0;
    const no = ++this.#frameNo;
    // both gates: the worklet captured this frame during the turn (no pre-turn audio queued behind inference), and the
    // config, read after the await, still says capture (a turn closed meanwhile sends nothing more)
    if (captured && this.#capturing) {
      // a word wake's pre-roll goes first: the audio from the wake word up to the turn's first frame
      const pre = this.#preroll;
      this.#preroll = undefined;
      if (pre) for (const h of this.#history) if (h.no >= pre.from) this.deps.send({ type: 'pcm', samples: floatToInt16(h.samples), prob: h.prob, pre: true });
      this.deps.send({ type: 'pcm', samples: floatToInt16(frame), prob });
    } else {
      this.#history.push({ no, samples: frame, prob });
      if (this.#history.length > HISTORY_FRAMES) this.#history.shift();
      // no turn came for this wake (refused, echo-gated): the pre-roll never leaves the window
      if (this.#preroll && no - this.#preroll.wakeNo > PRE_ROLL_WAIT_FRAMES) this.#preroll = undefined;
    }
    this.#ring.push(frame);
    const wasSpeaking = this.#seg.speaking;
    const ev = this.#seg.push(prob);
    // the word's loudness (the controller's eco-gate compares it with the playback): the loudest frame of this speech
    // segment that the VAD itself calls speech (prob ≥ 0.5) — a loud non-speech frame inside the segment, or the
    // post-roll's silence, never sets it
    if (ev === 'start') {
      this.#speechPeakDb = -120;
      this.#segStartNo = no;
    }
    if ((this.#seg.speaking || ev === 'end') && prob >= SPEECH_PROB) this.#speechPeakDb = Math.max(this.#speechPeakDb, levelDb);
    // the score peaks up to ~0.5 s after the word ends (Task 12): keep scoring a little after the VAD says "end"
    if (ev === 'end' && wasSpeaking) this.#wakeTail = WAKE_TAIL_FRAMES;
    const c = this.#config;
    const wake = this.#wake;
    if (!c || !wake || !c.wakeWord || c.capture || c.muted) {
      // no post-roll survives a stretch the wake word did not watch (a turn, mute, the setting off)
      this.#wakeTail = 0;
      this.#cand = undefined;
      return;
    }
    if (c.wakeTwoStage === true) this.#trackSegment(ev, wasSpeaking, no);
    else this.#cand = undefined;
    let scores: number[] = [];
    if (ev === 'start') {
      // the model scores only after 16 embeddings (1.28 s): the continuous 1.5 s look-back warms it up to the onset
      wake.reset();
      this.#trigger.reset();
      this.#wakeTail = 0;
      scores = await wake.push(this.#ring.read());
    } else if (this.#seg.speaking) scores = await wake.push(frame);
    else if (this.#wakeTail > 0) {
      this.#wakeTail--;
      scores = await wake.push(frame);
    }
    for (const s of scores) {
      const cur = this.#config;
      if (!cur || !cur.wakeWord || cur.capture || cur.muted) return;
      if (this.#cand && Number.isFinite(s)) this.#cand.maxScore = Math.max(this.#cand.maxScore, s);
      if (!this.#trigger.push(s)) continue;
      if (cur.wakeTwoStage === true) {
        // stage 1 only vouches for the segment now: the candidate goes out when the word is complete (segment end / 1.8 s)
        if (this.#cand) this.#cand.triggered = true;
        else {
          // no segment (the VAD missed it): the word may still be running, so the clip ends 400 ms from now
          const dueAt = no + CANDIDATE_EDGE_FRAMES;
          this.#cand = { startNo: no, fromNo: dueAt - CANDIDATE_FRAMES + 1, maxScore: s, triggered: true, sent: false, dueAt, edge: true };
        }
        continue;
      }
      // the pre-roll starts a little before this speech segment, but never more than PRE_ROLL_MAX_FRAMES before the wake
      this.#preroll = { from: Math.max(this.#segStartNo - PRE_ROLL_LEAD_FRAMES, no - PRE_ROLL_MAX_FRAMES), wakeNo: no };
      this.deps.send({ type: 'wake', by: 'word', peakDb: clampDb(this.#speechPeakDb), outputDb: clampDb(this.deps.outputDb()) });
    }
  }
}
