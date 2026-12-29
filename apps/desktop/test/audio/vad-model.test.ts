import { describe, expect, it } from 'vitest';
import type { MakeTensor, ModelRunner, TensorLike } from '../../src/audio/model-runner';
import { SileroVad } from '../../src/audio/vad-model';

const tensor: MakeTensor = (type, data, dims) => ({ data, dims, type }) as TensorLike;

function fakeSilero() {
  const feeds: Record<string, TensorLike>[] = [];
  let n = 0;
  const runner: ModelRunner = {
    inputNames: ['input', 'state', 'sr'],
    outputNames: ['output', 'stateN'],
    run: async (f) => {
      feeds.push(f);
      n++;
      return { output: { data: new Float32Array([n / 10]) }, stateN: { data: new Float32Array(256).fill(n) } };
    },
  };
  return { runner, feeds };
}

describe('SileroVad (v5/v6 ONNX interface)', () => {
  it('feeds 64 samples of context + 512 new, the recurrent state and sr=16000; returns the probability', async () => {
    const { runner, feeds } = fakeSilero();
    const vad = new SileroVad(runner, tensor);
    const a = new Float32Array(512).map((_, i) => i / 512);
    expect(await vad.prob(a)).toBeCloseTo(0.1);
    expect(feeds[0]!.input!.dims).toEqual([1, 576]);
    expect(Array.from((feeds[0]!.input!.data as Float32Array).slice(0, 64))).toEqual(new Array(64).fill(0));
    expect(feeds[0]!.state!.dims).toEqual([2, 1, 128]);
    expect(feeds[0]!.sr!.data).toEqual(BigInt64Array.from([16_000n]));
    await vad.prob(new Float32Array(512));
    // the context is the tail of the previous frame, and the state comes back from stateN
    expect((feeds[1]!.input!.data as Float32Array).slice(0, 64)).toEqual(a.slice(-64));
    expect((feeds[1]!.state!.data as Float32Array)[0]).toBe(1);
    vad.reset();
    await vad.prob(new Float32Array(512));
    expect((feeds[2]!.state!.data as Float32Array)[0]).toBe(0);
  });

  it('rejects a frame that is not 512 samples', async () => {
    const vad = new SileroVad(fakeSilero().runner, tensor);
    await expect(vad.prob(new Float32Array(100))).rejects.toThrow(/512/);
  });

  it('clamps a non-finite or out-of-range probability into [0, 1]', async () => {
    let value = Number.NaN;
    const runner: ModelRunner = { inputNames: [], outputNames: [], run: async () => ({ output: { data: new Float32Array([value]) } }) };
    const vad = new SileroVad(runner, tensor);
    expect(await vad.prob(new Float32Array(512))).toBe(0);
    value = 1.7;
    expect(await vad.prob(new Float32Array(512))).toBe(1);
  });
});
