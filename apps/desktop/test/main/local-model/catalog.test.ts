import { describe, expect, it } from 'vitest';
import { LLAMA_RUNTIME, LOCAL_MODELS, modelUrl } from '../../../src/main/local-model/catalog';

describe('LOCAL_MODELS invariants', () => {
  it('has unique ids', () => {
    const ids = LOCAL_MODELS.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it.each(LOCAL_MODELS.map((m) => [m.id, m] as const))('%s is fully pinned', (_id, m) => {
    expect(m.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(m.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(Number.isInteger(m.bytes) && m.bytes > 0).toBe(true);
    expect(m.contextTrain).toBeGreaterThan(0);
    expect(m.kvMbPerToken).toBeGreaterThan(0);
    expect(m.file).toMatch(/\.gguf$/);
    expect(m.repo).toMatch(/^[\w.-]+\/[\w.-]+$/);
    expect(m.params).toMatch(/^\d+(\.\d+)?B$/);
  });
  it('marks every unfiltered entry as community', () => {
    const u = LOCAL_MODELS.filter((m) => m.unfiltered);
    expect(u.length).toBeGreaterThan(0);
    for (const m of u) expect(m.publisher).toBe('community');
  });
  it('pins the measured reference model exactly', () => {
    const m = LOCAL_MODELS.find((x) => x.repo === 'unsloth/Qwen3.5-9B-GGUF' && /Q4_K_M/.test(x.file));
    expect(m?.bytes).toBe(5680522464);
    expect(m?.sha256).toBe('03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8');
    expect(m?.revision).toBe('3885219b6810b007914f3a7950a8d1b469d598a5');
  });
});

describe('modelUrl', () => {
  it('points at the pinned revision, never at main', () => {
    const m = LOCAL_MODELS.find((x) => x.repo === 'unsloth/Qwen3.5-9B-GGUF');
    expect(m && modelUrl(m)).toBe('https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/Qwen3.5-9B-Q4_K_M.gguf');
  });
});

describe('LLAMA_RUNTIME', () => {
  it('pins b13132 Windows x64 assets', () => {
    expect(Object.keys(LLAMA_RUNTIME.assets).sort()).toEqual(['cpu', 'cuda-12.4', 'cudart-12.4', 'vulkan']);
    for (const a of Object.values(LLAMA_RUNTIME.assets)) {
      expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(a.bytes).toBeGreaterThan(0);
      expect(a.url).toBe(`https://github.com/ggml-org/llama.cpp/releases/download/b13132/${a.name}`);
    }
    expect(LLAMA_RUNTIME.assets['cuda-12.4']).toMatchObject({ name: 'llama-b13132-bin-win-cuda-12.4-x64.zip', bytes: 377353485, sha256: '5f65acd7c7f9c00be902b79d7fc40d405203c2bd3447672f331f5b237d99aeb9' });
    expect(LLAMA_RUNTIME.assets['cudart-12.4']).toMatchObject({ name: 'cudart-llama-bin-win-cuda-12.4-x64.zip', bytes: 391443627, sha256: '8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6' });
  });
});
