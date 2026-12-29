import { describe, expect, it } from 'vitest';
import type { MakeTensor, ModelRunner, TensorLike } from '../../src/audio/model-runner';
import { ConsecutiveTrigger, WAKE_CHUNK, WAKE_THRESHOLD, WakeWordPipeline, wakeThreshold } from '../../src/audio/wake';

const tensor: MakeTensor = (type, data, dims) => ({ data, dims, type }) as TensorLike;

function fakes(score = 0.9) {
  const calls = { mel: [] as TensorLike[], embedding: [] as TensorLike[], classifier: [] as TensorLike[] };
  const mel: ModelRunner = {
    inputNames: ['input'],
    outputNames: ['output'],
    // 8 mel frames of 32 bins per chunk, raw value 30 (→ 30/10 + 2 = 5 after the openWakeWord transform)
    run: async (f) => {
      calls.mel.push(f.input!);
      return { output: { data: new Float32Array(8 * 32).fill(30), dims: [1, 1, 8, 32] } };
    },
  };
  const embedding: ModelRunner = {
    inputNames: ['input_1'],
    outputNames: ['conv2d_19'],
    run: async (f) => {
      calls.embedding.push(f.input_1!);
      return { conv2d_19: { data: new Float32Array(96).fill(1) } };
    },
  };
  const classifier: ModelRunner = {
    inputNames: ['x'],
    outputNames: ['y'],
    run: async (f) => {
      calls.classifier.push(f.x!);
      return { y: { data: new Float32Array([score]) } };
    },
  };
  return { calls, pipeline: new WakeWordPipeline({ mel, embedding, classifier, tensor }) };
}

describe('WakeWordPipeline (openWakeWord streaming: 1280-sample chunks, 76×32 mel window, 16×96 embeddings)', () => {
  it('one mel run per 1280 samples, with 480 samples of overlap, in int16 scale', async () => {
    const { calls, pipeline } = fakes();
    expect(await pipeline.push(new Float32Array(1000).fill(0.5))).toEqual([]);
    expect(await pipeline.push(new Float32Array(300).fill(0.5))).toHaveLength(1);
    expect(calls.mel).toHaveLength(1);
    expect(calls.mel[0]!.dims).toEqual([1, 480 + WAKE_CHUNK]);
    const input = calls.mel[0]!.data as Float32Array;
    expect(input[0]).toBe(0); // the overlap starts as silence
    expect(input[480]).toBe(Math.round(0.5 * 32767));
  });

  it('embeds the last 76 transformed mel frames; scores only after 16 embeddings', async () => {
    const { calls, pipeline } = fakes(0.9);
    const scores = await pipeline.push(new Float32Array(WAKE_CHUNK * 20));
    expect(calls.mel).toHaveLength(20);
    expect(calls.embedding).toHaveLength(20);
    expect(calls.embedding[0]!.dims).toEqual([1, 76, 32, 1]);
    // the newest 8 frames are the transformed model output (30/10 + 2)
    expect((calls.embedding[0]!.data as Float32Array).at(-1)).toBe(5);
    expect(scores.slice(0, 15)).toEqual(new Array(15).fill(0));
    expect(scores.slice(15)).toEqual(new Array(5).fill(Math.fround(0.9))); // the classifier speaks float32
    expect(calls.classifier[0]!.dims).toEqual([1, 16, 96]);
  });

  it('reset forgets the audio, the mel and the embeddings', async () => {
    const { pipeline } = fakes(0.9);
    await pipeline.push(new Float32Array(WAKE_CHUNK * 20));
    pipeline.reset();
    expect(await pipeline.push(new Float32Array(WAKE_CHUNK))).toEqual([0]);
  });
});

describe('ConsecutiveTrigger (spec §2: two detections in a row, 160 ms)', () => {
  it('fires on the second consecutive score above the threshold, then waits out the refractory period', () => {
    const t = new ConsecutiveTrigger({ threshold: 0.5, refractoryChunks: 25 });
    expect([0.6, 0.1, 0.6, 0.7].map((s) => t.push(s))).toEqual([false, false, false, true]);
    expect(Array.from({ length: 25 }, () => t.push(0.9)).some(Boolean)).toBe(false);
    expect([0.9, 0.9].map((s) => t.push(s))).toEqual([false, true]);
  });

  it('reset drops a half-built run (a new utterance starts from zero)', () => {
    const t = new ConsecutiveTrigger({ threshold: 0.5 });
    expect(t.push(0.9)).toBe(false);
    t.reset();
    expect(t.push(0.9)).toBe(false);
    expect(t.push(0.9)).toBe(true);
  });

  it('the trained threshold 0.95 is the default and the ceiling; more sensitivity relaxes it down to 0.5', () => {
    expect(WAKE_THRESHOLD).toBe(0.95);
    expect(wakeThreshold(0.5)).toBe(0.95);
    expect(wakeThreshold(0)).toBe(0.95); // never stricter than the measured value
    expect(wakeThreshold(0.75)).toBeCloseTo(0.725);
    expect(wakeThreshold(1)).toBeCloseTo(0.5);
    expect(wakeThreshold(Number.NaN)).toBe(0.95);
    for (let s = -1; s <= 2; s += 0.05) {
      expect(wakeThreshold(s)).toBeLessThanOrEqual(0.95);
      expect(wakeThreshold(s)).toBeGreaterThanOrEqual(0.5);
    }
  });
});
