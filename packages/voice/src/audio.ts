/** Capture format of the whole voice pipeline: 16 kHz mono. */
export const SAMPLE_RATE = 16_000;
/** One VAD frame: 512 samples = 32 ms (Silero's window at 16 kHz). */
export const FRAME_SAMPLES = 512;

/** Root mean square of a frame of float samples. */
export function rms(frame: ArrayLike<number>): number {
  if (frame.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i]!;
    sum += v * v;
  }
  return Math.sqrt(sum / frame.length);
}

/** Level in dBFS; silence (and a non-finite rms, e.g. a NaN sample) floors at -120 dB. */
export function toDb(r: number): number {
  return r > 1e-6 && Number.isFinite(r) ? 20 * Math.log10(r) : -120;
}

/** A mic level in dBFS as 0..1 for the orb (−60 dB and below → 0, −10 dB and above → 1; non-finite → 0). */
export function levelFromDb(db: number): number {
  if (!Number.isFinite(db)) return 0;
  return Math.max(0, Math.min(1, (db + 60) / 50));
}

export function floatToInt16(f: Float32Array): Int16Array {
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    const v = Math.max(-1, Math.min(1, f[i]!));
    out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
  }
  return out;
}

export function int16ToFloat(i16: Int16Array): Float32Array {
  const out = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) out[i] = i16[i]! / 32768;
  return out;
}

export function concatInt16(parts: readonly Int16Array[]): Int16Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Int16Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function writeTag(out: Uint8Array, o: number, s: string): void {
  for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i);
}

/** A PCM 16-bit mono WAV in memory (whisper-cli reads it from stdin; it never touches the disk). */
export function encodeWav(pcm: Int16Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const bytes = pcm.length * 2;
  const out = new Uint8Array(44 + bytes);
  const v = new DataView(out.buffer);
  writeTag(out, 0, 'RIFF');
  v.setUint32(4, 36 + bytes, true);
  writeTag(out, 8, 'WAVE');
  writeTag(out, 12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeTag(out, 36, 'data');
  v.setUint32(40, bytes, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, pcm[i]!, true);
  return out;
}
