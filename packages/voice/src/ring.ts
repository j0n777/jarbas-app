/** The last `capacity` samples (the wake word looks back 1.5 s when speech starts). Fixed storage, no per-push allocation. */
export class RingBuffer {
  readonly #buf: Float32Array;
  #write = 0;
  #filled = 0;

  constructor(capacity: number) {
    const cap = Number.isFinite(capacity) ? Math.floor(capacity) : 1;
    this.#buf = new Float32Array(Math.max(1, cap));
  }

  get length(): number {
    return this.#filled;
  }

  push(samples: Float32Array): void {
    const cap = this.#buf.length;
    const src = samples.length > cap ? samples.subarray(samples.length - cap) : samples;
    const n = src.length;
    if (n === 0) return;
    const first = Math.min(n, cap - this.#write);
    this.#buf.set(src.subarray(0, first), this.#write);
    if (n > first) this.#buf.set(src.subarray(first), 0);
    this.#write = (this.#write + n) % cap;
    this.#filled = Math.min(cap, this.#filled + n);
  }

  /** Oldest to newest (a copy). */
  read(): Float32Array {
    const cap = this.#buf.length;
    const out = new Float32Array(this.#filled);
    const start = (this.#write - this.#filled + cap) % cap;
    const first = Math.min(this.#filled, cap - start);
    out.set(this.#buf.subarray(start, start + first), 0);
    if (this.#filled > first) out.set(this.#buf.subarray(0, this.#filled - first), first);
    return out;
  }

  clear(): void {
    this.#write = 0;
    this.#filled = 0;
  }
}
