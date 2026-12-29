import { floatToInt16 } from '@jarbas/voice';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AudioConfig, AudioPipeline, METER_EVERY_FRAMES } from '../../src/audio/pipeline';
import { AudioToMain, RECORD_DEADLINE_SLACK_MS } from '../../src/shared/audio-ipc';

const base: AudioConfig = {
  type: 'config',
  capture: false,
  muted: false,
  wakeWord: true,
  claps: true,
  wakeSensitivity: 0.5,
  clapSensitivity: 0.5,
  inputDeviceId: null,
  outputDeviceId: null,
  source: 'inject',
  epoch: 0,
};
type Recorded = Extract<AudioToMain, { type: 'recorded' }>;
type Failed = Extract<AudioToMain, { type: 'record_failed' }>;
function make(c: Partial<AudioConfig> = {}, configure = true) {
  const sent: AudioToMain[] = [];
  const p = new AudioPipeline({ send: (m) => void sent.push(m), toWorklet: () => {}, outputDb: () => -120 });
  if (configure) p.configure({ ...base, ...c });
  return { p, sent, of: (type: AudioToMain['type']) => sent.filter((m) => m.type === type) };
}
const frame = (v: number) => new Float32Array(512).fill(v);
/** Feeds `n` worklet frames of value `v` at `levelDb`. */
function feed(p: AudioPipeline, n: number, v = 0.25, levelDb = -12, captured = false) {
  for (let i = 0; i < n; i++) p.onWorklet({ t: 'frame', samples: frame(v), levelDb, above: false, captured });
}
const reasons = (t: ReturnType<typeof make>) => (t.of('record_failed') as Failed[]).map((m) => m.reason);
const clips = (t: ReturnType<typeof make>) => t.of('recorded') as Recorded[];

afterEach(() => {
  vi.useRealTimers();
});

describe('record {id, ms} (Plan 3B.1 §1: one clip, only when main asks, never during a turn)', () => {
  it('2000 ms → exactly 32 000 samples in one `recorded` echoing the id, after 63 frames, then nothing more', () => {
    const t = make();
    t.p.record(2000, 7);
    feed(t.p, 62);
    expect(t.of('recorded')).toHaveLength(0);
    feed(t.p, 1);
    const rec = clips(t);
    expect(rec).toHaveLength(1);
    expect(rec[0]?.id).toBe(7);
    const pcm = rec[0]!.pcm;
    expect(pcm).toBeInstanceOf(Int16Array);
    expect(pcm.length).toBe(32_000);
    expect(pcm[0]).toBe(floatToInt16(frame(0.25))[0]);
    expect(AudioToMain.safeParse(rec[0]).success).toBe(true);
    feed(t.p, 100);
    expect(t.of('recorded')).toHaveLength(1);
    // nothing else crossed: no pcm frames (that is a turn's shape), no failure, no level (the meter is off)
    expect(t.of('pcm')).toHaveLength(0);
    expect(t.of('record_failed')).toHaveLength(0);
    expect(t.of('level')).toHaveLength(0);
  });

  it('only the frames after the request: earlier audio never enters the clip', () => {
    const t = make();
    feed(t.p, 40, 0.5);
    t.p.record(500, 1);
    feed(t.p, 16, 0.1);
    const pcm = clips(t)[0]!.pcm;
    expect(pcm.length).toBe(8000);
    expect(pcm.every((s) => s === floatToInt16(frame(0.1))[0])).toBe(true);
  });

  it('record is refused during a turn, while muted, before a config, twice at once and outside 0.5–4 s (id echoed)', () => {
    const turn = make({ capture: true });
    turn.p.record(2000, 1);
    feed(turn.p, 80);
    expect(reasons(turn)).toEqual(['turn']);
    expect(turn.of('recorded')).toHaveLength(0);
    const muted = make({ muted: true });
    muted.p.record(2000, 2);
    expect(muted.of('record_failed')).toEqual([{ type: 'record_failed', id: 2, reason: 'muted' }]);
    const early = make({}, false);
    early.p.record(2000, 3);
    expect(reasons(early)).toEqual(['not_ready']);
    const twice = make();
    twice.p.record(2000, 4);
    twice.p.record(2000, 5);
    // the refusal names the refused request; the first clip goes on
    expect(twice.of('record_failed')).toEqual([{ type: 'record_failed', id: 5, reason: 'busy' }]);
    feed(twice.p, 63);
    expect(clips(twice).map((m) => m.id)).toEqual([4]);
    const long = make();
    long.p.record(4001, 6);
    long.p.record(499, 6);
    long.p.record(1000.5, 6);
    long.p.record(Number.NaN, 6);
    expect(reasons(long)).toEqual(['length', 'length', 'length', 'length']);
    feed(long.p, 200);
    expect(long.of('recorded')).toHaveLength(0);
    // an id main could not have sent gets no answer and starts nothing
    const badId = make();
    for (const id of [0, -1, 1.5, 1_000_000_001, Number.NaN]) badId.p.record(1000, id);
    feed(badId.p, 64);
    expect(badId.sent).toEqual([]);
    // positive control: the 4 s maximum is accepted
    const max = make();
    max.p.record(4000, 1_000_000_000);
    feed(max.p, 125);
    expect(clips(max)[0]?.pcm.length).toBe(64_000);
    expect(AudioToMain.safeParse(clips(max)[0]).success).toBe(true);
    // every refusal is a valid strict message
    for (const t of [turn, muted, early, twice, long]) for (const m of t.of('record_failed')) expect(AudioToMain.safeParse(m).success).toBe(true);
  });

  it('a turn, mute or a graph restart in the middle of a clip fails it (nothing recorded)', () => {
    for (const interrupt of [
      (p: AudioPipeline) => p.configure({ ...base, capture: true }),
      (p: AudioPipeline) => p.configure({ ...base, muted: true }),
      (p: AudioPipeline) => p.resetStreams(),
    ]) {
      const t = make();
      t.p.record(2000, 9);
      feed(t.p, 30);
      interrupt(t.p);
      feed(t.p, 60);
      expect(t.of('record_failed')).toEqual([{ type: 'record_failed', id: 9, reason: 'interrupted' }]);
      expect(t.of('recorded')).toHaveLength(0);
    }
  });

  it('a frame the worklet captured for a turn, delivered after the turn closed, never enters a clip (review I1)', () => {
    const t = make();
    t.p.record(1000, 3);
    feed(t.p, 5);
    feed(t.p, 1, 0.9, -3, true);
    feed(t.p, 40);
    expect(t.of('record_failed')).toEqual([{ type: 'record_failed', id: 3, reason: 'interrupted' }]);
    expect(t.of('recorded')).toHaveLength(0);
    // …nor the meter
    const m = make();
    m.p.meter(true);
    feed(m.p, METER_EVERY_FRAMES * 2, 0.9, -3, true);
    expect(m.of('level')).toHaveLength(0);
  });

  it('a clip whose frames stop coming fails at ms + 2 s (wall clock), and only once', () => {
    vi.useFakeTimers();
    const t = make();
    t.p.record(2000, 11);
    feed(t.p, 10);
    vi.advanceTimersByTime(2000 + RECORD_DEADLINE_SLACK_MS - 1);
    expect(t.of('record_failed')).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(t.of('record_failed')).toEqual([{ type: 'record_failed', id: 11, reason: 'interrupted' }]);
    feed(t.p, 80);
    vi.advanceTimersByTime(10_000);
    expect(t.of('recorded')).toHaveLength(0);
    expect(t.of('record_failed')).toHaveLength(1);
    // a completed clip's deadline never fires; nor an interrupted one's (no second answer)
    const ok = make();
    ok.p.record(1000, 12);
    feed(ok.p, 32);
    ok.p.record(1000, 13);
    ok.p.resetStreams();
    vi.advanceTimersByTime(10_000);
    expect(ok.sent).toEqual([
      { type: 'recorded', id: 12, pcm: expect.any(Int16Array) },
      { type: 'record_failed', id: 13, reason: 'interrupted' },
    ]);
  });

  it('a config that changes nothing relevant (sensitivity) keeps the clip', () => {
    const t = make();
    t.p.record(1000, 1);
    feed(t.p, 10);
    t.p.configure({ ...base, wakeSensitivity: 0.7 });
    feed(t.p, 22); // 16 000 samples = 31.25 frames: the 32nd completes it
    expect(t.of('record_failed')).toHaveLength(0);
    expect(clips(t)[0]?.pcm.length).toBe(16_000);
  });

  it('clap wakes still cross during a clip (the assistant step check); main decides they open no turn', () => {
    const t = make();
    t.p.record(2000, 1);
    t.p.onWorklet({ t: 'clap', peakDb: -6 });
    feed(t.p, 63);
    expect(t.of('wake')).toHaveLength(1);
    expect(t.of('recorded')).toHaveLength(1);
  });
});

describe('meter {on} (spec 3B.1 §2 ②: ≤ 4 levels per second, only while on)', () => {
  it('off: no level; on: one level per 8 frames with the loudest frame; off again: none', () => {
    const t = make();
    feed(t.p, 40);
    expect(t.of('level')).toHaveLength(0);
    t.p.meter(true);
    feed(t.p, METER_EVERY_FRAMES - 1, 0.1, -30);
    feed(t.p, 1, 0.1, -9);
    expect(t.of('level')).toEqual([{ type: 'level', db: -9 }]);
    feed(t.p, METER_EVERY_FRAMES * 3, 0.1, -40);
    expect(t.of('level')).toHaveLength(4);
    // 8 frames × 32 ms = 256 ms: never more than 4 per second
    expect(METER_EVERY_FRAMES * 32).toBeGreaterThanOrEqual(250);
    t.p.meter(false);
    feed(t.p, 40);
    expect(t.of('level')).toHaveLength(4);
    for (const m of t.of('level')) expect(AudioToMain.safeParse(m).success).toBe(true);
    // the meter never sends audio
    expect(t.of('pcm')).toHaveLength(0);
    expect(t.of('recorded')).toHaveLength(0);
  });

  it('a level is a clamped finite number only', () => {
    const t = make();
    t.p.meter(true);
    feed(t.p, METER_EVERY_FRAMES, 0.1, Number.NEGATIVE_INFINITY);
    feed(t.p, METER_EVERY_FRAMES, 0.1, 50);
    expect(t.of('level')).toEqual([
      { type: 'level', db: -120 },
      { type: 'level', db: 20 },
    ]);
  });

  it('no level during a turn or while muted', () => {
    const turn = make({ capture: true });
    turn.p.meter(true);
    feed(turn.p, 40);
    expect(turn.of('level')).toHaveLength(0);
    const muted = make({ muted: true });
    muted.p.meter(true);
    feed(muted.p, 40);
    expect(muted.of('level')).toHaveLength(0);
  });
});
