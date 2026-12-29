import { SAMPLE_RATE, encodeWav } from '@jarbas/voice';

/** The longest clip ever written (the window refuses more than 4 s; the assistant asks for 2 s). */
export const CLIP_MAX_SAMPLES = 4 * SAMPLE_RATE;
/** record.py's rule: a clip whose peak stays under 1 % of full scale recorded nothing. */
export const SILENT_PEAK = 0.01;

/** A clip as the training reads it: 16 kHz, 16-bit PCM, mono (encodeWav's 44-byte header). */
export function clipWav(pcm: Int16Array): Uint8Array {
  if (pcm.length === 0 || pcm.length > CLIP_MAX_SAMPLES) throw new Error('clipe com tamanho inválido');
  return encodeWav(pcm, SAMPLE_RATE);
}

/** Reads back a clip the app wrote — exactly that header and format; anything else is undefined. */
export function readClipWav(b: Uint8Array): Int16Array | undefined {
  if (b.byteLength < 46) return undefined;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o: number) => String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || tag(12) !== 'fmt ' || tag(36) !== 'data') return undefined;
  if (v.getUint32(16, true) !== 16 || v.getUint16(20, true) !== 1 || v.getUint16(22, true) !== 1) return undefined;
  if (v.getUint32(24, true) !== SAMPLE_RATE || v.getUint16(34, true) !== 16) return undefined;
  const bytes = v.getUint32(40, true);
  if (bytes === 0 || bytes % 2 !== 0 || bytes > CLIP_MAX_SAMPLES * 2 || 44 + bytes !== b.byteLength) return undefined;
  const out = new Int16Array(bytes / 2);
  for (let i = 0; i < out.length; i++) out[i] = v.getInt16(44 + i * 2, true);
  return out;
}

/** Peak of a clip in [0, 1]. */
export function clipPeak(pcm: Int16Array): number {
  let m = 0;
  for (const s of pcm) m = Math.max(m, Math.abs(s));
  return m / 32768;
}
