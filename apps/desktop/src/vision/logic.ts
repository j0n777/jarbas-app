/**
 * Pure logic of the vision window (no camera, no DOM, no Electron): presence with hysteresis, gesture debounce and the
 * frame-rate policy. The window feeds it one sample per processed frame; it answers with the (few) events main may see.
 */

/** The only gestures that ever leave the window (the recognizer knows more: Closed_Fist, Victory, ... are dropped here). */
export const GESTURE_LABELS = ['Open_Palm', 'Pointing_Up', 'Thumb_Up'] as const;
export type GestureLabel = (typeof GESTURE_LABELS)[number];
export const isGestureLabel = (s: string | undefined): s is GestureLabel => s !== undefined && (GESTURE_LABELS as readonly string[]).includes(s);

// ---- face position (the HUD's core leans toward it) ----

/** At most this often, and only when the position moved by a step: a few numbers a second at most, never a stream. */
export const LOOK_MIN_INTERVAL_MS = 250;
export const LOOK_STEP = 0.05;
const LOOK_STEPS = 20; // 1 / LOOK_STEP

/**
 * The face's horizontal position as the user would say it: -1 (their left) … 1 (their right), in steps of LOOK_STEP. The camera
 * image is not mirrored, so the box's centre is flipped. `undefined` when the box or the video width is unusable.
 */
export function faceX(box: { originX: number; width: number } | undefined, videoWidth: number): number | undefined {
  if (!box || !Number.isFinite(box.originX) || !Number.isFinite(box.width) || !Number.isFinite(videoWidth) || videoWidth <= 0 || box.width <= 0) return undefined;
  const centre = (box.originX + box.width / 2) / videoWidth;
  const x = Math.min(1, Math.max(-1, -(centre * 2 - 1)));
  return Math.round(x * LOOK_STEPS) / LOOK_STEPS + 0;
}

// ---- presence ----

/** ausente → presente: the face seen continuously this long. */
export const ARRIVE_AFTER_MS = 3_000;
/** presente → ausente: no face for this long. */
export const LEAVE_AFTER_MS = 45_000;
/** A miss shorter than this does not break the "continuous" face of an arrival (a blink of the detector, a head turn). */
export const ARRIVE_GAP_MS = 1_500;

export type PresenceEvent = { kind: 'chegou'; awayMs?: number; ts: number } | { kind: 'saiu'; ts: number };

export class PresenceTracker {
  #present = false;
  /** Start of the face run that may become an arrival. */
  #runStart: number | undefined;
  /** Last frame with a face (any state). */
  #lastFace: number | undefined;
  /** Last time a face was seen WHILE present (or when presence began): what "away" is measured from. */
  #lastSeen: number | undefined;

  /** `lastSeenAt`: when the user was last seen before this run (persisted by main); absent = never. */
  constructor(lastSeenAt?: number) {
    this.#lastSeen = lastSeenAt;
  }

  get present(): boolean {
    return this.#present;
  }

  /** One processed frame at time `t` (ms, monotonic non-decreasing): was a face seen? */
  update(face: boolean, t: number): PresenceEvent[] {
    const out: PresenceEvent[] = [];
    if (face) {
      if (this.#runStart === undefined || (this.#lastFace !== undefined && t - this.#lastFace > ARRIVE_GAP_MS)) this.#runStart = t;
      this.#lastFace = t;
      if (this.#present) this.#lastSeen = t;
      else if (t - this.#runStart >= ARRIVE_AFTER_MS) {
        const awayMs = this.#lastSeen !== undefined ? Math.max(0, this.#runStart - this.#lastSeen) : undefined;
        this.#present = true;
        this.#lastSeen = t;
        out.push({ kind: 'chegou', ...(awayMs !== undefined ? { awayMs } : {}), ts: t });
      }
    } else {
      if (!this.#present && this.#lastFace !== undefined && t - this.#lastFace > ARRIVE_GAP_MS) this.#runStart = undefined;
      if (this.#present && this.#lastFace !== undefined && t - this.#lastFace >= LEAVE_AFTER_MS) {
        this.#present = false;
        this.#runStart = undefined;
        // `ts` of a departure is the last time the face was seen (when the user actually left)
        out.push({ kind: 'saiu', ts: this.#lastFace });
      }
    }
    return out;
  }
}

// ---- gestures ----

export const GESTURE_MIN_SCORE = 0.7;
export const GESTURE_HOLD_MS = 700;
export const GESTURE_COOLDOWN_MS = 1_500;

export interface GestureSample {
  label?: string;
  score?: number;
}

export class GestureDebouncer {
  #cand: { label: GestureLabel; since: number } | undefined;
  #cooldownUntil = Number.NEGATIVE_INFINITY;
  /** After an accepted gesture the same one must be released (a frame without it) before it can count again. */
  #needRelease: GestureLabel | undefined;

  /**
   * One processed frame. `face`: a face is in the frame (no face → every gesture is ignored and the candidate dropped).
   * Returns the accepted gesture, once, when the same label with score ≥ 0.7 persisted ≥ 700 ms and no cooldown runs.
   */
  update(sample: GestureSample | undefined, face: boolean, t: number): { gesture: GestureLabel; score: number } | undefined {
    const label = face && sample && isGestureLabel(sample.label) && (sample.score ?? 0) >= GESTURE_MIN_SCORE ? sample.label : undefined;
    if (label === undefined) {
      this.#cand = undefined;
      this.#needRelease = undefined;
      return undefined;
    }
    if (this.#needRelease === label) return undefined;
    this.#needRelease = undefined;
    if (t < this.#cooldownUntil) {
      this.#cand = undefined;
      return undefined;
    }
    if (!this.#cand || this.#cand.label !== label) {
      this.#cand = { label, since: t };
      return undefined;
    }
    if (t - this.#cand.since < GESTURE_HOLD_MS) return undefined;
    this.#cand = undefined;
    this.#cooldownUntil = t + GESTURE_COOLDOWN_MS;
    this.#needRelease = label;
    return { gesture: label, score: sample!.score! };
  }
}

// ---- frame-rate policy ----

export const ACTIVE_INTERVAL_MS = 100;
export const IDLE_INTERVAL_MS = 500;
/** No face for this long: the stream is kept, but at 1 FPS (a stopped camera cannot be restarted by "someone arrived": only the camera sees that). */
export const DEEP_IDLE_AFTER_MS = 10 * 60_000;
export const DEEP_IDLE_INTERVAL_MS = 1_000;

export interface FramePolicy {
  /** Time between processed frames. */
  intervalMs: number;
  /** Run the gesture recognizer on this frame (only while a face is in view). */
  gestures: boolean;
}

/**
 * `face`: the last processed frame had a face. `noFaceMs`: how long since the last face (0 while one is in view).
 * With a face: ~10 FPS face + gestures. No face: ~2 FPS face only, and 1 FPS after 10 minutes without one.
 */
export function framePolicy(face: boolean, noFaceMs: number): FramePolicy {
  if (face) return { intervalMs: ACTIVE_INTERVAL_MS, gestures: true };
  return { intervalMs: noFaceMs >= DEEP_IDLE_AFTER_MS ? DEEP_IDLE_INTERVAL_MS : IDLE_INTERVAL_MS, gestures: false };
}
