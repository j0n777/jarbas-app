import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES, SAMPLE_RATE, concatInt16, encodeWav, floatToInt16, int16ToFloat, levelFromDb, rms, toDb } from '../src/audio';

describe('levelFromDb (the orb)', () => {
  it('−60 dB and below → 0, −10 dB and above → 1, linear between, junk → 0', () => {
    expect(levelFromDb(-120)).toBe(0);
    expect(levelFromDb(-60)).toBe(0);
    expect(levelFromDb(-35)).toBe(0.5);
    expect(levelFromDb(-10)).toBe(1);
    expect(levelFromDb(20)).toBe(1);
    expect(levelFromDb(Number.NaN)).toBe(0);
    expect(levelFromDb(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

describe('audio helpers', () => {
  it('frames are 32 ms at 16 kHz', () => {
    expect(SAMPLE_RATE).toBe(16_000);
    expect((FRAME_SAMPLES / SAMPLE_RATE) * 1000).toBe(32);
  });

  it('rms and dB', () => {
    expect(rms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
    expect(rms(new Float32Array(0))).toBe(0);
    expect(toDb(1)).toBeCloseTo(0);
    expect(toDb(0.1)).toBeCloseTo(-20);
    expect(toDb(0)).toBe(-120);
  });

  it('a non-finite level floors at -120 dB (a broken sample never poisons the models)', () => {
    expect(toDb(Number.NaN)).toBe(-120);
    expect(toDb(rms(new Float32Array([Number.NaN, 0])))).toBe(-120);
  });

  it('float ↔ int16 clips and round-trips', () => {
    expect(Array.from(floatToInt16(new Float32Array([0, 1, -1, 2, -2, 0.5])))).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
    expect(int16ToFloat(new Int16Array([16384]))[0]).toBeCloseTo(0.5);
    expect(Array.from(concatInt16([new Int16Array([1, 2]), new Int16Array([]), new Int16Array([3])]))).toEqual([1, 2, 3]);
  });

  it('encodes a 16-bit mono WAV (44-byte header, little endian)', () => {
    const wav = encodeWav(new Int16Array([1, -1, 300]), 16_000);
    const v = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const tag = (o: number) => String.fromCharCode(wav[o]!, wav[o + 1]!, wav[o + 2]!, wav[o + 3]!);
    expect(wav.byteLength).toBe(44 + 6);
    expect([tag(0), tag(8), tag(12), tag(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    expect(v.getUint32(4, true)).toBe(36 + 6);
    expect(v.getUint16(20, true)).toBe(1); // PCM
    expect(v.getUint16(22, true)).toBe(1); // mono
    expect(v.getUint32(24, true)).toBe(16_000);
    expect(v.getUint32(28, true)).toBe(32_000);
    expect(v.getUint16(34, true)).toBe(16);
    expect(v.getUint32(40, true)).toBe(6);
    expect(v.getInt16(48, true)).toBe(300);
  });
});
