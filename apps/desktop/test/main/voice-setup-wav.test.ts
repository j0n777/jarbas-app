import { describe, expect, it } from 'vitest';
import { CLIP_MAX_SAMPLES, SILENT_PEAK, clipPeak, clipWav, readClipWav } from '../../src/main/voice/setup/wav';

const pcm = Int16Array.from({ length: 32_000 }, (_, i) => Math.round(9000 * Math.sin(i / 7)));

describe('clip WAV (spec 3B.1 §2 ③: 16 kHz, 16 bit, mono)', () => {
  it('the header: RIFF/WAVE, PCM, 1 channel, 16 000 Hz, 32 000 B/s, block 2, 16 bit, data size', () => {
    const b = clipWav(pcm);
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const tag = (o: number) => String.fromCharCode(...b.subarray(o, o + 4));
    expect(b.byteLength).toBe(44 + 64_000);
    expect(tag(0)).toBe('RIFF');
    expect(v.getUint32(4, true)).toBe(36 + 64_000);
    expect(tag(8)).toBe('WAVE');
    expect(tag(12)).toBe('fmt ');
    expect(v.getUint32(16, true)).toBe(16);
    expect(v.getUint16(20, true)).toBe(1);
    expect(v.getUint16(22, true)).toBe(1);
    expect(v.getUint32(24, true)).toBe(16_000);
    expect(v.getUint32(28, true)).toBe(32_000);
    expect(v.getUint16(32, true)).toBe(2);
    expect(v.getUint16(34, true)).toBe(16);
    expect(tag(36)).toBe('data');
    expect(v.getUint32(40, true)).toBe(64_000);
    expect(v.getInt16(44 + 2 * 5, true)).toBe(pcm[5]);
  });

  it('reads back only its own format', () => {
    const b = clipWav(pcm);
    expect(readClipWav(b)).toEqual(pcm);
    const stereo = b.slice();
    new DataView(stereo.buffer).setUint16(22, 2, true);
    expect(readClipWav(stereo)).toBeUndefined();
    const rate = b.slice();
    new DataView(rate.buffer).setUint32(24, 44_100, true);
    expect(readClipWav(rate)).toBeUndefined();
    expect(readClipWav(b.subarray(0, b.byteLength - 2))).toBeUndefined();
    expect(readClipWav(new Uint8Array(10))).toBeUndefined();
  });

  it('never more than 4 s nor an empty clip; the peak decides "nothing recorded"', () => {
    expect(() => clipWav(new Int16Array(CLIP_MAX_SAMPLES + 1))).toThrow();
    expect(() => clipWav(new Int16Array(0))).toThrow();
    expect(clipPeak(new Int16Array(100).fill(100))).toBeLessThan(SILENT_PEAK);
    expect(clipPeak(pcm)).toBeGreaterThan(0.25);
  });
});
