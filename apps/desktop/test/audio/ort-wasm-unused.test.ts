import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dropOrtWasm } from '../../drop-ort-wasm';

const resolve = createRequire(path.resolve(__dirname, '../../package.json')).resolve;
const wasmFile = resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm');
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('the packaged app ships no onnxruntime .wasm file', () => {
  it('the bundle the audio window uses runs a model from wasmBinary alone: no .wasm beside it, no fetch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-ort-'));
    dirs.push(dir);
    const bundle = path.join(dir, 'ort.wasm.bundle.min.mjs');
    fs.copyFileSync(path.join(path.dirname(wasmFile), 'ort.wasm.bundle.min.mjs'), bundle);
    const fetched = vi.fn(async () => {
      throw new Error('no network');
    });
    vi.stubGlobal('fetch', fetched);
    const ort = (await import(/* @vite-ignore */ pathToFileURL(bundle).href)) as typeof import('onnxruntime-web');
    ort.env.wasm.wasmBinary = new Uint8Array(fs.readFileSync(wasmFile));
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    const model = new Uint8Array(fs.readFileSync(path.resolve(__dirname, '../../resources/voice/silero_vad.onnx')));
    const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
    expect(session.inputNames.length).toBeGreaterThan(0);
    await session.release();
    expect(fetched).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual(['ort.wasm.bundle.min.mjs']);
  }, 30_000);

  it('the build plugin drops that asset and nothing else', () => {
    const bundle: Record<string, unknown> = { 'assets/ort-wasm-simd-threaded-DcHrbrbl.wasm': 1, 'assets/audio-x.js': 1, 'assets/vision_wasm_internal.wasm': 1 };
    dropOrtWasm().generateBundle({}, bundle);
    expect(Object.keys(bundle)).toEqual(['assets/audio-x.js', 'assets/vision_wasm_internal.wasm']);
  });
});
