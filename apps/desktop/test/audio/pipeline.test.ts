import { describe, expect, it } from 'vitest';
import {
  type AudioConfig,
  AudioPipeline,
  HISTORY_FRAMES,
  MAX_PENDING_IDLE,
  PRE_ROLL_LEAD_FRAMES,
  PRE_ROLL_MAX_FRAMES,
  PRE_ROLL_WAIT_FRAMES,
  WAKE_TAIL_FRAMES,
} from '../../src/audio/pipeline';
import { AudioToMain } from '../../src/shared/audio-ipc';
import type { WorkletControl, WorkletOut } from '../../src/audio/capture-core';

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

/** A VAD that answers a scripted probability and records every frame it saw. */
function fakeVad(p = 0.9) {
  const seen: Float32Array[] = [];
  let prob = p;
  let resets = 0;
  return {
    seen,
    set: (v: number) => (prob = v),
    resets: () => resets,
    vad: {
      prob: async (f: Float32Array) => {
        seen.push(f);
        return prob;
      },
      reset: () => void resets++,
    },
  };
}
function fakeWake(score = 0.9) {
  const pushed: number[] = [];
  let s = score;
  return {
    pushed,
    set: (v: number) => (s = v),
    wake: {
      // one 80 ms score per 1280 samples, like the real pipeline
      push: async (f: Float32Array) => {
        pushed.push(f.length);
        return Array.from({ length: Math.max(1, Math.floor(f.length / 1280)) }, () => s);
      },
      reset: () => {},
    },
  };
}
function make() {
  const sent: AudioToMain[] = [];
  const toWorklet: WorkletControl[] = [];
  const p = new AudioPipeline({ send: (m) => void sent.push(m), toWorklet: (m) => void toWorklet.push(m), outputDb: () => -120 });
  return { p, sent, toWorklet };
}
const frame = (v = 0.1) => new Float32Array(512).fill(v);
/** `captured` defaults to what the worklet would stamp: the current config's capture flag. */
async function feed(p: AudioPipeline, n: number, above = true, levelDb = -30, captured = !!p.config?.capture && !p.config.muted) {
  // in real-time-sized batches (32 ms per frame): never more than the idle backlog bound in flight
  for (let i = 0; i < n; i++) {
    p.onWorklet({ t: 'frame', samples: frame(), levelDb, above, captured });
    if (i % 10 === 9) await p.idle();
  }
  await p.idle();
}
const types = (sent: AudioToMain[]) => [...new Set(sent.map((m) => m.type))];

describe('AudioPipeline (the hidden page: VAD, wake word, capture gating)', () => {
  it('no PCM ever leaves the window while capture is off — loud speech included', async () => {
    const { p, sent } = make();
    const v = fakeVad(0.95);
    p.setModels(v.vad, fakeWake(0.1).wake);
    p.configure(base);
    await feed(p, 200);
    // an old worklet's mic-level post (removed in the final fix wave, M4) crosses nothing either
    p.onWorklet({ t: 'level', db: -30 } as unknown as WorkletOut);
    expect(v.seen.length).toBe(200); // the VAD did run (the wake word needs it)
    expect(sent.some((m) => m.type === 'pcm')).toBe(false);
    expect(sent).toEqual([]);
  });

  it('capture on: one pcm message per frame, int16, with its VAD probability — Silero scores every frame, below the energy floor too (fix voz-real)', async () => {
    const { p, sent, toWorklet } = make();
    const v = fakeVad(0.8);
    p.setModels(v.vad, undefined);
    p.configure(base);
    p.configure({ ...base, capture: true });
    expect(toWorklet.at(-1)).toMatchObject({ capture: true });
    await feed(p, 3, true);
    await feed(p, 2, false, -70);
    const pcm = sent.filter((m): m is Extract<AudioToMain, { type: 'pcm' }> => m.type === 'pcm');
    expect(pcm.map((m) => m.prob)).toEqual([0.8, 0.8, 0.8, 0.8, 0.8]);
    expect(v.seen.length).toBe(5);
    expect(pcm.some((m) => 'pre' in m)).toBe(false);
    expect(pcm.every((m) => m.samples instanceof Int16Array && m.samples.length === 512)).toBe(true);
    expect(pcm[0]!.samples[0]).toBe(Math.round(0.1 * 32767));
    for (const m of sent) expect(AudioToMain.safeParse(m).success).toBe(true);
  });

  it('without the VAD model, frames during a turn still flow with prob 0 (the controller times the turn)', async () => {
    const { p, sent } = make();
    p.configure({ ...base, capture: true });
    await feed(p, 4);
    expect(sent.filter((m) => m.type === 'pcm').map((m) => (m as { prob: number }).prob)).toEqual([0, 0, 0, 0]);
  });

  it('capture off again (or mute) stops the PCM immediately, frames already queued included', async () => {
    const { p, sent } = make();
    p.setModels(fakeVad().vad, undefined);
    p.configure({ ...base, capture: true });
    await feed(p, 2);
    for (let i = 0; i < 5; i++) p.onWorklet({ t: 'frame', samples: frame(), levelDb: -30, above: true, captured: true });
    p.configure({ ...base, capture: false });
    await p.idle();
    expect(sent.filter((m) => m.type === 'pcm')).toHaveLength(2);
    p.configure({ ...base, capture: true, muted: true });
    await feed(p, 5);
    expect(sent.filter((m) => m.type === 'pcm')).toHaveLength(2);
    expect(types(sent.filter((m) => m.type !== 'level'))).toEqual(['pcm']); // (+ the turn's orb levels, voz-fluida)
  });

  it('the wake word: speech start runs the 1.5 s look-back, two scores in a row fire one `wake {by: word}`', async () => {
    const { p, sent } = make();
    const v = fakeVad(0.1);
    const w = fakeWake(0.99); // over the trained threshold (0.95)
    p.setModels(v.vad, w.wake);
    p.configure(base);
    await feed(p, 60); // ~1.9 s of quiet-ish frames fill the ring
    expect(w.pushed).toEqual([]);
    v.set(0.9);
    await feed(p, 2, true, -18); // speech start (2 frames over 0.5)
    expect(w.pushed[0]).toBe(24_000);
    const wakes = sent.filter((m) => m.type === 'wake');
    expect(wakes).toEqual([{ type: 'wake', by: 'word', peakDb: -18, outputDb: -120 }]);
    expect(AudioToMain.safeParse(wakes[0]).success).toBe(true);
    expect(sent.some((m) => m.type === 'pcm')).toBe(false);
  });

  it('post-roll: the wake word keeps scoring for WAKE_TAIL_FRAMES (≥ 8 chunks) after the VAD end, then stops — no PCM', async () => {
    const { p, sent } = make();
    const v = fakeVad(0.9);
    const w = fakeWake(0.1);
    p.setModels(v.vad, w.wake);
    p.configure(base);
    await feed(p, 4); // speech
    v.set(0); // silence: the VAD ends speech after 3 frames
    const before = w.pushed.length;
    await feed(p, 3 + WAKE_TAIL_FRAMES + 10);
    expect(WAKE_TAIL_FRAMES * 512).toBeGreaterThanOrEqual(8 * 1280);
    // 2 frames still "speaking" + the post-roll after the end; nothing after
    expect(w.pushed.length - before).toBe(2 + WAKE_TAIL_FRAMES);
    expect(sent.some((m) => m.type === 'pcm')).toBe(false);
  });

  it("a word wake's peakDb is the loudest frame the VAD scored as speech (prob ≥ 0.5) — not a loud low-prob frame, not the tail", async () => {
    const { p, sent } = make();
    const v = fakeVad(0.9);
    const w = fakeWake(0.1);
    p.setModels(v.vad, w.wake);
    p.configure(base);
    await feed(p, 3, true, -18); // the word (speech start; scores under the threshold)
    v.set(0.4); // still inside the segment (end level 0.35) but not speech: a door slam
    await feed(p, 2, true, -3);
    w.set(0.99);
    await feed(p, 2, true, -3);
    const wakes = sent.filter((m) => m.type === 'wake');
    expect(wakes).toEqual([{ type: 'wake', by: 'word', peakDb: -18, outputDb: -120 }]);
    // in the post-roll: the segment's peak, never the silence's level
    const { p: q, sent: qs } = make();
    const v2 = fakeVad(0.9);
    const w2 = fakeWake(0.1);
    q.setModels(v2.vad, w2.wake);
    q.configure(base);
    await feed(q, 3, true, -22);
    v2.set(0);
    await feed(q, 4, false, -70); // the VAD ends the segment; the post-roll scores
    w2.set(0.99);
    await feed(q, 2, false, -70);
    expect(qs.filter((m) => m.type === 'wake')).toEqual([{ type: 'wake', by: 'word', peakDb: -22, outputDb: -120 }]);
  });

  it('fix voz-real: a word wake hands the turn its pre-roll — from just before the speech segment, through the frames until capture — then the live frames', async () => {
    const { p, sent } = make();
    const v = fakeVad(0.1);
    const w = fakeWake(0.1);
    p.setModels(v.vad, w.wake);
    p.configure(base);
    // distinct samples per frame so the order can be checked: frame k carries the value k / 1000
    let k = 0;
    const push = async (n: number, captured: boolean) => {
      for (let i = 0; i < n; i++) p.onWorklet({ t: 'frame', samples: new Float32Array(512).fill(++k / 1000), levelDb: -30, above: true, captured });
      await p.idle();
    };
    await push(20, false); // quiet room: frames 1..20
    v.set(0.9);
    await push(6, false); // "Jarbas" — the VAD start event comes on frame 22
    w.set(0.99);
    await push(2, false); // two scores over the threshold: the wake fires on frame 28
    expect(sent.filter((m) => m.type === 'wake')).toHaveLength(1);
    expect(PRE_ROLL_LEAD_FRAMES * 512).toBeGreaterThanOrEqual(0.5 * 16_000 - 512); // ~0.5 s before the wake word
    w.set(0.1);
    await push(3, false); // main is still opening the turn: frames 29..31 are not captured
    expect(sent.some((m) => m.type === 'pcm')).toBe(false);
    p.configure({ ...base, capture: true });
    await push(2, true); // the turn's first frames: 32, 33
    const pcm = sent.filter((m): m is Extract<AudioToMain, { type: 'pcm' }> => m.type === 'pcm');
    const ids = pcm.map((m) => Math.round((m.samples[0]! / 32767) * 1000));
    const from = 22 - PRE_ROLL_LEAD_FRAMES;
    expect(ids).toEqual([...Array.from({ length: 31 - from + 1 }, (_, i) => from + i), 32, 33]);
    expect(pcm.map((m) => m.pre === true)).toEqual([...Array.from({ length: 31 - from + 1 }, () => true), false, false]);
    expect(pcm.slice(0, 2).map((m) => m.prob)).toEqual([0.1, 0.1]);
    for (const m of sent) expect(AudioToMain.safeParse(m).success).toBe(true);
    // once: the next turn has no pre-roll
    p.configure(base);
    await push(5, false);
    p.configure({ ...base, capture: true });
    await push(1, true);
    expect(sent.filter((m) => m.type === 'pcm').slice(-1).every((m) => !('pre' in m))).toBe(true);
    expect(sent.filter((m) => m.type === 'pcm')).toHaveLength(pcm.length + 1);
  });

  it('the pre-roll is capped by the history, dropped when no turn comes in time, and never follows a clap', async () => {
    expect(HISTORY_FRAMES * 512).toBeGreaterThanOrEqual(2 * 16_000);
    // a long speech segment: the pre-roll reaches back at most PRE_ROLL_MAX_FRAMES before the wake (review r1), well
    // inside the history; the wake's own frame follows
    expect(PRE_ROLL_MAX_FRAMES + PRE_ROLL_WAIT_FRAMES).toBeLessThanOrEqual(HISTORY_FRAMES);
    {
      const { p, sent } = make();
      const v = fakeVad(0.9);
      const w = fakeWake(0.1);
      p.setModels(v.vad, w.wake);
      p.configure(base);
      await feed(p, HISTORY_FRAMES + 40);
      w.set(0.99);
      await feed(p, 2);
      p.configure({ ...base, capture: true });
      await feed(p, 1);
      expect(sent.filter((m) => m.type === 'pcm' && m.pre)).toHaveLength(PRE_ROLL_MAX_FRAMES + 1);
    }
    // the turn never came within the wait: nothing of it leaves later
    {
      const { p, sent } = make();
      const v = fakeVad(0.9);
      const w = fakeWake(0.99);
      p.setModels(v.vad, w.wake);
      p.configure(base);
      await feed(p, 4); // speech start + scores over the threshold: one wake (refractory afterwards)
      expect(sent.filter((m) => m.type === 'wake')).toHaveLength(1);
      w.set(0.1);
      await feed(p, PRE_ROLL_WAIT_FRAMES + 1);
      p.configure({ ...base, capture: true }); // a follow-up turn, not this wake's
      await feed(p, 2);
      expect(sent.filter((m) => m.type === 'pcm')).toHaveLength(2);
      expect(sent.some((m) => m.type === 'pcm' && m.pre)).toBe(false);
    }
    // a clap after a word wake: the clap's turn carries no pre-roll
    {
      const { p, sent } = make();
      p.setModels(fakeVad(0.9).vad, fakeWake(0.99).wake);
      p.configure(base);
      await feed(p, 4);
      expect(sent.filter((m) => m.type === 'wake')).toHaveLength(1);
      p.onWorklet({ t: 'clap', peakDb: -6 });
      p.configure({ ...base, capture: true });
      await feed(p, 2);
      expect(sent.filter((m) => m.type === 'pcm')).toHaveLength(2);
      expect(sent.some((m) => m.type === 'pcm' && m.pre)).toBe(false);
    }
  });

  it('review r1: the pre-roll reaches back at most PRE_ROLL_MAX_FRAMES (~1.4 s) before the wake — 3 s of earlier speech never rides along', async () => {
    expect(PRE_ROLL_MAX_FRAMES * 512).toBeLessThanOrEqual(1.45 * 16_000);
    // the wake word's own length plus the 20-frame wake tail fit in it
    expect(PRE_ROLL_MAX_FRAMES).toBeGreaterThanOrEqual(WAKE_TAIL_FRAMES + 20);
    const { p, sent } = make();
    const v = fakeVad(0.9);
    const w = fakeWake(0.1);
    p.setModels(v.vad, w.wake);
    p.configure(base);
    let k = 0;
    const push = async (n: number, captured: boolean) => {
      for (let i = 0; i < n; i++) {
        p.onWorklet({ t: 'frame', samples: new Float32Array(512).fill(++k / 1000), levelDb: -30, above: true, captured });
        if (i % 10 === 9) await p.idle();
      }
      await p.idle();
    };
    await push(94, false); // 3 s of continuous speech (one segment) before the wake word fires
    w.set(0.99);
    await push(2, false); // the wake fires on frame 96
    expect(sent.filter((m) => m.type === 'wake')).toHaveLength(1);
    const wakeNo = k;
    w.set(0.1);
    await push(3, false); // main still opening the turn
    p.configure({ ...base, capture: true });
    await push(1, true);
    const pre = sent.filter((m): m is Extract<AudioToMain, { type: 'pcm' }> => m.type === 'pcm' && m.pre === true);
    const ids = pre.map((m) => Math.round((m.samples[0]! / 32767) * 1000));
    expect(ids[0]).toBe(wakeNo - PRE_ROLL_MAX_FRAMES);
    expect(ids.filter((n) => n < wakeNo).length).toBe(PRE_ROLL_MAX_FRAMES);
    expect(ids.at(-1)).toBe(k - 1);
  });

  it('review r1: main\'s drop_preroll (a refused word wake) discards the pending pre-roll — the next turn starts clean', async () => {
    const { p, sent } = make();
    p.setModels(fakeVad(0.9).vad, fakeWake(0.99).wake);
    p.configure(base);
    await feed(p, 4);
    expect(sent.filter((m) => m.type === 'wake')).toHaveLength(1);
    p.dropPreroll();
    p.configure({ ...base, capture: true }); // e.g. a follow-up window opening right after
    await feed(p, 2);
    expect(sent.filter((m) => m.type === 'pcm')).toHaveLength(2);
    expect(sent.some((m) => m.type === 'pcm' && m.pre)).toBe(false);
  });

  it('review r1: idle CPU — with the wake word off (or its model absent) and no turn, Silero is not run; it restarts clean for a turn', async () => {
    for (const [cfg, wake] of [
      [{ ...base, wakeWord: false }, fakeWake(0.1).wake],
      [base, undefined],
    ] as const) {
      const { p, sent } = make();
      const v = fakeVad(0.9);
      p.setModels(v.vad, wake);
      p.configure(cfg);
      const resets = v.resets();
      await feed(p, 50);
      expect(v.seen.length).toBe(0);
      // a clap's turn: Silero scores every turn frame, from a fresh state
      p.configure({ ...cfg, capture: true });
      await feed(p, 3);
      expect(v.seen.length).toBe(3);
      expect(v.resets()).toBe(resets + 1);
      expect(sent.filter((m) => m.type === 'pcm').map((m) => (m as { prob: number }).prob)).toEqual([0.9, 0.9, 0.9]);
      // the setting back on: Silero runs again outside the turn (the wake word needs it)
      p.configure({ ...cfg, wakeWord: true });
      if (wake) {
        await feed(p, 5);
        expect(v.seen.length).toBe(8);
      }
    }
  });

  it('the post-roll does not survive a turn: tail frames are not scored once capture closes again', async () => {
    const { p } = make();
    const v = fakeVad(0.9);
    const w = fakeWake(0.1);
    p.setModels(v.vad, w.wake);
    p.configure(base);
    await feed(p, 4); // speech
    v.set(0);
    await feed(p, 3); // the VAD ends speech: the post-roll is armed
    p.configure({ ...base, capture: true }); // a turn opens (a clap) in the middle of the post-roll
    await feed(p, 2);
    p.configure(base);
    const before = w.pushed.length;
    await feed(p, WAKE_TAIL_FRAMES + 5);
    expect(w.pushed.length).toBe(before);
  });

  it('no word wake when the setting is off, the model is missing, or a turn is already listening', async () => {
    for (const cfg of [{ ...base, wakeWord: false }, { ...base, capture: true }]) {
      const { p, sent } = make();
      p.setModels(fakeVad(0.9).vad, fakeWake(0.99).wake);
      p.configure(cfg);
      await feed(p, 40);
      expect(sent.filter((m) => m.type === 'wake')).toEqual([]);
    }
    const { p, sent } = make();
    p.setModels(fakeVad(0.9).vad, undefined); // jarbas.onnx absent: wake stage off
    p.configure(base);
    await feed(p, 40);
    expect(sent.filter((m) => m.type === 'wake')).toEqual([]);
  });

  it('claps become `wake {by: clap, peakDb, outputDb}` — not when claps are off, nor during a turn', () => {
    const { p, sent } = make();
    p.configure(base);
    p.onWorklet({ t: 'clap', peakDb: -6 });
    expect(sent).toEqual([{ type: 'wake', by: 'clap', peakDb: -6, outputDb: -120 }]);
    p.configure({ ...base, claps: false });
    p.onWorklet({ t: 'clap', peakDb: -6 });
    p.configure({ ...base, capture: true });
    p.onWorklet({ t: 'clap', peakDb: -6 });
    p.onWorklet({ t: 'clap', peakDb: 99 });
    expect(sent.filter((m) => m.type === 'wake')).toHaveLength(1);
  });

  it('Plan 3R: a triple clap becomes wake {claps: 3}; config.claps3 reaches the worklet as `triple` (only when present)', () => {
    const { p, sent, toWorklet } = make();
    p.configure(base);
    expect(toWorklet.at(-1)).not.toHaveProperty('triple');
    p.onWorklet({ t: 'clap', peakDb: -6, claps: 3 });
    expect(sent).toEqual([{ type: 'wake', by: 'clap', claps: 3, peakDb: -6, outputDb: -120 }]);
    p.configure({ ...base, claps3: true });
    expect(toWorklet.at(-1)).toMatchObject({ triple: true });
    p.configure({ ...base, claps3: false });
    expect(toWorklet.at(-1)).toMatchObject({ triple: false });
    // a plain double is unchanged (no `claps` key)
    p.onWorklet({ t: 'clap', peakDb: -6 });
    expect(sent.at(-1)).toEqual({ type: 'wake', by: 'clap', peakDb: -6, outputDb: -120 });
    // a triple during a turn, while muted or with claps off: nothing
    p.configure({ ...base, claps3: true, capture: true });
    p.onWorklet({ t: 'clap', peakDb: -6, claps: 3 });
    p.configure({ ...base, claps3: true, muted: true });
    p.onWorklet({ t: 'clap', peakDb: -6, claps: 3 });
    p.configure({ ...base, claps3: true, claps: false });
    p.onWorklet({ t: 'clap', peakDb: -6, claps: 3 });
    expect(sent.filter((m) => m.type === 'wake')).toHaveLength(2);
  });

  it('configure tells the worklet what it needs and says when the capture graph must restart', () => {
    const { p, toWorklet } = make();
    expect(p.configure(base)).toBe(true);
    expect(toWorklet.at(-1)).toEqual({ capture: false, claps: true, clapSensitivity: 0.5, playback: false });
    expect(p.configure({ ...base, capture: true, wakeSensitivity: 0.9 })).toBe(false);
    expect(p.configure({ ...base, inputDeviceId: 'mic-2' })).toBe(true);
    expect(p.configure({ ...base, inputDeviceId: 'mic-2', epoch: 1 })).toBe(true);
    expect(p.configure({ ...base, inputDeviceId: 'mic-2', epoch: 1, muted: true })).toBe(true);
    expect(toWorklet.at(-1)).toMatchObject({ capture: false });
  });

  it('playback edges reach the clap detector (eco-gate inside the worklet)', () => {
    const { p, toWorklet } = make();
    p.playback(true);
    expect(toWorklet.at(-1)).toEqual({ playback: true });
    p.playback(false);
    expect(toWorklet.at(-1)).toEqual({ playback: false });
  });

  it('a restarted capture graph gets the playback state back (the eco-gate survives a restart)', () => {
    const { p, toWorklet } = make();
    p.configure(base);
    p.playback(true);
    p.syncWorklet(); // what main.ts does for a freshly created worklet node
    expect(toWorklet.at(-1)).toMatchObject({ playback: true, capture: false, claps: true });
  });

  it('frames recorded before the turn never become PCM, even when analysed after capture turned on', async () => {
    const { p, sent } = make();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    p.setModels({ prob: async () => (await gate, 0.9), reset: () => {} }, undefined);
    p.configure(base);
    for (let i = 0; i < 3; i++) p.onWorklet({ t: 'frame', samples: frame(), levelDb: -30, above: true, captured: false });
    p.configure({ ...base, capture: true }); // the turn opens while those frames wait for inference
    release();
    await p.idle();
    expect(sent.filter((m) => m.type === 'pcm')).toHaveLength(0);
    await feed(p, 2);
    expect(sent.filter((m) => m.type === 'pcm')).toHaveLength(2);
  });

  it('outside a turn the analysis backlog is bounded; during a turn every frame is kept', async () => {
    const { p, sent } = make();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen: number[] = [];
    p.setModels({ prob: async () => (seen.push(1), await gate, 0.1), reset: () => {} }, fakeWake(0.1).wake);
    p.configure(base);
    // a stuck model: frames keep coming
    for (let i = 0; i < MAX_PENDING_IDLE + 50; i++) p.onWorklet({ t: 'frame', samples: frame(), levelDb: -30, above: true, captured: false });
    release();
    await p.idle();
    expect(seen.length).toBe(MAX_PENDING_IDLE);
    const { p: q, sent: qs } = make();
    let rel2!: () => void;
    const gate2 = new Promise<void>((r) => (rel2 = r));
    q.setModels({ prob: async () => (await gate2, 0.1), reset: () => {} }, undefined);
    q.configure({ ...base, capture: true });
    for (let i = 0; i < MAX_PENDING_IDLE + 50; i++) q.onWorklet({ t: 'frame', samples: frame(), levelDb: -30, above: true, captured: true });
    rel2();
    await q.idle();
    expect(qs.filter((m) => m.type === 'pcm')).toHaveLength(MAX_PENDING_IDLE + 50);
    expect(sent.some((m) => m.type === 'pcm')).toBe(false);
  });
});

describe('voz-fluida: the orb level during a captured turn (same stream, ~15 Hz)', () => {
  it('a turn sends one level per 2 frames with the loudest of them, valid for the IPC schema; none outside a turn or muted', async () => {
    const { p, sent } = make();
    p.setModels(fakeVad(0.9).vad, undefined);
    p.configure(base);
    await feed(p, 20, true, -20);
    expect(sent.some((m) => m.type === 'level')).toBe(false); // outside a turn, meter off: nothing
    p.configure({ ...base, capture: true });
    sent.length = 0;
    p.onWorklet({ t: 'frame', samples: frame(), levelDb: -40, above: true, captured: true });
    p.onWorklet({ t: 'frame', samples: frame(), levelDb: -12, above: true, captured: true });
    p.onWorklet({ t: 'frame', samples: frame(), levelDb: -50, above: true, captured: true });
    p.onWorklet({ t: 'frame', samples: frame(), levelDb: -45, above: true, captured: true });
    await p.idle();
    const levels = sent.filter((m) => m.type === 'level');
    expect(levels).toEqual([
      { type: 'level', db: -12 },
      { type: 'level', db: -45 },
    ]);
    for (const l of levels) expect(AudioToMain.safeParse(l).success).toBe(true);
    // muted: nothing crosses
    p.configure({ ...base, capture: true, muted: true });
    sent.length = 0;
    await feed(p, 10, true, -10, true);
    expect(sent).toEqual([]);
  });
});
