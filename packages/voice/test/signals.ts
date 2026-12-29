/** Deterministic synthetic audio for the voice tests (16 kHz mono floats in [-1, 1]). */
export const SR = 16_000;

/** mulberry32: a tiny seeded PRNG so every run sees the same noise. */
export function prng(seed = 1): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const samples = (ms: number) => Math.round((ms * SR) / 1000);

/** Uniform white noise of peak `amp` (rms = amp / √3). */
export function noise(ms: number, amp: number, seed = 11): Float32Array {
  const r = prng(seed);
  const out = new Float32Array(samples(ms));
  for (let i = 0; i < out.length; i++) out[i] = (r() * 2 - 1) * amp;
  return out;
}

/** A quiet room: low white noise. */
export const silence = (ms: number, seed = 7): Float32Array => noise(ms, 0.003, seed);

/** One hand clap: 40 ms of noise with a 6 ms exponential decay. */
export function clap(amp = 0.8, seed = 3): Float32Array {
  const r = prng(seed);
  const out = new Float32Array(samples(40));
  for (let i = 0; i < out.length; i++) out[i] = (r() * 2 - 1) * amp * Math.exp(-i / (0.006 * SR));
  return out;
}

/**
 * A clap as a real mic hears it: noise of peak `amp` with an exponential decay of time constant `tauMs`, plus a slower
 * tail `tailDb` below the peak whose envelope falls by e every `tailMs / 3` (AGC release, noise suppression, room
 * reverberation). 1 ms attack. Lasts until the tail is ~50 dB down.
 */
export function roomClap(amp: number, tauMs: number, tailDb: number, tailMs: number, seed = 5): Float32Array {
  const r = prng(seed);
  const out = new Float32Array(samples(Math.max(40, 8 * tauMs, 2 * tailMs)));
  const tail = Math.pow(10, tailDb / 20);
  const attack = samples(1);
  for (let i = 0; i < out.length; i++) {
    const t = (i * 1000) / SR;
    let env = Math.exp(-t / tauMs) + tail * Math.exp(-t / (tailMs / 3));
    if (i < attack) env *= i / attack;
    out[i] = (r() * 2 - 1) * amp * env;
  }
  return out;
}

/** A key or mouse-button click: noise of peak `amp` decaying with time constant `tauMs` (1–6 ms), 0.5 ms attack. */
export function click(amp: number, tauMs: number, seed = 9): Float32Array {
  const r = prng(seed);
  const out = new Float32Array(samples(Math.max(20, 10 * tauMs)));
  const attack = samples(0.5);
  for (let i = 0; i < out.length; i++) {
    let env = Math.exp(-(i * 1000) / SR / tauMs);
    if (i < attack) env *= i / attack;
    out[i] = (r() * 2 - 1) * amp * env;
  }
  return out;
}

/** Vowel-like sound: harmonics of 140 Hz, 4 Hz amplitude modulation (depth 0.25), 25 ms attack. */
export function speechLike(ms: number, amp = 0.3): Float32Array {
  const out = new Float32Array(samples(ms));
  const attack = samples(25);
  for (let i = 0; i < out.length; i++) {
    const t = i / SR;
    const env = Math.min(1, i / attack) * (0.75 + 0.25 * Math.sin(2 * Math.PI * 4 * t));
    let v = 0;
    for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * 140 * h * t) / h;
    out[i] = (amp * env * v) / 2.45;
  }
  return out;
}

export function concat(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** `base` with `insert` mixed in starting at `ms` (clipped to [-1, 1]). */
export function mixAt(base: Float32Array, insert: Float32Array, ms: number): Float32Array {
  const out = base.slice();
  const start = samples(ms);
  for (let i = 0; i < insert.length && start + i < out.length; i++) out[start + i] = Math.max(-1, Math.min(1, out[start + i]! + insert[i]!));
  return out;
}

/** The signal cut in consecutive blocks (the AudioWorklet render quantum is 128). */
export function blocks(signal: Float32Array, size = 128): Float32Array[] {
  const out: Float32Array[] = [];
  for (let i = 0; i + size <= signal.length; i += size) out.push(signal.subarray(i, i + size));
  return out;
}
