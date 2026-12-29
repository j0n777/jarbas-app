import { CaptureCore } from './capture-core';

// AudioWorkletGlobalScope (not in the DOM lib)
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

/** The AudioWorklet: CaptureCore wired to the node's port (frames go to the page only; the page gates main). */
class Capture extends AudioWorkletProcessor {
  readonly #core: CaptureCore;

  constructor() {
    super();
    this.#core = new CaptureCore(sampleRate, (m, transfer) => this.port.postMessage(m, transfer ?? []));
    this.port.onmessage = (e: MessageEvent) => this.#core.control(e.data);
  }

  process(inputs: Float32Array[][]): boolean {
    const ch = inputs[0]?.[0];
    if (ch) this.#core.process(ch);
    return true;
  }
}

registerProcessor('jarbas-capture', Capture);
