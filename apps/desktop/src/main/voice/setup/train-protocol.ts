import { z } from 'zod';

/** run_pipeline.py's steps (tools/wakeword, Plan 3B.1 Task 1). */
export const TrainStepName = z.enum(['fetch', 'generate', 'train', 'evaluate', 'verify']);
export type TrainStepName = z.infer<typeof TrainStepName>;
const pct = z.number().finite().min(0).max(100);
/** Free text, validated and then dropped: it never reaches the renderer, the audit nor the log (stderr is the log). */
const detail = z.string().max(200);
export const TrainProgressLine = z.object({ step: TrainStepName, pct, detail }).strict();
export const TrainResult = z
  .object({
    verify_ok: z.boolean(),
    detection: z.number().min(0).max(1).nullable(),
    false_per_hour: z.number().min(0).max(10_000).nullable(),
    model: z.literal('jarbas-user.onnx'),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type TrainResult = z.infer<typeof TrainResult>;
export const TrainDoneLine = z.object({ step: z.literal('done'), pct: z.literal(100), detail, result: TrainResult }).strict();

export type TrainEvent = { kind: 'progress'; step: TrainStepName; pct: number } | { kind: 'done'; result: TrainResult };

/** One line of the trainer's stdout, at most. */
export const TRAIN_LINE_MAX = 4096;
/** Lines per run, at most (the real pipeline prints ~11). */
export const TRAIN_LINES_MAX = 2000;

/**
 * The trainer's stdout, line by line, strictly: every line is a progress or the final `done` (nothing after it). The
 * first violation — not JSON, off the schema, a line over TRAIN_LINE_MAX, more than TRAIN_LINES_MAX lines — breaks the
 * protocol for good (the runner kills the child: `protocol`).
 */
export class TrainLineParser {
  #buf = '';
  #lines = 0;
  #done = false;
  #bad = false;

  push(chunk: string): TrainEvent[] | undefined {
    if (this.#bad) return undefined;
    this.#buf += chunk;
    const out: TrainEvent[] = [];
    for (;;) {
      const i = this.#buf.indexOf('\n');
      if (i < 0) break;
      const line = this.#buf.slice(0, i).replace(/\r$/, '');
      this.#buf = this.#buf.slice(i + 1);
      if (line.length === 0) continue;
      const ev = this.#parse(line);
      if (!ev) {
        this.#bad = true;
        return undefined;
      }
      out.push(ev);
    }
    if (this.#buf.length > TRAIN_LINE_MAX) {
      this.#bad = true;
      return undefined;
    }
    return out;
  }

  /** The output ended: a leftover partial line is a violation too. */
  end(): boolean {
    return !this.#bad && this.#buf.trim().length === 0;
  }

  #parse(line: string): TrainEvent | undefined {
    if (line.length > TRAIN_LINE_MAX || ++this.#lines > TRAIN_LINES_MAX || this.#done) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return undefined;
    }
    const d = TrainDoneLine.safeParse(raw);
    if (d.success) {
      this.#done = true;
      return { kind: 'done', result: d.data.result };
    }
    const p = TrainProgressLine.safeParse(raw);
    return p.success ? { kind: 'progress', step: p.data.step, pct: p.data.pct } : undefined;
  }
}
