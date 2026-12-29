import { describe, expect, it } from 'vitest';
import { RingBuffer } from '../src/ring';
import {
  PHRASE_END_SILENCE_LONG_MS,
  PHRASE_END_SILENCE_MS,
  PHRASE_END_SILENCE_SHORT_MS,
  PHRASE_SHORT_VOICE_MS,
  PRE_ROLL_CARRY_MS,
  PhraseSegmenter,
  type PhraseEvent,
  VadSegmenter,
} from '../src/segmenter';

const feed = (s: VadSegmenter, probs: number[]) => probs.map((p) => s.push(p));

describe('VadSegmenter (hysteresis over 32 ms Silero frames)', () => {
  it('starts after 2 frames ≥ 0.5 and ends after 3 frames < 0.35', () => {
    const s = new VadSegmenter();
    expect(feed(s, [0.1, 0.6, 0.4, 0.6, 0.7, 0.8])).toEqual([undefined, undefined, undefined, undefined, 'start', undefined]);
    expect(s.speaking).toBe(true);
    // 0.4 is between the thresholds: still speaking
    expect(feed(s, [0.4, 0.3, 0.2, 0.36, 0.1, 0.1, 0.1])).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, 'end']);
    expect(s.speaking).toBe(false);
  });

  it('a single loud frame (a click) never starts speech', () => {
    const s = new VadSegmenter();
    expect(feed(s, [0.9, 0.1, 0.9, 0.1, 0.9]).filter(Boolean)).toEqual([]);
  });

  it('reset forgets the state', () => {
    const s = new VadSegmenter();
    feed(s, [0.9, 0.9]);
    s.reset();
    expect(s.speaking).toBe(false);
    expect(s.push(0.1)).toBeUndefined();
  });

  it('non-finite probabilities count as silence', () => {
    const s = new VadSegmenter();
    expect(feed(s, [Number.NaN, Number.POSITIVE_INFINITY, 0.9]).filter(Boolean)).toEqual([]);
  });
});

// 16 kHz, 512-sample (32 ms) Silero frames.
const FRAME = 512;
const rep = (p: number, n: number) => Array.from({ length: n }, () => p);
/** Every non-undefined event with the index of the frame that produced it. */
function run(s: PhraseSegmenter, probs: number[]): Array<[number, PhraseEvent]> {
  const out: Array<[number, PhraseEvent]> = [];
  probs.forEach((p, i) => {
    const e = s.push(p);
    if (e) out.push([i, e]);
  });
  return out;
}

describe('PhraseSegmenter (turn: 1200/800 ms adaptive end-of-phrase, 20 s cap, 8 s without voice; sample counts only)', () => {
  // hotfix voz-turno: the end-of-phrase silence is no longer a fixed 700 ms — 1200 ms while the phrase has < 1500 ms of
  // voiced audio (a pause after "Jarbas, abre…" no longer cuts the command), 800 ms after that. The boundary frames of
  // the tests below moved accordingly.
  it('exports the adaptive constants', () => {
    expect(PHRASE_END_SILENCE_SHORT_MS).toBe(1200);
    expect(PHRASE_END_SILENCE_LONG_MS).toBe(800);
    expect(PHRASE_SHORT_VOICE_MS).toBe(1500);
    // the longest silence that can close a phrase (the controller's END_OF_PHRASE_MS)
    expect(PHRASE_END_SILENCE_MS).toBe(1200);
  });

  it('speech then 1200 ms of silence (a short phrase) → one phrase with exact sample bounds', () => {
    const s = new PhraseSegmenter();
    // 10 silent frames, 20 voiced (frames 10..29, 640 ms < 1500 ms), then silence. The last voiced frame ends at
    // 30 × 512 = 15 360. 1200 ms = 19 200 samples → closes on the first frame whose end is ≥ 34 560: frame 67 (ends at 34 816).
    const ev = run(s, [...rep(0.1, 10), ...rep(0.9, 20), ...rep(0.05, 40)]);
    expect(ev).toEqual([
      [11, { kind: 'voice', start: 10 * FRAME }],
      [67, { kind: 'phrase', start: 10 * FRAME, end: 30 * FRAME, reason: 'silence' }],
    ]);
    expect(s.done).toBe(true);
    expect(s.push(0.9)).toBeUndefined();
  });

  it('closes on the 1200 ms boundary, not one frame early', () => {
    const s = new PhraseSegmenter();
    const ev = run(s, [...rep(0.9, 5), ...rep(0.1, 37)]);
    // 37 silent frames = 18 944 samples < 19 200: still open.
    expect(ev).toEqual([[1, { kind: 'voice', start: 0 }]]);
    expect(s.push(0.1)).toEqual({ kind: 'phrase', start: 0, end: 5 * FRAME, reason: 'silence' });
  });

  it('a brief 200 ms pause inside speech does NOT split the phrase', () => {
    const s = new PhraseSegmenter();
    // 15 voiced, ~200 ms pause (6 frames), 15 voiced (960 ms voiced: short), then the closing silence (1200 ms ≈ 37.5 frames).
    const ev = run(s, [...rep(0.9, 15), ...rep(0.1, 6), ...rep(0.9, 15), ...rep(0.1, 45)]);
    expect(ev).toEqual([
      [1, { kind: 'voice', start: 0 }],
      [36 + 37, { kind: 'phrase', start: 0, end: 36 * FRAME, reason: 'silence' }],
    ]);
  });

  it('a 900 ms pause inside a short phrase does NOT close it; 1.3 s does', () => {
    const s = new PhraseSegmenter();
    // "Jarbas, abre…" (640 ms) — 900 ms (28 frames) of thinking — "…o terminal" (640 ms), then the closing silence
    const ev = run(s, [...rep(0.9, 20), ...rep(0.05, 28), ...rep(0.9, 20), ...rep(0.05, 45)]);
    expect(ev).toEqual([
      [1, { kind: 'voice', start: 0 }],
      // 1280 ms voiced: still short → 1200 ms after the last voiced frame (ends at 68 × 512)
      [68 + 37, { kind: 'phrase', start: 0, end: 68 * FRAME, reason: 'silence' }],
    ]);
    const u = new PhraseSegmenter();
    // 1.3 s (41 frames) of silence after a short phrase closes it
    const ev2 = run(u, [...rep(0.9, 20), ...rep(0.05, 41), ...rep(0.9, 20)]);
    expect(ev2).toEqual([
      [1, { kind: 'voice', start: 0 }],
      [20 + 37, { kind: 'phrase', start: 0, end: 20 * FRAME, reason: 'silence' }],
    ]);
  });

  it('a long phrase (≥ 1500 ms voiced) closes after 800 ms of silence', () => {
    const s = new PhraseSegmenter();
    // 50 voiced frames = 1600 ms; 800 ms = 12 800 samples = 25 frames exactly
    const ev = run(s, [...rep(0.9, 50), ...rep(0.05, 40)]);
    expect(ev).toEqual([
      [1, { kind: 'voice', start: 0 }],
      [50 + 24, { kind: 'phrase', start: 0, end: 50 * FRAME, reason: 'silence' }],
    ]);
    expect(s.voicedSamples).toBe(50 * FRAME);
    // the same 800 ms pause inside a short phrase does not close it
    const u = new PhraseSegmenter();
    expect(run(u, [...rep(0.9, 20), ...rep(0.05, 25), ...rep(0.9, 20)])).toEqual([[1, { kind: 'voice', start: 0 }]]);
    expect(u.voicedSamples).toBe(40 * FRAME);
    // custom limits: endSilenceMs alone keeps a fixed silence (both lengths)
    const f = new PhraseSegmenter({ endSilenceMs: 320 });
    expect(run(f, [...rep(0.9, 5), ...rep(0.05, 12)])).toEqual([
      [1, { kind: 'voice', start: 0 }],
      [5 + 9, { kind: 'phrase', start: 0, end: 5 * FRAME, reason: 'silence' }],
    ]);
  });

  it('VAD flicker is ignored: single-frame spikes never start a phrase, single dips never end one', () => {
    const s = new PhraseSegmenter();
    const flicker = Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? 0.95 : 0.1));
    expect(run(s, flicker)).toEqual([]);
    // Speech with single-frame dips every 4th frame, then single spikes in the trailing silence.
    const speech = Array.from({ length: 40 }, (_, i) => (i % 4 === 3 ? 0.05 : 0.9));
    const tail = Array.from({ length: 40 }, (_, i) => (i % 5 === 4 ? 0.95 : 0.05));
    const ev = run(s, [...speech, ...tail]);
    // Voice starts on frame 61 (frames 60, 61 voiced); the last voiced frame is 60 + 38 → ends at 99 × 512.
    expect(ev[0]).toEqual([1, { kind: 'voice', start: 60 * FRAME }]);
    expect(ev[1]![1]).toEqual({ kind: 'phrase', start: 60 * FRAME, end: 99 * FRAME, reason: 'silence' });
    expect(ev).toHaveLength(2);
  });

  it('caps the phrase at 20 s of voice even if it never stops', () => {
    const s = new PhraseSegmenter();
    // 20 s = 320 000 samples = 625 frames, counted from the first voiced frame (frame 3).
    const ev = run(s, [...rep(0.1, 3), ...rep(0.9, 700)]);
    expect(ev).toEqual([
      [4, { kind: 'voice', start: 3 * FRAME }],
      [3 + 624, { kind: 'phrase', start: 3 * FRAME, end: 3 * FRAME + 320_000, reason: 'max' }],
    ]);
  });

  it('8 s without voice → idle (nothing to transcribe)', () => {
    const s = new PhraseSegmenter();
    // 8 s = 128 000 samples = 250 frames.
    const ev = run(s, rep(0.2, 300));
    expect(ev).toEqual([[249, { kind: 'idle' }]]);
    expect(s.done).toBe(true);
  });

  it('voice inside the 8 s window cancels the idle deadline', () => {
    const s = new PhraseSegmenter();
    const ev = run(s, [...rep(0.1, 240), ...rep(0.9, 20), ...rep(0.1, 300)]);
    expect(ev.map(([, e]) => e.kind)).toEqual(['voice', 'phrase']);
  });

  it('sample counts drive the clock (any frame size) and reset starts a new turn', () => {
    const s = new PhraseSegmenter();
    const ev = run(s, [...rep(0.9, 10), ...rep(0.1, 50)]);
    expect(ev.at(-1)![1]).toMatchObject({ kind: 'phrase' }); // with the default 512 frame
    s.reset();
    // 256-sample frames: 1200 ms (a short phrase) = 19 200 samples = 75 silent frames.
    expect(s.done).toBe(false);
    expect(s.position).toBe(0);
    expect(s.voicedSamples).toBe(0);
    const out: PhraseEvent[] = [];
    for (const p of [...rep(0.9, 10), ...rep(0.1, 80)]) {
      const e = s.push(p, 256);
      if (e) out.push(e);
    }
    expect(out).toEqual([
      { kind: 'voice', start: 0 },
      { kind: 'phrase', start: 0, end: 10 * 256, reason: 'silence' },
    ]);
    expect(s.position).toBe(10 * 256 + 75 * 256);
  });

  it('deterministic, custom limits, invalid frame sizes fall back to the default frame', () => {
    const probs = [...rep(0.1, 7), ...rep(0.8, 33), ...rep(0.2, 40)];
    expect(run(new PhraseSegmenter(), probs)).toEqual(run(new PhraseSegmenter(), probs));
    const s = new PhraseSegmenter({ endSilenceMs: 320, maxPhraseMs: 1000, noVoiceMs: 500 });
    expect(run(s, rep(0.1, 20))).toEqual([[15, { kind: 'idle' }]]); // 500 ms = 8000 samples = 15.6 frames
    const t = new PhraseSegmenter();
    expect(t.push(0.9, Number.NaN)).toBeUndefined();
    expect(t.push(0.9, -3)).toEqual({ kind: 'voice', start: 0 });
    expect(t.position).toBe(2 * FRAME);
  });

  it('a frame of 0 samples counts as 0 (the default is only for an absent count)', () => {
    const s = new PhraseSegmenter();
    s.push(0.1, 0);
    expect(s.position).toBe(0);
    s.push(0.1);
    expect(s.position).toBe(FRAME);
    s.push(0.1, 0);
    expect(s.position).toBe(FRAME);
  });

  it('re-chunking does not change the bounds: 512-sample frames vs the same audio in 256 + 256', () => {
    const scenarios = [
      [...rep(0.1, 10), ...rep(0.9, 20), ...rep(0.05, 40)],
      [...rep(0.9, 15), ...rep(0.1, 6), ...rep(0.9, 15), ...rep(0.1, 45)],
      [...rep(0.9, 50), ...rep(0.1, 30)],
      [...rep(0.1, 3), ...rep(0.9, 700)],
      rep(0.2, 300),
    ];
    for (const probs of scenarios) {
      const whole = new PhraseSegmenter();
      const halves = new PhraseSegmenter({ frameSamples: 256 });
      const a: PhraseEvent[] = [];
      const b: PhraseEvent[] = [];
      for (const p of probs) {
        const e = whole.push(p, 512);
        if (e) a.push(e);
        for (const _ of [0, 1]) {
          const f = halves.push(p, 256);
          if (f) b.push(f);
        }
      }
      expect(b).toEqual(a);
      expect(a.length).toBeGreaterThan(0);
    }
  });
});

describe('PhraseSegmenter pre-roll (fix voz-real: a word wake hands over the audio from the wake word on)', () => {
  /** `pre` frames first (flagged), then live frames. */
  function runPre(s: PhraseSegmenter, pre: number[], live: number[]): Array<[number, PhraseEvent]> {
    const out: Array<[number, PhraseEvent]> = [];
    pre.forEach((p, i) => {
      const e = s.push(p, FRAME, true);
      if (e) out.push([i, e]);
    });
    live.forEach((p, i) => {
      const e = s.push(p, FRAME);
      if (e) out.push([pre.length + i, e]);
    });
    return out;
  }

  it('exports the carry', () => {
    expect(PRE_ROLL_CARRY_MS).toBe(256);
  });

  it('"Jarbas, que dia é hoje" in one breath: the voice that runs through the hand-over is the phrase, from its first frame', () => {
    const s = new PhraseSegmenter();
    // 4 quiet frames, then the wake word and the start of the command (16 voiced pre-roll frames), the command goes on live
    const ev = runPre(s, [...rep(0.1, 4), ...rep(0.9, 16)], [...rep(0.9, 30), ...rep(0.05, 40)]);
    expect(ev[0]).toEqual([4 + 16 + 8 - 1, { kind: 'voice', start: 4 * FRAME }]);
    const phrase = ev.find(([, e]) => e.kind === 'phrase')![1];
    expect(phrase).toEqual({ kind: 'phrase', start: 4 * FRAME, end: (4 + 16 + 30) * FRAME, reason: 'silence' });
    // all of it is voice: the pre-roll's 16 frames and the 30 live ones
    expect(s.voicedSamples).toBe(46 * FRAME);
  });

  it('"Jarbas. <pause> que dia é hoje": the wake word alone (ended before the hand-over) never opens nor closes the phrase', () => {
    const s = new PhraseSegmenter();
    // the word (12 frames) and 10 frames of its pause in the pre-roll; 40 more frames of pause live (1.3 s > 1200 ms)
    const ev = runPre(s, [...rep(0.1, 3), ...rep(0.9, 12), ...rep(0.05, 10)], [...rep(0.05, 40), ...rep(0.9, 20), ...rep(0.05, 40)]);
    const voice = ev.filter(([, e]) => e.kind === 'voice');
    expect(voice).toHaveLength(1);
    const cmdStart = (25 + 40) * FRAME;
    expect(voice[0]![1]).toEqual({ kind: 'voice', start: cmdStart });
    expect(ev.find(([, e]) => e.kind === 'phrase')![1]).toEqual({ kind: 'phrase', start: cmdStart, end: cmdStart + 20 * FRAME, reason: 'silence' });
    expect(s.voicedSamples).toBe(20 * FRAME);
  });

  it('a wake-word tail still voiced at the hand-over but ending inside the carry is not the phrase', () => {
    const s = new PhraseSegmenter();
    // voiced up to the hand-over, 2 voiced live frames, then quiet: ended within 256 ms of the hand-over
    const ev = runPre(s, [...rep(0.1, 3), ...rep(0.9, 12)], [...rep(0.9, 2), ...rep(0.05, 60), ...rep(0.9, 10), ...rep(0.05, 40)]);
    const voice = ev.filter(([, e]) => e.kind === 'voice');
    expect(voice).toEqual([[15 + 62 + 1, { kind: 'voice', start: (15 + 62) * FRAME }]]);
    expect(s.voicedSamples).toBe(10 * FRAME);
  });

  it('8 s without voice counts from the hand-over (the pre-roll does not shorten the wait)', () => {
    const s = new PhraseSegmenter();
    const pre = rep(0.05, 40);
    const ev = runPre(s, pre, rep(0.05, 300));
    // 8000 ms / 32 ms = 250 live frames
    expect(ev).toEqual([[40 + 249, { kind: 'idle' }]]);
  });

  it('pre frames after a live frame are ordinary frames (only the head of a turn is pre-roll)', () => {
    const a = new PhraseSegmenter();
    const b = new PhraseSegmenter();
    const probs = [...rep(0.1, 2), ...rep(0.9, 10), ...rep(0.05, 40)];
    const ea = probs.map((p) => a.push(p, FRAME));
    const eb = probs.map((p, i) => b.push(p, FRAME, i > 0));
    expect(eb).toEqual(ea);
  });
});

describe('RingBuffer', () => {
  it('keeps the last `capacity` samples in order', () => {
    const r = new RingBuffer(5);
    r.push(new Float32Array([1, 2, 3]));
    expect(Array.from(r.read())).toEqual([1, 2, 3]);
    r.push(new Float32Array([4, 5, 6, 7]));
    expect(Array.from(r.read())).toEqual([3, 4, 5, 6, 7]);
    r.push(new Float32Array([8, 9, 10, 11, 12, 13]));
    expect(Array.from(r.read())).toEqual([9, 10, 11, 12, 13]);
    expect(r.length).toBe(5);
    r.clear();
    expect(r.read().length).toBe(0);
  });

  it('wraps around many times with odd block sizes (matches a naive tail)', () => {
    const r = new RingBuffer(7);
    const all: number[] = [];
    let v = 0;
    for (const n of [1, 3, 0, 6, 7, 2, 9, 4, 5, 1, 13]) {
      const block = new Float32Array(n);
      for (let i = 0; i < n; i++) block[i] = ++v;
      all.push(...block);
      r.push(block);
      expect(Array.from(r.read())).toEqual(all.slice(-7));
      expect(r.length).toBe(Math.min(7, all.length));
    }
  });

  it('after clear it refills from scratch; the 1.5 s word ring holds 24 000 samples', () => {
    const r = new RingBuffer(4);
    r.push(new Float32Array([1, 2, 3, 4, 5]));
    r.clear();
    r.push(new Float32Array([9]));
    expect(Array.from(r.read())).toEqual([9]);
    const word = new RingBuffer(24_000);
    for (let i = 0; i < 100; i++) word.push(new Float32Array(512).fill(i));
    const got = word.read();
    expect(got.length).toBe(24_000);
    expect(got[0]).toBe(Math.floor((100 * 512 - 24_000) / 512));
    expect(got[23_999]).toBe(99);
  });

  it('capacity below 1 or fractional is clamped', () => {
    const r = new RingBuffer(0);
    r.push(new Float32Array([1, 2]));
    expect(Array.from(r.read())).toEqual([2]);
    expect(new RingBuffer(2.9).length).toBe(0);
  });
});
