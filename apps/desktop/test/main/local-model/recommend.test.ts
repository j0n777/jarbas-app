import { describe, expect, it } from 'vitest';
import { LOCAL_MODELS } from '../../../src/main/local-model/catalog';
import type { Hardware } from '../../../src/main/local-model/hardware';
import { estimateMb, recommend } from '../../../src/main/local-model/recommend';

const gb = (n: number) => n * 1024;
const nv = (freeMb: number, totalMb = freeMb + 1192): Hardware['gpus'][number] => ({ name: 'NVIDIA test', vendor: 'nvidia', vramTotalMb: totalMb, vramFreeMb: freeMb });
const hw = (ramGb: number, gpus: Hardware['gpus'] = []): Hardware => ({ gpus, ramTotalMb: gb(ramGb), ramFreeMb: gb(ramGb) - 4096, cpuCores: 8, disks: [] });
const O = { ctx: 32768, voiceOnGpuMb: 2500, includeUnfiltered: false };
const byTag = (r: ReturnType<typeof recommend>, tag: string) => r.find((x) => x.tag === tag);
const NINE_B = 'qwen3.5-9b-q4km';

describe('estimateMb', () => {
  const nineB = LOCAL_MODELS.find((m) => m.id === NINE_B)!;
  it('holds the calibration point: Qwen3.5 9B Q4_K_M at ctx 32768 is about 6440 MiB (measured: ~6170)', () => {
    expect(estimateMb(nineB.bytes, 32768, nineB.kvMbPerToken)).toBeGreaterThanOrEqual(6170);
    expect(estimateMb(nineB.bytes, 32768, nineB.kvMbPerToken)).toBeLessThanOrEqual(6500);
  });
  it('defaults to the Qwen3.5 KV figure and grows with the context', () => {
    expect(estimateMb(nineB.bytes, 32768)).toBe(estimateMb(nineB.bytes, 32768, nineB.kvMbPerToken));
    expect(estimateMb(nineB.bytes, 16384)).toBeLessThan(estimateMb(nineB.bytes, 32768));
  });
  it('a dense-attention model costs far more KV at the same context', () => {
    const llama = LOCAL_MODELS.find((m) => m.id === 'llama-3.1-8b-q4km')!;
    expect(estimateMb(llama.bytes, 32768, llama.kvMbPerToken)).toBeGreaterThan(8500);
  });
});

describe('recommend', () => {
  it('no GPU, 8 GB RAM, ctx 8192: small models on the CPU only', () => {
    const r = recommend(hw(8), LOCAL_MODELS, { ...O, ctx: 8192 });
    expect(r.length).toBeGreaterThan(0);
    for (const x of r) {
      expect(x.fit).toBe('cpu');
      expect(x.runtime).toBe('cpu');
      expect(x.needMb).toBeLessThanOrEqual(gb(8) - 4096);
    }
    expect(r.map((x) => x.model.id)).not.toContain(NINE_B);
  });
  it('no GPU, 8 GB RAM, ctx 32768: nothing recommended may exceed RAM minus 4 GB', () => {
    for (const x of recommend(hw(8), LOCAL_MODELS, O)) expect(x.needMb).toBeLessThanOrEqual(gb(8) - 4096);
  });
  it('no GPU, 16 GB RAM: cpu runtime, up to the 12B class', () => {
    const r = recommend(hw(16), LOCAL_MODELS, O);
    expect(r.map((x) => x.tag)).toEqual(['rapido', 'equilibrado', 'qualidade']);
    expect(r.every((x) => x.fit === 'cpu' && x.runtime === 'cpu')).toBe(true);
    expect(byTag(r, 'qualidade')?.model.id).toBe('gemma-4-12b-q4_0');
  });
  it('6 GB VRAM: only the 4B class fits and the voice has to leave the GPU', () => {
    const r = recommend(hw(16, [nv(5500, 6144)]), LOCAL_MODELS, O);
    expect(r.map((x) => x.model.id)).toEqual(['qwen3.5-4b-q4km', 'qwen3.5-4b-q5km']);
    expect(r.every((x) => x.fit === 'gpu_sem_voz' && x.runtime === 'cuda-12.4')).toBe(true);
  });
  it('reference PC (GTX 1080, 7000 MiB free, 24 GB RAM): 9B needs the voice off the GPU, a 4B model keeps it', () => {
    const r = recommend(hw(24, [nv(7000, 8192)]), LOCAL_MODELS, O);
    expect(r).toHaveLength(3);
    expect(byTag(r, 'qualidade')).toMatchObject({ fit: 'gpu_sem_voz', runtime: 'cuda-12.4' });
    expect(byTag(r, 'qualidade')?.model.id).toBe(NINE_B);
    expect(r.some((x) => x.fit === 'gpu' && x.model.params === '4B')).toBe(true);
    expect(byTag(r, 'rapido')?.model.id).toBe('llama-3.2-3b-q4km');
  });
  it('12 GB VRAM: Gemma 4 12B next to the voice', () => {
    const r = recommend(hw(32, [nv(11000, 12288)]), LOCAL_MODELS, O);
    expect(byTag(r, 'qualidade')).toMatchObject({ fit: 'gpu', runtime: 'cuda-12.4' });
    expect(byTag(r, 'qualidade')?.model.id).toBe('gemma-4-12b-q4_0');
  });
  it('16 GB VRAM: gpt-oss 20B', () => {
    const r = recommend(hw(32, [nv(15000, 16384)]), LOCAL_MODELS, O);
    expect(byTag(r, 'qualidade')?.model.id).toBe('gpt-oss-20b-mxfp4');
  });
  it('keeps 5% of the free VRAM unused: a model that only just fits is not offered (seen live: Gemma 4 12B at 6,7 of 6,8 GB)', () => {
    const r = recommend(hw(24, [nv(6784, 8192)]), LOCAL_MODELS, { ...O, ctx: 16384, voiceOnGpuMb: 0 });
    expect(r.map((x) => x.model.id)).not.toContain('gemma-4-12b-q4_0');
    expect(byTag(r, 'qualidade')?.model.id).toBe(NINE_B);
  });
  it('a model already on disk is always listed, after the picks, and never twice', () => {
    const base = recommend(hw(24, [nv(6784, 8192)]), LOCAL_MODELS, { ...O, ctx: 16384, voiceOnGpuMb: 0 });
    const extra = LOCAL_MODELS.find((m) => !m.unfiltered && !base.some((b) => b.model.id === m.id) && m.bytes < 5e9)!;
    const r = recommend(hw(24, [nv(6784, 8192)]), LOCAL_MODELS, { ...O, ctx: 16384, voiceOnGpuMb: 0, installed: [extra.id, base[0]!.model.id, 'mistral-small-3.2-24b-q4km'] });
    expect(r.slice(0, base.length).map((x) => x.model.id)).toEqual(base.map((x) => x.model.id));
    expect(r.at(-1)).toMatchObject({ tag: 'instalado', model: { id: extra.id } });
    expect(r.length).toBe(base.length + 1); // the one that does not fit is not offered even if it is on disk
  });
  it('24 GB VRAM: Mistral Small 24B next to the voice', () => {
    const r = recommend(hw(32, [nv(23000, 24576)]), LOCAL_MODELS, O);
    expect(byTag(r, 'qualidade')).toMatchObject({ fit: 'gpu' });
    expect(byTag(r, 'qualidade')?.model.id).toBe('mistral-small-3.2-24b-q4km');
  });
  it('unfiltered models only when asked', () => {
    const h = hw(16, [nv(5500, 6144)]);
    expect(recommend(h, LOCAL_MODELS, O).some((x) => x.model.unfiltered)).toBe(false);
    const on = recommend(h, LOCAL_MODELS, { ...O, includeUnfiltered: true });
    expect(on.some((x) => x.model.unfiltered)).toBe(true);
    for (const x of recommend(hw(64, [nv(23000)]), LOCAL_MODELS, O)) expect(x.model.unfiltered).toBe(false);
  });
  it('never repeats a model and returns at most 3 options', () => {
    for (const h of [hw(8), hw(16), hw(24, [nv(7000)]), hw(64, [nv(23000)])]) {
      const r = recommend(h, LOCAL_MODELS, { ...O, includeUnfiltered: true });
      expect(r.length).toBeLessThanOrEqual(3);
      expect(new Set(r.map((x) => x.model.id)).size).toBe(r.length);
    }
  });
  it('a lone fitting model comes back as the balanced option; two as fast + quality', () => {
    const one = LOCAL_MODELS.filter((m) => m.id === 'qwen3.5-4b-q4km');
    expect(recommend(hw(16), one, O).map((x) => x.tag)).toEqual(['equilibrado']);
    const two = LOCAL_MODELS.filter((m) => m.id === 'qwen3.5-4b-q4km' || m.id === 'qwen3.5-4b-q5km');
    expect(recommend(hw(16), two, O).map((x) => x.tag)).toEqual(['rapido', 'qualidade']);
  });
  it('a model that fits the GPU hides the ones that would only run on the CPU', () => {
    const r = recommend(hw(64, [nv(5500)]), LOCAL_MODELS, O);
    expect(r.every((x) => x.fit !== 'cpu')).toBe(true);
  });
  it('a GPU that is not NVIDIA uses vulkan; unknown VRAM falls back to the CPU runtime', () => {
    const amd = recommend(hw(16, [{ name: 'AMD Radeon RX 6600', vendor: 'amd', vramTotalMb: 8176, vramFreeMb: 7500 }]), LOCAL_MODELS, O);
    expect(amd.every((x) => x.runtime === 'vulkan')).toBe(true);
    const unknown = recommend(hw(16, [{ name: 'AMD Radeon RX 6600', vendor: 'amd' }]), LOCAL_MODELS, O);
    expect(unknown.length).toBeGreaterThan(0);
    expect(unknown.every((x) => x.fit === 'cpu' && x.runtime === 'cpu')).toBe(true);
  });
  it('skips models trained for less context than asked', () => {
    expect(recommend(hw(64), LOCAL_MODELS, { ...O, ctx: 200000 }).every((x) => x.model.contextTrain >= 200000)).toBe(true);
    expect(recommend(hw(64), LOCAL_MODELS, { ...O, ctx: 1_000_000 })).toEqual([]);
  });
  it('tiny machine: nothing fits => empty list', () => {
    expect(recommend(hw(4), LOCAL_MODELS, O)).toEqual([]);
    expect(recommend(hw(6, [nv(1000, 2048)]), LOCAL_MODELS, O)).toEqual([]);
  });
  it('every option carries a PT-BR reason and the estimate it was judged by', () => {
    for (const x of recommend(hw(24, [nv(7000)]), LOCAL_MODELS, O)) {
      expect(x.reason.length).toBeGreaterThan(10);
      expect(x.needMb).toBe(estimateMb(x.model.bytes, O.ctx, x.model.kvMbPerToken));
    }
  });
});
