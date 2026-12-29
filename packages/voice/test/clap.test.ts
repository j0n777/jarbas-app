import { describe, expect, it } from 'vitest';
import { rms, toDb } from '../src/audio';
import { CLAP_AFTER_MS, CLAP_MIN_GAP_MS, CLAP_TRIPLE_AFTER_MS, ClapDetector, type ClapEvent } from '../src/clap';
import { blocks, clap, click, concat, mixAt, noise, roomClap, silence, speechLike } from './signals';

/** Runs a whole signal through a fresh detector in 128-sample blocks; returns every event. */
function run(signal: Float32Array, sensitivity = 0.5): ClapEvent[] {
  return runWith(signal, { sensitivity });
}
function runWith(
  signal: Float32Array,
  o: { sensitivity?: number; playback?: boolean; size?: number; sampleRate?: number; triple?: boolean },
): ClapEvent[] {
  const d = new ClapDetector({ sensitivity: o.sensitivity ?? 0.5, sampleRate: o.sampleRate ?? 16_000, ...(o.triple ? { triple: true } : {}) });
  if (o.playback) d.setPlaybackActive(true);
  const out: ClapEvent[] = [];
  for (const b of blocks(signal, o.size ?? 128)) {
    const e = d.process(b);
    if (e) out.push(e);
  }
  return out;
}
/** `ms` of quiet room with claps of `amp` at the given instants. */
function claps(ms: number, at: number[], amp = 0.8): Float32Array {
  let s = silence(ms);
  at.forEach((t, i) => {
    s = mixAt(s, clap(amp, 3 + i), t);
  });
  return s;
}

describe('ClapDetector (spec §2: two onsets 150–700 ms apart, quiet before and after, 2 s cooldown)', () => {
  it('two claps 300 ms apart → exactly one event, after the quiet-after window', () => {
    const events = run(claps(2500, [800, 1100]));
    expect(events).toHaveLength(1);
    expect(events[0]!.atMs).toBeGreaterThanOrEqual(1100 + CLAP_AFTER_MS - 10);
    expect(events[0]!.atMs).toBeLessThan(1100 + CLAP_AFTER_MS + 100);
    expect(events[0]!.peakDb).toBeGreaterThan(-20);
    expect(events[0]!.claps).toBe(2);
  });

  it('one clap → nothing', () => {
    expect(run(claps(2500, [800]))).toEqual([]);
  });

  it('three claps → nothing (the third breaks the quiet after)', () => {
    expect(run(claps(3000, [800, 1100, 1400]))).toEqual([]);
  });

  it('four claps 300 ms apart → still nothing', () => {
    expect(run(claps(3500, [800, 1100, 1400, 1700]))).toEqual([]);
  });

  it('claps too close (70 ms) or too far (900 ms) → nothing', () => {
    // hotfix voz-palmas: the lower edge moved from 150 to 90 ms (fast human doubles are ~100–200 ms), so 100 ms now counts
    expect(run(claps(2500, [800, 870]))).toEqual([]);
    expect(run(claps(3000, [800, 1700]))).toEqual([]);
  });

  it('speech is never a clap (sustained, no fast decay)', () => {
    expect(run(concat(silence(800), speechLike(1500), silence(500), speechLike(800), silence(800)))).toEqual([]);
  });

  it('continuous noise is never a clap', () => {
    expect(run(concat(silence(800), noise(3000, 0.2, 5), silence(800)))).toEqual([]);
  });

  it('cooldown: a second double within 2 s is ignored, after it counts again', () => {
    expect(run(claps(4000, [800, 1100, 2000, 2300]))).toHaveLength(1);
    expect(run(claps(6000, [800, 1100, 3800, 4100]))).toHaveLength(2);
  });

  it('sensitivity: soft claps count only when sensitive', () => {
    const soft = claps(2500, [800, 1100], 0.04);
    expect(run(soft, 1)).toHaveLength(1);
    expect(run(soft, 0)).toEqual([]);
  });

  it('claps over quiet TTS-like playback report their peak (the controller gates echo by energy, Task 4)', () => {
    const playback = concat(silence(800), speechLike(3000, 0.01), silence(1000));
    const withClaps = mixAt(mixAt(playback, clap(0.9, 21), 1500), clap(0.9, 22), 1800);
    const events = run(withClaps);
    expect(events).toHaveLength(1);
    expect(events[0]!.peakDb).toBeGreaterThan(-15);
    // the playback alone is never a clap (it is what the echo gate compares against)
    expect(run(playback)).toEqual([]);
  });

  // --- controller rulings for Task 1 (beyond the brief) ---

  it('gap edges: 100, 140, 160 and 680 ms count; 70, 80 and 720 ms do not (CLAP_MIN_GAP_MS 90)', () => {
    // hotfix voz-palmas: 100 and 140 ms moved from "nothing" to "counts" with CLAP_MIN_GAP_MS 150 → 90 — for claps with
    // a clap's body (fix round 1): a bare 6 ms-decay burst under 150 ms is indistinguishable from a key's press +
    // release, so it does not count there (it does from 150 ms on, as before the hotfix)
    expect(CLAP_MIN_GAP_MS).toBe(90);
    const tailed = (at: number[]) => at.reduce((s, t, i) => mixAt(s, roomClap(0.5, 20, -14, 120, 40 + i), t), silence(2500));
    expect(run(tailed([800, 900]))).toHaveLength(1);
    expect(run(tailed([800, 940]))).toHaveLength(1);
    expect(run(claps(2500, [800, 900]))).toEqual([]);
    expect(run(claps(2500, [800, 940]))).toEqual([]);
    expect(run(claps(2500, [800, 960]))).toHaveLength(1);
    expect(run(claps(3000, [800, 1480]))).toHaveLength(1);
    expect(run(claps(2500, [800, 870]))).toEqual([]);
    expect(run(claps(2500, [800, 880]))).toEqual([]);
    expect(run(claps(3000, [800, 1520]))).toEqual([]);
  });

  // --- hotfix voz-palmas: real claps have a tail (AGC/NS release, room) that used to hide a fast second clap ---

  /** `ms` of quiet room with room-like claps at the given instants. */
  const roomClaps = (ms: number, at: number[], c: (seed: number) => Float32Array): Float32Array =>
    at.reduce((s, t, i) => mixAt(s, c(500 + i), t), silence(ms));

  it('fast double claps with a −14 dB / 120 ms tail (τ 20–30 ms) at 110–300 ms → exactly one event', () => {
    for (const tau of [20, 25, 30]) {
      for (const gap of [110, 130, 150, 200, 300]) {
        const s = roomClaps(3000, [800, 800 + gap], (seed) => roomClap(0.5, tau, -14, 120, seed));
        expect(run(s), `τ ${tau} ms gap ${gap} ms`).toHaveLength(1);
      }
    }
  });

  it('a 400 ms room tail (−20 dB) does not hide the second clap at ≥ 150 ms', () => {
    for (const gap of [150, 200, 300, 450]) {
      const s = roomClaps(3500, [800, 800 + gap], (seed) => roomClap(0.5, 20, -20, 400, seed));
      expect(run(s), `gap ${gap} ms`).toHaveLength(1);
    }
  });

  it('tailed claps 70 ms apart → nothing (one clap and its echo, below CLAP_MIN_GAP_MS)', () => {
    for (const tau of [20, 30]) expect(run(roomClaps(3000, [800, 870], (seed) => roomClap(0.5, tau, -14, 120, seed))), `τ ${tau}`).toEqual([]);
  });

  // --- fix round 1: a keystroke or a mouse click (press + release) is not a fast double clap ---

  /** A key press and its release `gap` ms later, `quieterDb` softer, each a `tauMs` click. */
  const keystroke = (at: number, gap: number, tauMs: number, quieterDb: number, seed: number) => (s: Float32Array) =>
    mixAt(mixAt(s, click(0.5, tauMs, seed), at), click(0.5 * Math.pow(10, -quieterDb / 20), tauMs, seed + 1), at + gap);

  it('press + release pairs (2–5 ms clicks, 80–130 ms apart, release 3–12 dB quieter) → no event, double or triple mode', () => {
    let seed = 700;
    for (const tauMs of [2, 3.5, 5]) {
      for (const gap of [80, 100, 115, 130]) {
        for (const quieterDb of [3, 6, 12]) {
          const s = keystroke(800, gap, tauMs, quieterDb, (seed += 2))(silence(3000));
          const label = `τ ${tauMs} ms gap ${gap} ms −${quieterDb} dB`;
          for (const sens of [0.5, 1]) expect(run(s, sens), `${label} s=${sens}`).toEqual([]);
          expect(runWith(s, { triple: true }), `${label} triple`).toEqual([]);
        }
      }
    }
    // two keystrokes in a row (four clicks) are neither a double nor a triple either
    const two = keystroke(1000, 110, 3, 6, 801)(keystroke(800, 100, 3, 6, 803)(silence(3500)));
    expect(run(two)).toEqual([]);
    expect(runWith(two, { triple: true })).toEqual([]);
  });

  it('a single mouse click (press + release ~95 ms, 1–4 ms clicks, release as loud or softer) → nothing', () => {
    let seed = 900;
    for (const tauMs of [1, 2.5, 4]) {
      for (const quieterDb of [0, 2, 8]) {
        const s = keystroke(800, 95, tauMs, quieterDb, (seed += 2))(silence(3000));
        expect(run(s), `τ ${tauMs} −${quieterDb}`).toEqual([]);
        expect(runWith(s, { triple: true }), `τ ${tauMs} −${quieterDb} triple`).toEqual([]);
      }
    }
  });

  it('positive control: the same fast gaps with real (tailed) claps of matching loudness still fire', () => {
    for (const gap of [110, 130]) {
      const s = roomClaps(3000, [800, 800 + gap], (seed) => roomClap(0.5, 20, -14, 120, seed));
      expect(run(s), `gap ${gap}`).toHaveLength(1);
    }
    // two claps 8 dB apart are not twins: on the fast path they do not count
    const uneven = mixAt(mixAt(silence(3000), roomClap(0.5, 20, -14, 120, 61), 800), roomClap(0.2, 20, -14, 120, 62), 920);
    expect(run(uneven)).toEqual([]);
  });

  it('triple mode: the relaxed path follows the LAST confirmed clap (a third clap > 700 ms after the first, inside a room tail)', () => {
    // 360 ms apart: the third lands 720 ms after the first, while the second's room tail still fills the mean
    const s = roomClaps(4000, [800, 1160, 1520], (seed) => roomClap(0.5, 20, -14, 400, seed));
    expect(runWith(s, { triple: true }).map((e) => e.claps)).toEqual([3]);
  });

  it('tailed claps: a single one, three or four in a row still never count', () => {
    const c = (seed: number) => roomClap(0.5, 25, -14, 120, seed);
    expect(run(roomClaps(3000, [800], c))).toEqual([]);
    expect(run(roomClaps(3500, [800, 950, 1100], c))).toEqual([]);
    expect(run(roomClaps(3500, [800, 1100, 1400, 1700], c))).toEqual([]);
  });

  it('claps over loud TTS playback (eco-gate input): with playback active a strong double fires with a peak far above it', () => {
    // ≈ -32 dBFS of playback at the mic: 23 dB over the room, the floor has not adapted to it yet
    const playback = concat(silence(800), speechLike(3500, 0.1), silence(1000));
    expect(runWith(playback, { playback: true })).toEqual([]);
    // (the playback's own start at 800 ms is an onset: claps begin > 700 ms after it)
    const withClaps = mixAt(mixAt(playback, clap(1, 31), 1800), clap(1, 32), 2100);
    const events = runWith(withClaps, { playback: true });
    expect(events).toHaveLength(1);
    // the controller compares this with the playback level (≥ 12 dB): it must sit well above the speech
    expect(events[0]!.peakDb).toBeGreaterThan(-32 + 12);
    // three claps over the playback still never count
    const three = mixAt(withClaps, clap(1, 33), 2400);
    expect(runWith(three, { playback: true })).toEqual([]);
    // control: the very same signal with playback off is not a clap (no quiet before; the bypass is playback-only)
    expect(run(withClaps)).toEqual([]);
  });

  it('two loud pops over someone talking (no playback) never fire, at any sensitivity', () => {
    const talk = concat(silence(800), speechLike(3500, 0.1), silence(1000));
    const pops = mixAt(mixAt(talk, clap(1, 71), 1800), clap(1, 72), 2100);
    for (const s of [0, 0.5, 1]) expect(run(pops, s)).toEqual([]);
  });

  it('drums over a music bed (no playback) never fire', () => {
    const bed = concat(silence(500), speechLike(9500, 0.1));
    let song = bed;
    for (let t = 1000, k = 0; t < 9500; t += 500, k++) song = mixAt(song, clap(1, 100 + k), t);
    for (const s of [0, 0.5, 1]) expect(run(song, s)).toEqual([]);
    // sparse hits (a pair, then 3 s apart) over the bed also never fire before the bed has become the floor
    let sparse = bed;
    for (const [k, t] of [1000, 1300, 4300, 4600, 7600, 7900].entries()) sparse = mixAt(sparse, clap(1, 200 + k), t);
    expect(run(sparse).filter((e) => e.atMs < 5500)).toEqual([]);
  });

  it('a steady beat (86–150 BPM) in a quiet room fires at most once, and only after the last beat', () => {
    for (const period of [450, 500, 600, 680]) {
      let s = silence(7500);
      let last = 0;
      for (let t = 500, k = 0; t < 6500; t += period, k++) {
        s = mixAt(s, clap(0.8, 300 + k), t);
        last = t;
      }
      const events = run(s);
      expect(events.length, `period ${period}`).toBeLessThanOrEqual(1);
      for (const e of events) expect(e.atMs, `period ${period}`).toBeGreaterThan(last);
    }
  });

  it('works for small blocks and other sample rates: 16 kHz × 32-sample blocks and 48 kHz × 128-sample blocks', () => {
    const s = claps(2500, [800, 1100]);
    expect(runWith(s, { size: 32 })).toHaveLength(1);
    expect(runWith(s, { size: 16 })).toHaveLength(1);
    const up = new Float32Array(s.length * 3);
    for (let i = 0; i < up.length; i++) up[i] = s[Math.floor(i / 3)]!;
    const at48 = runWith(up, { size: 128, sampleRate: 48_000 });
    expect(at48).toHaveLength(1);
    expect(Math.abs(at48[0]!.atMs - run(s)[0]!.atMs)).toBeLessThan(20);
    // and the negatives hold at 48 kHz too
    const three = claps(3000, [800, 1100, 1400]);
    const up3 = new Float32Array(three.length * 3);
    for (let i = 0; i < up3.length; i++) up3[i] = three[Math.floor(i / 3)]!;
    expect(runWith(up3, { size: 128, sampleRate: 48_000 })).toEqual([]);
  });

  // --- fix round 2: plosive syllables (re-rise guard) and the playback-relative eco-gate ---

  /** A plosive syllable: a short noise burst followed by a vowel. */
  const syllable = (burstMs: number, burstAmp: number, vowelMs: number): Float32Array =>
    concat(noise(burstMs, burstAmp, 17), speechLike(vowelMs, 0.3));

  it('"pa-pa" and "tá tá" (plosive burst + vowel) are never claps, at any sensitivity', () => {
    for (const burst of [0.1, 0.3]) {
      for (const burstMs of [12, 20]) {
        const papa = mixAt(mixAt(silence(2500), syllable(burstMs, burst, 180), 800), syllable(burstMs, burst, 180), 1100);
        for (const s of [0, 0.5, 1]) expect(run(papa, s), `pa-pa ${burst} ${burstMs} ms s=${s}`).toEqual([]);
      }
    }
    const tata = mixAt(mixAt(silence(2500), syllable(12, 0.3, 250), 800), syllable(12, 0.3, 250), 1300);
    for (const s of [0, 0.5, 1]) expect(run(tata, s), `tá tá s=${s}`).toEqual([]);
  });

  it('positive controls for the re-rise guard: real claps at the same timings, fast pairs and tiny blocks still fire', () => {
    expect(run(claps(2500, [800, 1100]))).toHaveLength(1);
    expect(run(claps(2500, [800, 1300]))).toHaveLength(1);
    for (const gap of [155, 160, 200, 300, 680]) expect(run(claps(3000, [800, 800 + gap])), `gap ${gap}`).toHaveLength(1);
    expect(runWith(claps(2500, [800, 1100]), { size: 16 })).toHaveLength(1);
  });

  /** TTS-like words: `amp` vowels of 300 ms separated by 100 ms gaps. */
  function words(ms: number, amp: number): Float32Array {
    const parts: Float32Array[] = [];
    for (let t = 0; t < ms; t += 400) parts.push(speechLike(300, amp), silence(100, 40 + t));
    return concat(...parts);
  }
  const ttsDb = toDb(Math.max(...blocks(speechLike(2000, 0.1)).map((b) => rms(b))));

  it('eco-gate: worded TTS (-28 dBFS) — a strong double clap barges in; TTS alone and claps only 6 dB above it do not', () => {
    const tts = concat(silence(800), words(4000, 0.1), silence(1000));
    const strong = mixAt(mixAt(tts, clap(1, 81), 800 + 1300), clap(1, 82), 800 + 1800);
    const events = runWith(strong, { playback: true });
    expect(events).toHaveLength(1);
    expect(events[0]!.peakDb).toBeGreaterThanOrEqual(ttsDb + 12);
    expect(runWith(tts, { playback: true })).toEqual([]);
    const weak = mixAt(mixAt(tts, clap(0.2, 83), 800 + 1300), clap(0.2, 84), 800 + 1800);
    const weakPeak = toDb(rms(weak.subarray(16 * 2100, 16 * 2100 + 128)));
    expect(weakPeak - ttsDb).toBeLessThan(8);
    expect(runWith(weak, { playback: true })).toEqual([]);
    // playback off: unchanged (no quiet before → nothing)
    expect(run(strong)).toEqual([]);
    expect(run(tts)).toEqual([]);
  });

  it('eco-gate: continuous TTS — claps right after it starts (+200/+500 ms) barge in; TTS alone does not', () => {
    const tts = concat(silence(800), speechLike(3000, 0.1), silence(1000));
    const strong = mixAt(mixAt(tts, clap(1, 91), 1000), clap(1, 92), 1300);
    expect(runWith(strong, { playback: true })).toHaveLength(1);
    expect(runWith(tts, { playback: true })).toEqual([]);
    const weak = mixAt(mixAt(tts, clap(0.2, 93), 1000), clap(0.2, 94), 1300);
    expect(runWith(weak, { playback: true })).toEqual([]);
    expect(run(strong)).toEqual([]);
    expect(run(tts)).toEqual([]);
  });

  it('eco-gate: barge-in over continuous TTS is reliable wherever the first clap lands (1400→1800 ms sweep: ≥ 8 of 9)', () => {
    const tts = concat(silence(800), speechLike(3500, 0.1), silence(1000));
    let fired = 0;
    for (let t = 1400; t <= 1800; t += 50) {
      const s = mixAt(mixAt(tts, clap(1, 110 + t), t), clap(1, 111 + t), t + 300);
      if (runWith(s, { playback: true }).length === 1) fired++;
    }
    expect(fired).toBeGreaterThanOrEqual(8);
  });

  it('eco-gate: the next TTS word starting right after a clap is not a "vowel" (the re-rise guard ignores playback-level rises)', () => {
    const tts = concat(silence(800), words(4000, 0.1), silence(1000));
    // each clap lands in a word gap, 80 ms before the next word starts
    const s = mixAt(mixAt(tts, clap(1, 95), 800 + 1520), clap(1, 96), 800 + 1920);
    expect(runWith(s, { playback: true })).toHaveLength(1);
  });

  it('startup digital silence does not deafen the detector', () => {
    const s = concat(new Float32Array(16_000 / 2), claps(2500, [800, 1100]));
    expect(run(s)).toHaveLength(1);
  });

  it('sensitivity clamps: Infinity is the most sensitive, -Infinity the least', () => {
    const soft = claps(2500, [800, 1100], 0.04);
    expect(run(soft, Number.POSITIVE_INFINITY)).toHaveLength(1);
    expect(run(soft, Number.NEGATIVE_INFINITY)).toEqual([]);
  });

  it('near-full-scale playback alone never fires, at any sensitivity', () => {
    const playback = concat(silence(800), speechLike(3500, 0.3), silence(1000));
    expect(run(playback, 0)).toEqual([]);
    expect(run(playback, 1)).toEqual([]);
  });

  it('soft claps buried in loud playback are not detected (the echo of a clap in the TTS would be the same)', () => {
    const playback = concat(silence(800), speechLike(3500, 0.3), silence(1000));
    const withClaps = mixAt(mixAt(playback, clap(0.05, 41), 1500), clap(0.05, 42), 1800);
    expect(run(withClaps)).toEqual([]);
  });

  it('background adaptation: after a loud passage the detector still hears a normal double clap once the room is quiet again', () => {
    const s = concat(silence(800), noise(4000, 0.1, 9), silence(6000));
    const withClaps = mixAt(mixAt(s, clap(0.8, 51), 9500), clap(0.8, 52), 9800);
    expect(run(withClaps)).toHaveLength(1);
    expect(run(s)).toEqual([]);
  });

  it('background adaptation: steady loud fan noise raises the bar — a double clap above it still counts, a soft one does not', () => {
    const fan = noise(8000, 0.05, 13);
    const loud = mixAt(mixAt(fan, clap(0.9, 61), 6000), clap(0.9, 62), 6300);
    const soft = mixAt(mixAt(fan, clap(0.06, 63), 6000), clap(0.06, 64), 6300);
    expect(run(loud)).toHaveLength(1);
    expect(run(soft, 1)).toEqual([]);
    expect(run(fan, 1)).toEqual([]);
  });

  it('setSensitivity changes the threshold on a live detector; non-finite values fall back to the default', () => {
    const soft = claps(2500, [800, 1100], 0.04);
    const d = new ClapDetector({ sensitivity: 0 });
    d.setSensitivity(1);
    let n = 0;
    for (const b of blocks(soft)) if (d.process(b)) n++;
    expect(n).toBe(1);
    const dNan = new ClapDetector({ sensitivity: Number.NaN });
    let m = 0;
    for (const b of blocks(claps(2500, [800, 1100]))) if (dNan.process(b)) m++;
    expect(m).toBe(1);
  });

  it('is deterministic and independent of the block size (128 vs 512 samples)', () => {
    const s = claps(2500, [800, 1100]);
    const a = run(s);
    expect(run(s)).toEqual(a);
    const d = new ClapDetector();
    const big: ClapEvent[] = [];
    for (const b of blocks(s, 512)) {
      const e = d.process(b);
      if (e) big.push(e);
    }
    expect(big).toHaveLength(1);
    expect(Math.abs(big[0]!.atMs - a[0]!.atMs)).toBeLessThan(64);
  });

  it('empty and NaN blocks are ignored without throwing', () => {
    const d = new ClapDetector();
    expect(d.process(new Float32Array(0))).toBeUndefined();
    expect(d.process(new Float32Array(128).fill(Number.NaN))).toBeUndefined();
    let n = 0;
    for (const b of blocks(claps(2500, [800, 1100]))) if (d.process(b)) n++;
    expect(n).toBe(1);
  });

  // --- Plan 3R: triple mode (a claps3 routine is enabled) ---

  it('triple on: three claps 300 ms apart → one event {claps: 3} after the quiet-after window, peak = the loudest', () => {
    const events = runWith(claps(3500, [800, 1100, 1400]), { triple: true });
    expect(events).toHaveLength(1);
    expect(events[0]!.claps).toBe(3);
    expect(events[0]!.atMs).toBeGreaterThanOrEqual(1400 + CLAP_AFTER_MS - 10);
    expect(events[0]!.atMs).toBeLessThan(1400 + CLAP_AFTER_MS + 100);
    expect(events[0]!.peakDb).toBeGreaterThan(-20);
    // other rhythms of a triple
    expect(runWith(claps(3500, [800, 1000, 1500]), { triple: true }).map((e) => e.claps)).toEqual([3]);
    expect(runWith(claps(4000, [800, 1450, 2100]), { triple: true }).map((e) => e.claps)).toEqual([3]);
  });

  it('triple on: two claps still count — one event {claps: 2}, delayed until a third could no longer come', () => {
    const events = runWith(claps(3000, [800, 1100]), { triple: true });
    expect(events).toHaveLength(1);
    expect(events[0]!.claps).toBe(2);
    expect(events[0]!.atMs).toBeGreaterThanOrEqual(1100 + CLAP_TRIPLE_AFTER_MS - 10);
    expect(events[0]!.atMs).toBeLessThan(1100 + CLAP_TRIPLE_AFTER_MS + 100);
    expect(CLAP_TRIPLE_AFTER_MS).toBe(850);
  });

  it('triple on: four claps → nothing; a steady beat → nothing; a third clap too close (70 ms) → nothing', () => {
    expect(runWith(claps(3500, [800, 1100, 1400, 1700]), { triple: true })).toEqual([]);
    let beat = silence(6000);
    for (let t = 500, k = 0; t < 4500; t += 500, k++) beat = mixAt(beat, clap(0.8, 400 + k), t);
    expect(runWith(beat, { triple: true })).toEqual([]);
    // hotfix voz-palmas: "too close" moved from 100 to 70 ms with CLAP_MIN_GAP_MS 90
    expect(runWith(claps(3000, [800, 1100, 1170]), { triple: true })).toEqual([]);
  });

  it('triple on: speech right after the second clap breaks the sequence (no event at all)', () => {
    const s = mixAt(claps(3500, [800, 1100]), speechLike(600, 0.3), 1300);
    expect(runWith(s, { triple: true })).toEqual([]);
  });

  it('triple off (the default): three claps are still nothing, and setTriple switches a live detector', () => {
    expect(run(claps(3500, [800, 1100, 1400]))).toEqual([]);
    const d = new ClapDetector();
    d.setTriple(true);
    const out: ClapEvent[] = [];
    for (const b of blocks(claps(3500, [800, 1100, 1400]))) {
      const e = d.process(b);
      if (e) out.push(e);
    }
    expect(out.map((e) => e.claps)).toEqual([3]);
    d.setTriple(false);
    for (const b of blocks(claps(3500, [800, 1100, 1400]))) expect(d.process(b)).toBeUndefined();
  });
});
