/** The slice of onnxruntime this code needs (injected: onnxruntime-web in the hidden window, fakes in tests). */
export interface TensorLike {
  data: unknown;
  dims?: readonly number[];
}
export type MakeTensor = (type: 'float32' | 'int64', data: Float32Array | BigInt64Array, dims: readonly number[]) => TensorLike;
export interface ModelRunner {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, TensorLike>): Promise<Record<string, TensorLike>>;
  /** Frees the session (its WASM memory) when the models are replaced. */
  release?(): Promise<void>;
}

export function firstOutput(out: Record<string, TensorLike>, runner: ModelRunner): Float32Array {
  const t = out[runner.outputNames[0] ?? ''];
  if (!t || !(t.data instanceof Float32Array)) throw new Error('saída de modelo inesperada');
  return t.data;
}
