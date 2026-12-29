export interface BackgroundOptions {
  /** Duration of one frame passed to update(). */
  frameMs: number;
  /** The floor is the minimum smoothed level over this window (default 5 s). */
  windowMs?: number;
  /** A frame is "above" when it beats the floor by this much (default 9 dB). */
  marginDb?: number;
  floorDb?: number;
}

const SMOOTH = 0.3;
/** toDb's floor: a frame of exact zeros. */
const DIGITAL_SILENCE_DB = -120;

/**
 * Adaptive background level (spec §2 stage 1): the minimum of the smoothed level over a sliding window. Steady noise
 * (a fan) becomes the floor within the window; speech, which always has quieter moments, barely moves it.
 *
 * Runs inside the AudioWorklet: after construction update() allocates nothing (the monotonic deque lives in two
 * fixed typed arrays used as a ring).
 */
export class BackgroundModel {
  readonly #window: number;
  readonly #margin: number;
  readonly #floor: number;
  #smoothed = 0;
  #started = false;
  #index = 0;
  /** Monotonic deque (increasing values) of [frame index, smoothed level], as a ring of capacity window + 1. */
  readonly #idx: Float64Array;
  readonly #val: Float64Array;
  #head = 0;
  #size = 0;

  constructor(o: BackgroundOptions) {
    const frameMs = Number.isFinite(o.frameMs) && o.frameMs > 0 ? o.frameMs : 32;
    const windowMs = Number.isFinite(o.windowMs) && o.windowMs! > 0 ? o.windowMs! : 5000;
    this.#window = Math.max(1, Math.round(windowMs / frameMs));
    this.#margin = o.marginDb ?? 9;
    this.#floor = o.floorDb ?? -90;
    this.#idx = new Float64Array(this.#window + 1);
    this.#val = new Float64Array(this.#window + 1);
  }

  get backgroundDb(): number {
    return this.#size > 0 ? Math.max(this.#floor, this.#val[this.#head]!) : this.#floor;
  }

  /** Feeds one frame's level (dBFS); true when the frame is above the background (the next stages run only then). */
  update(levelDb: number): boolean {
    const level = Number.isFinite(levelDb) ? levelDb : -120;
    const above = this.#size > 0 && level > this.backgroundDb + this.#margin;
    const i = this.#index++;
    const cap = this.#val.length;
    if (level <= DIGITAL_SILENCE_DB) {
      // exact digital silence (a mic still starting, a muted device) says nothing about the room: time passes, but it
      // never becomes the floor (otherwise it would deafen the next stages for a whole window)
      while (this.#size > 0 && this.#idx[this.#head]! <= i - this.#window) {
        this.#head = (this.#head + 1) % cap;
        this.#size--;
      }
      return above;
    }
    this.#smoothed = this.#started ? this.#smoothed + SMOOTH * (level - this.#smoothed) : level;
    this.#started = true;
    // pop from the back every value not below the new one
    while (this.#size > 0) {
      const back = (this.#head + this.#size - 1) % cap;
      if (this.#val[back]! < this.#smoothed) break;
      this.#size--;
    }
    const slot = (this.#head + this.#size) % cap;
    this.#idx[slot] = i;
    this.#val[slot] = this.#smoothed;
    this.#size++;
    // drop from the front what left the window
    while (this.#idx[this.#head]! <= i - this.#window) {
      this.#head = (this.#head + 1) % cap;
      this.#size--;
    }
    return above;
  }
}
