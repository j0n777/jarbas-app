import * as ort from 'onnxruntime-web/wasm';
import type { MakeTensor, ModelRunner, TensorLike } from './model-runner';

/** WASM bytes come from main (no fetch: CSP connect-src 'none'); one thread, no worker proxy, WASM backend only. */
export function initOrt(wasm: Uint8Array): void {
  ort.env.wasm.wasmBinary = wasm;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
}

export async function modelRunner(bytes: Uint8Array): Promise<ModelRunner> {
  const s = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  return {
    inputNames: s.inputNames,
    outputNames: s.outputNames,
    run: (feeds) => s.run(feeds as Record<string, ort.Tensor>) as Promise<Record<string, TensorLike>>,
    release: () => s.release(),
  };
}

export const makeTensor: MakeTensor = (type, data, dims) => new ort.Tensor(type, data, dims);
