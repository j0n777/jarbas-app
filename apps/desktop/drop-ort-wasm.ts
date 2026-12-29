/**
 * Build only: onnxruntime-web's bundle names its `.wasm` in a `new URL(…, import.meta.url)`, so Vite copies the 14 MB file
 * next to the audio window. Nothing loads it: the window gets the bytes from main (`ort.env.wasm.wasmBinary`, read from
 * node_modules and hash-checked) and its CSP is `connect-src 'none'`. test/audio/ort-wasm-unused.test.ts holds that.
 */
export const ORT_WASM_ASSET = /(^|\/)ort-wasm[\w.-]*\.wasm$/;

export function dropOrtWasm(): { name: string; generateBundle(options: unknown, bundle: Record<string, unknown>): void } {
  return {
    name: 'jarbas:drop-ort-wasm',
    generateBundle(_options, bundle) {
      for (const file of Object.keys(bundle)) if (ORT_WASM_ASSET.test(file)) delete bundle[file];
    },
  };
}
