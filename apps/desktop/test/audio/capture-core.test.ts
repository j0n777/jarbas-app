import { describe, expect, it } from 'vitest';
import { blocks, clap, mixAt, noise, speechLike } from '../../../../packages/voice/test/signals';
import { CaptureCore, type WorkletOut } from '../../src/audio/capture-core';
import { INJECT_NOISE_FLOOR_DB, noiseFloor } from '../../src/audio/inject';

/** Feeds a whole signal in 128-sample render quanta; returns everything the worklet posted to the page. */
function run(core: CaptureCore, out: WorkletOut[], signal: Float32Array): WorkletOut[] {
  const start = out.length;
  for (const b of blocks(signal, 128)) core.process(b);
  return out.slice(start);
}
function make() {
  const out: WorkletOut[] = [];
  const transfers: Transferable[][] = [];
  const core = new CaptureCore(16_000, (m, t) => {
    out.push(m);
    if (t) transfers.push(t);
  });
  return { core, out, transfers };
}
const floor = (ms: number) => noise(ms, 0.001 * Math.sqrt(3), 5); // -60 dBFS rms
const frames = (msgs: WorkletOut[]) => msgs.filter((m): m is Extract<WorkletOut, { t: 'frame' }> => m.t === 'frame');

describe('CaptureCore (the AudioWorklet stage 1: energy, claps, 512-sample frames)', () => {
  it('outside a turn, a quiet room: continuous frames to the PAGE (none above, none captured), each with its level; nothing else', () => {
    const { core, out } = make();
    const got = run(core, out, floor(3000));
    // the wake word's look-back needs continuous audio; none of it is marked for main
    expect(frames(got).length).toBe(Math.floor(48_000 / 512));
    expect(frames(got).some((f) => f.above || f.captured)).toBe(false);
    for (const f of frames(got)) expect(f.levelDb).toBeLessThan(-50);
    // no separate mic-level post (final fix wave M4: nothing shows one)
    expect(got.every((m) => m.t === 'frame')).toBe(true);
  });

  it('sound above the background is marked above (the page runs Silero only then); the quiet after is not', () => {
    const { core, out } = make();
    run(core, out, floor(2000));
    const speech = frames(run(core, out, speechLike(500)));
    expect(speech.every((f) => f.samples.length === 512)).toBe(true);
    expect(speech.filter((f) => f.above).length).toBeGreaterThan(5);
    expect(speech.some((f) => f.captured)).toBe(false); // recorded outside a turn: never PCM for main
    run(core, out, floor(300));
    const after = frames(run(core, out, floor(700)));
    expect(after.length).toBeGreaterThan(15);
    expect(after.some((f) => f.above)).toBe(false);
  });

  it('capture on: every 512 samples one captured frame, the first one right away; off again: none captured', () => {
    const { core, out, transfers } = make();
    run(core, out, floor(2000));
    core.control({ capture: true });
    const first = frames(run(core, out, floor(32)));
    expect(first).toHaveLength(1);
    const got = frames(run(core, out, floor(1024)));
    expect(got).toHaveLength(32);
    expect(got.every((f) => f.samples.length === 512 && !f.above && f.captured)).toBe(true);
    expect(transfers.length).toBeGreaterThanOrEqual(33); // frames are transferred, not shared
    core.control({ capture: false });
    expect(frames(run(core, out, floor(1024))).some((f) => f.captured)).toBe(false);
  });

  it('two claps over the injected −60 dBFS floor are detected; claps off → nothing', () => {
    expect(noiseFloor(16_000).length).toBe(16_000);
    const level = 20 * Math.log10(Math.sqrt(noiseFloor(16_000).reduce((s, v) => s + v * v, 0) / 16_000));
    expect(Math.abs(level - INJECT_NOISE_FLOOR_DB)).toBeLessThan(1);
    const signal = mixAt(mixAt(floor(3000), clap(0.8, 3), 1500), clap(0.8, 4), 1800);
    const a = make();
    const got = run(a.core, a.out, signal).filter((m) => m.t === 'clap');
    expect(got).toHaveLength(1);
    expect((got[0] as { peakDb: number }).peakDb).toBeGreaterThan(-20);
    const b = make();
    b.core.control({ claps: false });
    expect(run(b.core, b.out, signal).filter((m) => m.t === 'clap')).toEqual([]);
  });

  it('ignores malformed control messages', () => {
    const { core, out } = make();
    core.control({ capture: 'yes' });
    core.control(null);
    core.control({ clapSensitivity: Number.NaN });
    expect(frames(run(core, out, floor(1000))).some((f) => f.captured)).toBe(false);
  });
});
