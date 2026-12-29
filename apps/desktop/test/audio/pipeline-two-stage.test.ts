import { describe, expect, it } from 'vitest';
import {
  type AudioConfig,
  AudioPipeline,
  CANDIDATE_FIRST_FRAMES,
  CANDIDATE_LEAD_FRAMES,
  CANDIDATE_LONG_FRAMES,
  CANDIDATE_TRAIL_FRAMES,
  HISTORY_FRAMES,
  PRE_ROLL_LEAD_FRAMES,
  PRE_ROLL_MAX_FRAMES_2S,
  PRE_ROLL_WAIT_FRAMES,
} from '../../src/audio/pipeline';
import { WAKE_THRESHOLD, WAKE_THRESHOLD_MIN, WAKE_THRESHOLD_TWO_STAGE, wakeThreshold, wakeThresholdTwoStage } from '../../src/audio/wake';
import { AudioToMain, MainToAudio } from '../../src/shared/audio-ipc';

const base: AudioConfig = {
  type: 'config',
  capture: false,
  muted: false,
  wakeWord: true,
  claps: true,
  wakeSensitivity: 0.5,
  wakeTwoStage: true,
  clapSensitivity: 0.5,
  inputDeviceId: null,
  outputDeviceId: null,
  source: 'inject',
  epoch: 0,
};
type Cand = Extract<AudioToMain, { type: 'wake_candidate' }>;

/** Frame number n (1-based) carries the constant n/1000, so a clip says which frames it holds. */
function rig(score = 0, outputDb = -120) {
  const sent: AudioToMain[] = [];
  const p = new AudioPipeline({ send: (m) => void sent.push(m), toWorklet: () => {}, outputDb: () => outputDb });
  let prob = 0.1;
  let n = 0;
  p.setModels(
    { prob: async () => prob, reset: () => {} },
    { push: async (f) => Array.from({ length: Math.max(1, Math.floor(f.length / 1280)) }, () => score), reset: () => {} },
  );
  return {
    p,
    sent,
    cands: () => sent.filter((m): m is Cand => m.type === 'wake_candidate'),
    get frames() {
      return n;
    },
    /** `k` frames of speech (VAD 0.9) or silence (0.1). */
    async feed(k: number, speech: boolean, captured = false) {
      prob = speech ? 0.9 : 0.1;
      for (let i = 0; i < k; i++) {
        p.onWorklet({ t: 'frame', samples: new Float32Array(512).fill(++n / 1000), levelDb: -20, above: true, captured });
        if (i % 10 === 9) await p.idle();
      }
      await p.idle();
    },
  };
}
const first = (c: Cand) => Math.round((c.pcm[0]! / 32767) * 1000);

describe('two-stage word wake: stage 1 threshold and the schema', () => {
  it('the threshold: the two-stage default is far below the single stage; sensitivity moves both', () => {
    expect(wakeThresholdTwoStage(0.5)).toBeCloseTo(WAKE_THRESHOLD_TWO_STAGE);
    expect(wakeThresholdTwoStage(1)).toBeLessThan(wakeThresholdTwoStage(0.5));
    expect(wakeThresholdTwoStage(0)).toBeGreaterThan(wakeThresholdTwoStage(0.5));
    expect(wakeThresholdTwoStage(Number.NaN)).toBeCloseTo(WAKE_THRESHOLD_TWO_STAGE);
    expect(WAKE_THRESHOLD_TWO_STAGE).toBeLessThan(WAKE_THRESHOLD_MIN);
    expect(wakeThreshold(0.5)).toBe(WAKE_THRESHOLD);
    expect(wakeThreshold(1)).toBe(WAKE_THRESHOLD_MIN);
  });

  it('the schema: a candidate needs a clip of 0.2–7.5 s and nothing else; config accepts wakeTwoStage', () => {
    const ok = { type: 'wake_candidate', peakDb: -20, outputDb: -120, score: 0.5, pcm: new Int16Array(25_600) };
    expect(AudioToMain.safeParse(ok).success).toBe(true);
    expect(AudioToMain.safeParse({ ...ok, pcm: new Int16Array(112_000) }).success).toBe(true);
    expect(AudioToMain.safeParse({ ...ok, pcm: new Int16Array(100) }).success).toBe(false);
    expect(AudioToMain.safeParse({ ...ok, pcm: new Int16Array(125_000) }).success).toBe(false);
    expect(AudioToMain.safeParse({ ...ok, pcm: new Float32Array(25_600) }).success).toBe(false);
    expect(AudioToMain.safeParse({ ...ok, text: 'x' }).success).toBe(false);
    expect(AudioToMain.safeParse({ ...ok, score: 1.5 }).success).toBe(false);
    const { type: _t, ...cfg } = base;
    expect(MainToAudio.safeParse({ type: 'config', ...cfg }).success).toBe(true);
    expect(MainToAudio.safeParse({ type: 'config', ...cfg, wakeTwoStage: 'yes' }).success).toBe(false);
  });
});

describe('two-stage word wake: the speech-segment candidate (stage 1 only vouches)', () => {
  it('a short segment: no candidate while it runs; ONE at its end (+ the VAD hangover + the trail), with the whole word and its lead; score = the max stage-1 score (0 here)', async () => {
    const r = rig(0);
    r.p.configure(base);
    await r.feed(60, false);
    await r.feed(20, true); // frames 61–80; the start event comes on frame 62
    expect(r.cands()).toEqual([]);
    await r.feed(3 + CANDIDATE_TRAIL_FRAMES - 1, false); // the VAD's end (3 frames), then the trail minus one
    expect(r.cands()).toEqual([]);
    await r.feed(1, false);
    const c = r.cands();
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ peakDb: -20, outputDb: -120, score: 0, complete: true });
    // from the lead before the segment's first frame (61) to the trail after the VAD's end (83) + 5 = frame 88
    expect(first(c[0]!)).toBe(61 - CANDIDATE_LEAD_FRAMES);
    expect(c[0]!.pcm.length).toBe((88 - (61 - CANDIDATE_LEAD_FRAMES) + 1) * 512);
    expect(r.sent.some((m) => m.type === 'wake')).toBe(false);
    for (const m of r.sent) expect(AudioToMain.safeParse(m).success).toBe(true);
    // one candidate per segment: more silence sends nothing
    await r.feed(30, false);
    expect(r.cands()).toHaveLength(1);
  });

  it('a 3 s one-breath command: nothing while it runs (no 1.8 s mark), exactly ONE complete candidate at its end holding the whole segment', async () => {
    const r = rig(0);
    r.p.configure(base);
    await r.feed(60, false);
    await r.feed(94, true); // frames 61–154 (3 s)
    expect(r.cands()).toEqual([]);
    await r.feed(3 + CANDIDATE_TRAIL_FRAMES, false);
    const c = r.cands();
    expect(c).toHaveLength(1);
    expect(c[0]!.complete).toBe(true);
    expect(first(c[0]!)).toBe(61 - CANDIDATE_LEAD_FRAMES);
    expect(c[0]!.pcm.length).toBe((154 + 3 + CANDIDATE_TRAIL_FRAMES - (61 - CANDIDATE_LEAD_FRAMES) + 1) * 512);
    await r.feed(30, false);
    expect(r.cands()).toHaveLength(1);
  });

  it('a 6 s segment still fits whole: its clip is within the schema', async () => {
    const r = rig(0);
    r.p.configure(base);
    await r.feed(60, false);
    await r.feed(CANDIDATE_LONG_FRAMES - 5, true);
    await r.feed(3 + CANDIDATE_TRAIL_FRAMES, false);
    const c = r.cands();
    expect(c).toHaveLength(1);
    expect(c[0]!.complete).toBe(true);
    expect(AudioToMain.safeParse(c[0]).success).toBe(true);
  });

  it('a 7 s segment: exactly ONE candidate, at the 6 s mark, with only the first 1.8 s (+ lead), complete:false, none at its end', async () => {
    const r = rig(0);
    r.p.configure(base);
    await r.feed(60, false);
    await r.feed(CANDIDATE_LONG_FRAMES - 2, true); // frames 61–246: the start event is frame 62, the mark is frame 249
    expect(r.cands()).toEqual([]);
    await r.feed(3, true);
    const c = r.cands();
    expect(c).toHaveLength(1);
    expect(c[0]!.complete).toBe(false); // the segment is still running: not the whole utterance
    expect(first(c[0]!)).toBe(61 - CANDIDATE_LEAD_FRAMES);
    expect(c[0]!.pcm.length).toBe((62 + CANDIDATE_FIRST_FRAMES - 1 - (61 - CANDIDATE_LEAD_FRAMES) + 1) * 512);
    await r.feed(40, true);
    await r.feed(20, false);
    expect(r.cands()).toHaveLength(1);
  });

  it('stage 1 firing mid-segment sends nothing at once: the candidate waits for the segment end and carries the score', async () => {
    const r = rig(0.9);
    r.p.configure(base);
    await r.feed(60, false);
    await r.feed(20, true);
    expect(r.cands()).toEqual([]);
    await r.feed(3 + CANDIDATE_TRAIL_FRAMES, false);
    expect(r.cands()).toHaveLength(1);
    expect(r.cands()[0]!.score).toBeCloseTo(0.9);
  });

  it('a click (shorter than 250 ms) sends nothing — unless stage 1 vouched for it', async () => {
    const quiet = rig(0);
    quiet.p.configure(base);
    await quiet.feed(60, false);
    await quiet.feed(4, true);
    await quiet.feed(20, false);
    expect(quiet.cands()).toEqual([]);
    const vouched = rig(0.9);
    vouched.p.configure(base);
    await vouched.feed(60, false);
    await vouched.feed(4, true);
    await vouched.feed(20, false);
    expect(vouched.cands()).toHaveLength(1);
  });

  it('single-stage (wakeTwoStage off): the old `wake {by: word}` at the trigger with no audio; a 0.4 score wakes nothing at 0.95', async () => {
    const hi = rig(0.99);
    hi.p.configure({ ...base, wakeTwoStage: undefined });
    await hi.feed(60, false);
    await hi.feed(4, true);
    expect(hi.sent).toEqual([{ type: 'wake', by: 'word', peakDb: -20, outputDb: -120 }]);
    const lo = rig(0.4);
    lo.p.configure({ ...base, wakeTwoStage: false });
    await lo.feed(60, false);
    await lo.feed(40, true);
    await lo.feed(20, false);
    expect(lo.sent).toEqual([]);
  });

  it('while the Jarbas speaks, a voice that beats its output by the echo margin is a candidate (barge-in); a quieter one is its echo', async () => {
    // the frames are at -20 dB: output at -40 leaves 20 dB of margin, output at -25 only 5
    const loud = rig(0.9, -40);
    loud.p.configure(base);
    loud.p.playback(true);
    await loud.feed(60, false);
    await loud.feed(30, true);
    await loud.feed(20, false);
    expect(loud.cands()).toHaveLength(1);
    const echo = rig(0.9, -25);
    echo.p.configure(base);
    echo.p.playback(true);
    await echo.feed(60, false);
    await echo.feed(30, true);
    await echo.feed(20, false);
    expect(echo.cands()).toEqual([]);
  });

  it('no candidate during a turn, while muted, with the wake word off, or while the Jarbas is speaking at its own level', async () => {
    for (const [name, cfg] of [
      ['turn', { ...base, capture: true }],
      ['muted', { ...base, muted: true }],
      ['wake word off', { ...base, wakeWord: false }],
    ] as const) {
      const r = rig(0.9);
      r.p.configure(cfg);
      await r.feed(60, false);
      await r.feed(30, true);
      await r.feed(20, false);
      expect(r.cands(), name).toEqual([]);
    }
    const r = rig(0.9, -22);
    r.p.configure(base);
    r.p.playback(true);
    await r.feed(60, false);
    await r.feed(30, true);
    await r.feed(20, false);
    expect(r.cands(), 'playback').toEqual([]);
    // the segment was consumed: playback ending later does not resurrect it
    r.p.playback(false);
    await r.feed(5, false);
    expect(r.cands()).toEqual([]);
    // and the next segment is a candidate again
    await r.feed(30, true);
    await r.feed(20, false);
    expect(r.cands()).toHaveLength(1);
  });

  it('pre-roll: a segment past 6 s — candidate at the 6 s mark, verified ~1.2 s later — still hands the turn the audio from PRE_ROLL_MAX_FRAMES_2S before the candidate (the history keeps it)', async () => {
    expect(PRE_ROLL_MAX_FRAMES_2S + PRE_ROLL_WAIT_FRAMES).toBeLessThanOrEqual(HISTORY_FRAMES);
    const r = rig(0);
    r.p.configure(base);
    await r.feed(60, false);
    await r.feed(CANDIDATE_LONG_FRAMES + 1, true); // the candidate goes at frame 249 (segment start = frame 62)
    expect(r.cands()).toHaveLength(1);
    await r.feed(38, true); // ~1.2 s of verification, the speaker still talking
    // main verified: the turn opens
    r.p.configure({ ...base, capture: true });
    await r.feed(1, true, true);
    const pre = r.sent.filter((m): m is Extract<AudioToMain, { type: 'pcm' }> => m.type === 'pcm' && m.pre === true);
    const startNo = 62;
    const sendNo = startNo + CANDIDATE_LONG_FRAMES - 1;
    expect(Math.round((pre[0]!.samples[0]! / 32767) * 1000)).toBe(Math.max(startNo - PRE_ROLL_LEAD_FRAMES, sendNo - PRE_ROLL_MAX_FRAMES_2S));
    expect(pre.at(-1)!.samples[0]).toBeGreaterThan(0);
    // main's drop (a refusal) clears it
    const d = rig(0);
    d.p.configure(base);
    await d.feed(60, false);
    await d.feed(CANDIDATE_LONG_FRAMES + 1, true);
    d.p.dropPreroll();
    d.p.configure({ ...base, capture: true });
    await d.feed(1, true, true);
    expect(d.sent.some((m) => m.type === 'pcm' && m.pre === true)).toBe(false);
  });

  it('a second candidate does not replace the pre-roll of the one main is still verifying', async () => {
    const r = rig(0);
    r.p.configure(base);
    await r.feed(60, false);
    await r.feed(20, true); // segment A: starts at frame 62
    await r.feed(3 + CANDIDATE_TRAIL_FRAMES, false);
    await r.feed(20, true); // segment B, right after: A's pre-roll is still pending
    await r.feed(3 + CANDIDATE_TRAIL_FRAMES, false);
    expect(r.cands()).toHaveLength(2);
    r.p.configure({ ...base, capture: true });
    await r.feed(1, true, true);
    const pre = r.sent.filter((m): m is Extract<AudioToMain, { type: 'pcm' }> => m.type === 'pcm' && m.pre === true);
    expect(Math.round((pre[0]!.samples[0]! / 32767) * 1000)).toBe(62 - PRE_ROLL_LEAD_FRAMES);
  });
});
