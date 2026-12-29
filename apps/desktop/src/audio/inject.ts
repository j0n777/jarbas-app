/** Test-only injected audio (source 'inject'): a real microphone is never digital silence, so a floor runs underneath. */
export const INJECT_NOISE_FLOOR_DB = -60;

/** `length` samples of uniform white noise at INJECT_NOISE_FLOOR_DB rms (peak = rms · √3). */
export function noiseFloor(length: number, random: () => number = Math.random): Float32Array {
  const peak = 10 ** (INJECT_NOISE_FLOOR_DB / 20) * Math.sqrt(3);
  const out = new Float32Array(length);
  for (let i = 0; i < out.length; i++) out[i] = (random() * 2 - 1) * peak;
  return out;
}
