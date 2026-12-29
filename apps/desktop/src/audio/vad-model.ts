import { FRAME_SAMPLES, SAMPLE_RATE } from '@jarbas/voice';
import type { MakeTensor, ModelRunner, TensorLike } from './model-runner';

const CONTEXT = 64;
const STATE = 2 * 1 * 128;

/** Silero VAD v5/v6 at 16 kHz: 64 samples of context + a 512-sample frame, a recurrent state, sr as int64. */
export class SileroVad {
  #state = new Float32Array(STATE);
  #context = new Float32Array(CONTEXT);
  readonly #sr: TensorLike;

  constructor(
    private readonly runner: ModelRunner,
    private readonly tensor: MakeTensor,
  ) {
    this.#sr = tensor('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]), []);
  }

  async prob(frame: Float32Array): Promise<number> {
    if (frame.length !== FRAME_SAMPLES) throw new Error(`o VAD espera quadros de ${FRAME_SAMPLES} amostras (512)`);
    const input = new Float32Array(CONTEXT + FRAME_SAMPLES);
    input.set(this.#context);
    input.set(frame, CONTEXT);
    const out = await this.runner.run({
      input: this.tensor('float32', input, [1, CONTEXT + FRAME_SAMPLES]),
      state: this.tensor('float32', this.#state, [2, 1, 128]),
      sr: this.#sr,
    });
    const next = out.stateN?.data;
    if (next instanceof Float32Array && next.length === STATE) this.#state = next.slice();
    this.#context = frame.slice(-CONTEXT);
    const p = out.output?.data;
    const v = p instanceof Float32Array && p.length > 0 ? p[0]! : 0;
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
  }

  reset(): void {
    this.#state = new Float32Array(STATE);
    this.#context = new Float32Array(CONTEXT);
  }
}
