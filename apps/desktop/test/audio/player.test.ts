import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Player } from '../../src/audio/player';

/** Just enough Web Audio to see where each source is connected. */
class Node {
  readonly to: Node[] = [];
  readonly gain = { value: 1 };
  readonly delayTime = { value: 0 };
  connect(n: Node): Node {
    this.to.push(n);
    return n;
  }
}
class Source extends Node {
  buffer: unknown;
  onended: (() => void) | null = null;
  start(): void {}
  stop(): void {}
}
const sources: Source[] = [];
const destination = new Node();
class FakeContext {
  readonly destination = destination;
  readonly currentTime = 0;
  resume = async () => {};
  close = async () => {};
  createBuffer = (_c: number, length: number, sampleRate: number) => ({ duration: length / sampleRate, getChannelData: () => new Float32Array(length) });
  createBufferSource = () => {
    const s = new Source();
    sources.push(s);
    return s;
  };
  createGain = () => new Node();
  createDelay = () => new Node();
}
beforeEach(() => void vi.stubGlobal('AudioContext', FakeContext));
afterEach(() => {
  sources.length = 0;
  vi.unstubAllGlobals();
});

describe('Player: the metallic effect', () => {
  const pcm = new Int16Array(240).fill(1000);

  it('no effect: the voice goes straight out', () => {
    new Player(() => {}).play(pcm, 24_000);
    expect(sources[0]!.to).toEqual([destination]);
  });

  it('with effect: dry voice plus the delayed reflections, never louder than full scale; the same amount shares one chain', () => {
    const p = new Player(() => {});
    p.play(pcm, 24_000, 0.5);
    p.play(pcm, 24_000, 0.5);
    p.play(pcm, 24_000, 1);
    const [a, b, c] = sources.map((s) => s.to[0]!);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
    for (const [input, amount] of [[a!, 0.5], [c!, 1]] as const) {
      const taps = input.to.filter((n) => n !== destination);
      expect(input.to).toContain(destination);
      expect(taps.map((d) => d.delayTime.value)).toEqual([0.008, 0.017, 0.031]);
      const reflections = taps.reduce((sum, d) => sum + d.to[0]!.gain.value, 0);
      expect(reflections).toBeCloseTo(0.87 * amount, 5);
      expect(input.gain.value * (1 + reflections)).toBeCloseTo(1, 5);
    }
  });
});
