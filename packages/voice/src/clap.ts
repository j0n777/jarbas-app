import { SAMPLE_RATE, toDb } from './audio';
import { BackgroundModel } from './energy';

export interface ClapEvent {
  /** Loudest of the claps (dBFS): the controller compares it with the playback level (echo gate). */
  peakDb: number;
  /** When the sequence was accepted (ms since the detector started). */
  atMs: number;
  /** Two claps (a wake) or three (Plan 3R: a routine; only in triple mode). */
  claps: 2 | 3;
}

export interface ClapOptions {
  sampleRate?: number;
  /** 0 (only loud claps) … 1 (soft claps too). Default 0.5. */
  sensitivity?: number;
  /**
   * Plan 3R: a third clap within CLAP_MAX_GAP_MS of the second makes a {claps: 3} event; the two-clap event then waits
   * CLAP_TRIPLE_AFTER_MS after the second clap (a third can no longer come). Off (default): three claps cancel.
   */
  triple?: boolean;
}

/** Fast human double claps are ~100–200 ms apart (hotfix voz-palmas: was 150, which missed every quick pair). */
export const CLAP_MIN_GAP_MS = 90;
export const CLAP_MAX_GAP_MS = 700;
/**
 * The double clap is accepted only after max(CLAP_AFTER_MS, gap + AFTER_GAP_EXTRA_MS) of quiet following the second
 * clap (a third one cancels it), so a steady beat can never slip a pair through between two of its hits.
 */
export const CLAP_AFTER_MS = 400;
export const CLAP_COOLDOWN_MS = 2000;
/** Triple mode: quiet after the second clap before a double counts (a third clap may still come until CLAP_MAX_GAP_MS). */
export const CLAP_TRIPLE_AFTER_MS = CLAP_MAX_GAP_MS + 150;
const AFTER_GAP_EXTRA_MS = 150;
/** Internal analysis frame (~8 ms), independent of the caller's block size and of the sample rate. */
const FRAME_MS = 8;
/** A clap decays at least DECAY_DB below its peak within DECAY_WINDOW_MS; speech and noise do not. */
const DECAY_WINDOW_MS = 60;
const DECAY_DB = 12;
/**
 * "Quiet before": the recent average must sit within this of the background — except while the Jarbas' own playback
 * is active (setPlaybackActive), when the playback-relative gate below replaces it (barge-in over the TTS).
 */
const QUIET_BEFORE_DB = 8;
const HISTORY_MS = 100;
/**
 * Eco-gate inside the detector (spec §2 item 5): while the playback is active, the playback level is the loudest
 * non-clap frame of the last PLAYBACK_WINDOW_MS, and onsets below it + PLAYBACK_MARGIN_DB are ignored entirely (TTS
 * word onsets neither start a clap nor block one as "rhythm").
 */
const PLAYBACK_WINDOW_MS = 1000;
const PLAYBACK_MARGIN_DB = 12;
/**
 * Re-rise guard: after a clap decays, a rise of RERISE_DB over the trough within RERISE_GUARD_MS of its onset is a
 * syllable ("pa", "tá": plosive burst + vowel), not a clap. During playback the rise must also beat the playback
 * level by RERISE_OVER_PLAYBACK_DB (the next TTS word is not a vowel of the user). A rise that is itself clap-shaped
 * (it jumps the onset threshold over the previous frame, within one ~8 ms frame) is not a vowel — a vowel takes tens
 * of ms to swell — but a fast second clap: it does not cancel, the onset logic judges it (hotfix voz-palmas).
 */
const RERISE_GUARD_MS = 150;
const RERISE_DB = 6;
const RERISE_OVER_PLAYBACK_DB = 6;
/** Onset thresholds, interpolated by sensitivity s ∈ [0, 1]: jump over the recent average, and height over the floor. */
const JUMP_DB_LOUD = 24;
const JUMP_DB_SPAN = 12;
const OVER_BG_DB_LOUD = 20;
const OVER_BG_DB_SPAN = 8;
/**
 * The relaxed path (fix round 1): a clap that continues a sequence closer than RELAXED_GAP_MS to the previous one, or
 * that needed the continuation exemption (no quiet before / jump from the trough), must look like a twin of the
 * previous clap — a keystroke's or a mouse button's press + release (80–130 ms apart, the release quieter, each a
 * 1–6 ms click) and a knock or drum after its own ring must not pass for a fast double clap:
 * - its sub-frame peak within RELAXED_PEAK_MATCH_DB of the previous clap's (two claps of the same hands are alike; a
 *   key's release is quieter than its press);
 * - a clap-like body: the level stays within BODY_DB of its peak for at least BODY_MIN_MS (two analysis frames),
 *   measured on BODY_SUB_MS sub-frames (a key or mouse click is over in < 8 ms, a tailed clap lasts 25–40 ms) —
 *   required of the previous clap too (only here: on the ordinary path a body rule would cost sharp claps far more
 *   than it saves — measured: claps with τ 5–25 ms at 300–600 ms 96% → 88%, and the 6 ms test clap would never count);
 * - its peak at least RELAXED_OVER_BG_DB over the background (not the sensitivity's threshold) and RELAXED_OVER_REF_DB
 *   over the 100 ms mean before the sequence's first clap;
 * - that mean within RELAXED_QUIET_DB of the background: a steady quiet room (not a music bed caught in a quiet dip,
 *   where a drum pair would look like this) — during the playback the eco-gate judges instead.
 * A clap on the relaxed path that fails breaks the sequence.
 */
const RELAXED_GAP_MS = 150;
const RELAXED_PEAK_MATCH_DB = 4;
const RELAXED_OVER_BG_DB = 22;
const RELAXED_OVER_REF_DB = 26;
const RELAXED_QUIET_DB = 2.5;
const BODY_SUB_MS = 2;
const BODY_DB = 12;
const BODY_MIN_MS = 16;

const clamp01 = (x: number): number => (Number.isNaN(x) ? 0.5 : Math.max(0, Math.min(1, x)));

/**
 * Two hand claps (core §6.1, spec §2): two onsets 90–700 ms apart, each decaying fast, with relative quiet before
 * the first (no other onset in the previous CLAP_MAX_GAP_MS) and quiet after the second; then a 2 s cooldown. Three
 * or more claps in a row, a steady beat, or a plosive syllable (burst + vowel: re-rise guard) never count. In triple
 * mode (Plan 3R, setTriple) a third clap 90–700 ms after the second makes a {claps: 3} event instead, and a double
 * waits CLAP_TRIPLE_AFTER_MS; four claps still never count. While the
 * playback is active (setPlaybackActive) onsets must beat the recent playback level by 12 dB (eco-gate, spec §2 item 5).
 *
 * The clap that continues a sequence (within CLAP_MAX_GAP_MS of its last confirmed clap) is exempt from "quiet
 * before": the previous clap's own tail (mic AGC/noise-suppression release, room reverberation) fills the 100 ms mean
 * it would be judged against. Its jump is measured from the trough after that clap instead (the lower of that trough
 * and the mean), so the tail cannot shrink it either. This exemption cannot start a sequence: the first clap still
 * needs quiet before it. Such a clap, and any clap closer than RELAXED_GAP_MS to the previous one, must then pass the
 * twin test (RELAXED_* above) — a keystroke or a mouse click (press + release) is not a fast double clap (hotfix
 * voz-palmas, fix round 1).
 *
 * Accepts blocks of any size at any sample rate: samples are regrouped into fixed ~8 ms frames (sum of squares carried
 * across block boundaries) and the logic runs once per completed frame. Runs inside the AudioWorklet: deterministic
 * (time comes only from the sample count) and allocation-free per block after construction (scalar state and one
 * fixed typed ring); the only allocation is the returned event.
 */
export class ClapDetector {
  readonly #frameLen: number;
  readonly #frameMs: number;
  #sensitivity: number;
  #playback = false;
  #triple = false;
  readonly #bg: BackgroundModel;
  /** Frame accumulator. */
  #accSum = 0;
  #accN = 0;
  #accBad = false;
  #frames = 0;
  /** Ring of the last HISTORY_MS of frame levels and its running sum (the "quiet before" reference). */
  readonly #recent: Float64Array;
  #recentHead = 0;
  #recentSize = 0;
  #recentSum = 0;
  /** Last onset of any kind (pending, cooldown, lockout included): the rhythm / refractory reference. */
  #lastOnsetAt = Number.NEGATIVE_INFINITY;
  /** An onset waiting to prove it decays fast. */
  #pendingActive = false;
  #pendingAt = 0;
  #pendingPeak = 0;
  /** Confirmed claps of the current sequence (at most two). */
  #clapCount = 0;
  #firstAt = 0;
  #firstPeak = 0;
  /** A valid double waiting for its quiet-after window. */
  #armedActive = false;
  #armedAt = 0;
  #armedAfter = 0;
  #armedPeak = 0;
  #lockUntil = 0;
  #cooldownUntil = 0;
  /** #lastOnsetAt before the pending onset (restored when, during playback, it turns out sustained). */
  #pendingPrevOnsetAt = Number.NEGATIVE_INFINITY;
  /** Re-rise guard after a confirmed clap: a syllable's vowel right after a plosive burst cancels it. */
  #guardUntil = -1;
  #trough = 0;
  /** Lowest frame level since the sequence's last confirmed clap (the second clap's jump reference). */
  #seqTrough = 0;
  /** Level of the previous analysed frame (the clap-shaped re-rise test). */
  #prevLevel = -120;
  /** The sequence's last confirmed clap: when, its sub-frame peak and its body (the relaxed path's references). */
  #lastClapAt = 0;
  #lastSubPeak = 0;
  #lastBodyMs = 0;
  /** The pending onset needed the continuation exemption (no quiet before, or its jump only from the trough). */
  #pendingRelaxed = false;
  /** The 100 ms mean before the pending onset, and before the sequence's first clap (the room it was clapped in). */
  #pendingRef = -120;
  #seqRef = -120;
  /** …and how far that mean sat over the background (a steady quiet room: ~0; a music bed's dip: more). */
  #pendingRefOverBg = 0;
  #seqRefOverBg = 0;
  /** Sub-frame (BODY_SUB_MS) accumulator, a ring of the last frame's sub-frame levels and the body of the pending onset. */
  readonly #subLen: number;
  readonly #subMs: number;
  #subSum = 0;
  #subN = 0;
  #subBad = false;
  readonly #subRing: Float64Array;
  #subHead = 0;
  #bodyActive = false;
  #bodyPeak = -120;
  #bodyRun = 0;
  #bodyDone = false;
  /** Ring of the last PLAYBACK_WINDOW_MS of frame levels (clap frames stored as -120): the playback level is its max. */
  readonly #pb: Float64Array;
  #pbHead = 0;

  constructor(o: ClapOptions = {}) {
    const sr0 = o.sampleRate ?? SAMPLE_RATE;
    const sr = Number.isFinite(sr0) && sr0 > 0 ? sr0 : SAMPLE_RATE;
    this.#frameLen = Math.max(1, Math.round((sr * FRAME_MS) / 1000));
    this.#frameMs = (this.#frameLen * 1000) / sr;
    this.#sensitivity = clamp01(o.sensitivity ?? 0.5);
    this.#triple = o.triple === true;
    this.#bg = new BackgroundModel({ frameMs: this.#frameMs });
    this.#recent = new Float64Array(Math.max(1, Math.round(HISTORY_MS / this.#frameMs)));
    this.#pb = new Float64Array(Math.max(1, Math.round(PLAYBACK_WINDOW_MS / this.#frameMs))).fill(-120);
    this.#subLen = Math.max(1, Math.round((sr * BODY_SUB_MS) / 1000));
    this.#subMs = (this.#subLen * 1000) / sr;
    // one frame's worth of sub-frames (and one more): replayed into the body when that frame turns out to be an onset
    this.#subRing = new Float64Array(Math.ceil(this.#frameLen / this.#subLen) + 1).fill(-120);
  }

  setSensitivity(s: number): void {
    this.#sensitivity = clamp01(s);
  }

  /** Plan 3R: three claps become their own event (a claps3 routine is enabled); off, they cancel as before. */
  setTriple(on: boolean): void {
    this.#triple = on === true;
  }

  /** True while the Jarbas is speaking (and its echo tail): only then may a clap stand out over sustained sound. */
  setPlaybackActive(active: boolean): void {
    this.#playback = active === true;
  }

  process(block: Float32Array): ClapEvent | undefined {
    let event: ClapEvent | undefined;
    const len = this.#frameLen;
    const subLen = this.#subLen;
    for (let i = 0; i < block.length; i++) {
      const v = block[i]!;
      if (Number.isFinite(v)) {
        this.#accSum += v * v;
        this.#subSum += v * v;
      } else {
        this.#accBad = true;
        this.#subBad = true;
      }
      // sub-frames first: a frame that completes on the same sample sees its own sub-frames in the ring
      if (++this.#subN === subLen) {
        const r = Math.sqrt(this.#subSum / subLen);
        const ok = !this.#subBad && Number.isFinite(r);
        this.#subSum = 0;
        this.#subN = 0;
        this.#subBad = false;
        this.#sub(ok ? toDb(r) : -120);
      }
      if (++this.#accN === len) {
        const bad = this.#accBad;
        const r = Math.sqrt(this.#accSum / len);
        this.#accSum = 0;
        this.#accN = 0;
        this.#accBad = false;
        const ms = this.#frames * this.#frameMs;
        this.#frames++;
        // a broken frame (NaN/Infinity from a misbehaving device) is a dropout: time passes, the models are not fed
        if (bad || !Number.isFinite(r)) continue;
        const e = this.#frame(toDb(r), ms);
        if (e) event = e;
      }
    }
    return event;
  }

  #frame(level: number, ms: number): ClapEvent | undefined {
    const recent = this.#recent;
    const bg = this.#bg.backgroundDb;
    const quietRef = this.#recentSize > 0 ? this.#recentSum / this.#recentSize : level;
    if (this.#recentSize === recent.length) {
      this.#recentSum -= recent[this.#recentHead]!;
      recent[this.#recentHead] = level;
      this.#recentHead = (this.#recentHead + 1) % recent.length;
    } else {
      recent[(this.#recentHead + this.#recentSize) % recent.length] = level;
      this.#recentSize++;
    }
    this.#recentSum += level;
    this.#bg.update(level);

    let event: ClapEvent | undefined;
    if (this.#armedActive && ms - this.#armedAt >= this.#armedAfter) {
      if (ms >= this.#cooldownUntil) {
        event = { peakDb: this.#armedPeak, atMs: ms, claps: this.#clapCount === 3 ? 3 : 2 };
        this.#cooldownUntil = ms + CLAP_COOLDOWN_MS;
      }
      this.#armedActive = false;
      this.#clapCount = 0;
    }

    // playback level: max of the last second of non-clap frames (scan of a small fixed ring, no allocation)
    const pbRing = this.#pb;
    let playbackDb = -120;
    for (let k = 0; k < pbRing.length; k++) if (pbRing[k]! > playbackDb) playbackDb = pbRing[k]!;

    const s = this.#sensitivity;
    const jumpDb = JUMP_DB_LOUD - JUMP_DB_SPAN * s;
    const prevLevel = this.#prevLevel;
    this.#prevLevel = level;
    // the clap that continues a sequence (within CLAP_MAX_GAP_MS of its last confirmed clap): no "quiet before" (the
    // previous clap's tail fills it) and its jump is measured from the trough after that clap (the tail-inflated mean
    // would shrink it) — the relaxed path, judged harder at its confirmation
    const continues = this.#clapCount >= 1 && ms - this.#lastClapAt <= CLAP_MAX_GAP_MS;
    const overBg = level >= bg + OVER_BG_DB_LOUD - OVER_BG_DB_SPAN * s;
    const quietBefore = quietRef <= bg + QUIET_BEFORE_DB || this.#playback;
    // eco-gate: during playback only onsets well above the playback exist at all
    const overPlayback = !this.#playback || level >= playbackDb + PLAYBACK_MARGIN_DB;
    const strictShape = level - quietRef >= jumpDb && overBg && quietBefore && overPlayback;
    const onsetShape =
      strictShape || (continues && level - Math.min(quietRef, this.#seqTrough) >= jumpDb && overBg && overPlayback);

    // re-rise guard: a vowel right after a "clap" means it was a plosive syllable
    if (ms < this.#guardUntil) {
      if (level < this.#trough) this.#trough = level;
      else if (level - this.#trough >= RERISE_DB && (!this.#playback || level >= playbackDb + RERISE_OVER_PLAYBACK_DB)) {
        this.#guardUntil = -1;
        // a clap-shaped rise (the whole onset jump within one frame) is the next clap, not a vowel: the onset logic
        // below judges it; anything slower cancels the sequence
        if (!(onsetShape && level - prevLevel >= jumpDb)) {
          this.#clapCount = 0;
          this.#armedActive = false;
        }
      }
    }
    if (this.#clapCount >= 1 && !this.#pendingActive && level < this.#seqTrough) this.#seqTrough = level;
    // refractory: the clap's own tail (or ringing) is never a new onset
    const prevOnsetAt = this.#lastOnsetAt;
    const onset = onsetShape && ms - prevOnsetAt > DECAY_WINDOW_MS;
    if (onset) this.#lastOnsetAt = ms;

    if (this.#pendingActive) {
      if (level > this.#pendingPeak) this.#pendingPeak = level;
      else if (this.#pendingPeak - level >= DECAY_DB) {
        this.#pendingActive = false;
        this.#bodyActive = false;
        this.#guardUntil = this.#pendingAt + RERISE_GUARD_MS;
        this.#trough = level;
        this.#seqTrough = level;
        this.#confirm(this.#pendingAt, this.#pendingPeak, bg);
      } else if (ms - this.#pendingAt > DECAY_WINDOW_MS) {
        // sustained: speech or noise, never a clap; it also breaks any sequence in progress
        this.#pendingActive = false;
        this.#bodyActive = false;
        this.#clapCount = 0;
        this.#armedActive = false;
        // during playback a sustained onset is the playback (or someone talking over it), not rhythm
        if (this.#playback) this.#lastOnsetAt = this.#pendingPrevOnsetAt;
      }
      this.#pushPlayback(level, ms);
      return event;
    }
    if (onset) this.#startOnset(ms, level, prevOnsetAt, !strictShape, quietRef, quietRef - bg);
    this.#pushPlayback(level, ms);
    return event;
  }

  /** One BODY_SUB_MS sub-frame: kept in the ring, and fed to the body of the pending onset. */
  #sub(level: number): void {
    this.#subRing[this.#subHead] = level;
    this.#subHead = (this.#subHead + 1) % this.#subRing.length;
    if (this.#bodyActive) this.#bodyStep(level);
  }

  /** Body: from the loudest sub-frame on, how many stay within BODY_DB of it (a new peak starts the count over). */
  #bodyStep(level: number): void {
    if (level > this.#bodyPeak) {
      this.#bodyPeak = level;
      this.#bodyRun = 1;
      this.#bodyDone = false;
    } else if (!this.#bodyDone) {
      if (level >= this.#bodyPeak - BODY_DB) this.#bodyRun++;
      else this.#bodyDone = true;
    }
  }

  /** Feeds the playback-level ring; frames that belong to a (pending or just confirmed) clap do not count. */
  #pushPlayback(level: number, ms: number): void {
    this.#pb[this.#pbHead] = this.#pendingActive || ms < this.#guardUntil ? -120 : level;
    this.#pbHead = (this.#pbHead + 1) % this.#pb.length;
  }

  #startOnset(ms: number, level: number, prevOnsetAt: number, relaxed: boolean, quietRef: number, refOverBg: number): void {
    if (ms < this.#cooldownUntil) return;
    // triple mode: a sound after an armed double may be the third clap (confirmed by its decay, like the others)
    const third = this.#triple && this.#armedActive && this.#clapCount === 2;
    if (ms < this.#lockUntil || (this.#armedActive && !third)) {
      // a third sound right after a double (or a fourth after a triple, or inside a lockout): nothing counts until the
      // claps stop
      this.#lockUntil = ms + CLAP_MAX_GAP_MS;
      this.#armedActive = false;
      this.#clapCount = 0;
      return;
    }
    if (!third) {
      // a sequence's first clap needs quiet before it: no other onset in the previous CLAP_MAX_GAP_MS (beats, rhythm)
      const startsSequence = this.#clapCount === 0 || ms - this.#firstAt > CLAP_MAX_GAP_MS;
      if (startsSequence && ms - prevOnsetAt <= CLAP_MAX_GAP_MS) {
        this.#clapCount = 0;
        return;
      }
    }
    this.#pendingActive = true;
    this.#pendingAt = ms;
    this.#pendingPeak = level;
    this.#pendingPrevOnsetAt = prevOnsetAt;
    this.#pendingRelaxed = relaxed;
    this.#pendingRef = quietRef;
    this.#pendingRefOverBg = refOverBg;
    // the body starts with the onset frame's own sub-frames (oldest first), then follows the pending frames
    this.#bodyActive = true;
    this.#bodyPeak = -120;
    this.#bodyRun = 0;
    this.#bodyDone = false;
    const ring = this.#subRing;
    const n = Math.min(ring.length, Math.round(this.#frameMs / this.#subMs));
    for (let k = n; k >= 1; k--) this.#bodyStep(ring[(this.#subHead - k + ring.length) % ring.length]!);
  }

  /**
   * The relaxed path's test (see RELAXED_GAP_MS): the clap just confirmed — sub-frame peak `subPeak`, body `bodyMs`,
   * frame peak `peak` over `bg` — is a twin of the sequence's previous clap, and both have a clap's body.
   */
  #twin(peak: number, bg: number, subPeak: number, bodyMs: number): boolean {
    return (
      Math.abs(subPeak - this.#lastSubPeak) <= RELAXED_PEAK_MATCH_DB &&
      bodyMs >= BODY_MIN_MS &&
      this.#lastBodyMs >= BODY_MIN_MS &&
      peak >= Math.max(bg + RELAXED_OVER_BG_DB, this.#seqRef + RELAXED_OVER_REF_DB) &&
      (this.#playback || this.#seqRefOverBg <= RELAXED_QUIET_DB)
    );
  }

  /** The confirmed clap becomes the sequence's last one (the next clap's references). */
  #setLast(at: number, subPeak: number, bodyMs: number): void {
    this.#lastClapAt = at;
    this.#lastSubPeak = subPeak;
    this.#lastBodyMs = bodyMs;
  }

  #confirm(at: number, peak: number, bg: number): void {
    const subPeak = this.#bodyPeak;
    const bodyMs = this.#bodyRun * this.#subMs;
    const relaxed = this.#pendingRelaxed;
    if (this.#clapCount === 2 && this.#armedActive) {
      // triple mode only (a third onset never gets here otherwise): within the gap it is the third clap
      const gap = at - this.#armedAt;
      if (gap >= CLAP_MIN_GAP_MS && gap <= CLAP_MAX_GAP_MS && (!(relaxed || gap < RELAXED_GAP_MS) || this.#twin(peak, bg, subPeak, bodyMs))) {
        this.#clapCount = 3;
        this.#armedAt = at;
        this.#armedAfter = Math.max(CLAP_AFTER_MS, gap + AFTER_GAP_EXTRA_MS);
        this.#armedPeak = Math.max(this.#armedPeak, peak);
        this.#setLast(at, subPeak, bodyMs);
      } else {
        this.#armedActive = false;
        this.#clapCount = 0;
        this.#lockUntil = at + CLAP_MAX_GAP_MS;
      }
      return;
    }
    // a previous clap too long ago starts a new sequence
    if (this.#clapCount === 1 && at - this.#firstAt > CLAP_MAX_GAP_MS) this.#clapCount = 0;
    if (this.#clapCount === 0) {
      this.#clapCount = 1;
      this.#firstAt = at;
      this.#firstPeak = peak;
      this.#seqRef = this.#pendingRef;
      this.#seqRefOverBg = this.#pendingRefOverBg;
      this.#setLast(at, subPeak, bodyMs);
      return;
    }
    const gap = at - this.#firstAt;
    if (gap >= CLAP_MIN_GAP_MS) {
      if ((relaxed || gap < RELAXED_GAP_MS) && !this.#twin(peak, bg, subPeak, bodyMs)) {
        // not a twin of the first (a key or mouse button released, a knock's second rap): the sequence is broken
        this.#clapCount = 0;
        return;
      }
      this.#clapCount = 2;
      this.#armedActive = true;
      this.#armedAt = at;
      // triple mode: wait until a third clap could no longer come (CLAP_MAX_GAP_MS after this one, plus the extra)
      this.#armedAfter = Math.max(this.#triple ? CLAP_TRIPLE_AFTER_MS : CLAP_AFTER_MS, gap + AFTER_GAP_EXTRA_MS);
      this.#armedPeak = Math.max(this.#firstPeak, peak);
      this.#setLast(at, subPeak, bodyMs);
    } else {
      // too close (a clap and its echo, a key's press and release): the sequence is broken — the newer sound does not
      // start one either (it had no quiet before it), as when the re-rise guard cancelled it
      this.#clapCount = 0;
    }
  }
}
