import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Log } from './layout-store';
import { renameOver } from './rename-over';
import { type Rect, clampToArea } from './windows/tiling';

/**
 * `<userData>/canvas-window.json` (Lote F): where the canvas window was left (its normal, un-maximized bounds) and
 * whether it was maximized, so the next start finds it there. A desktop preference: it never goes through the daemon.
 */
export const CanvasWindowState = z
  .object({ x: z.number().int(), y: z.number().int(), w: z.number().int().min(200).max(20_000), h: z.number().int().min(150).max(20_000), maximized: z.boolean() })
  .strict();
export type CanvasWindowState = z.infer<typeof CanvasWindowState>;

/** Visible part of `r` inside `a` (px squared). */
const overlapArea = (r: Rect, a: Rect): number => Math.max(0, Math.min(r.x + r.w, a.x + a.w) - Math.max(r.x, a.x)) * Math.max(0, Math.min(r.y + r.h, a.y + a.h) - Math.max(r.y, a.y));

/**
 * The saved bounds brought back onto a display that exists now: the work area with the most overlap (the primary one
 * when the saved monitor is gone), the window shrunk to it and moved inside it. A window that is already inside a work
 * area keeps its bounds.
 */
export function fitToDisplays(saved: Rect, workAreas: readonly Rect[], primary: Rect): Rect {
  let best = primary;
  let bestArea = 0;
  for (const a of workAreas) {
    const o = overlapArea(saved, a);
    if (o > bestArea) {
      best = a;
      bestArea = o;
    }
  }
  return clampToArea(saved, best);
}

/** Missing, unreadable or invalid: undefined (the default 1400x900 window). Saves are validated, atomic and serialized. */
export class CanvasWindowStore {
  readonly #file: string;
  readonly #log: Log;
  #saving: Promise<void> = Promise.resolve();

  constructor(file: string, log: Log) {
    this.#file = file;
    this.#log = log;
  }

  async load(): Promise<CanvasWindowState | undefined> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.#file, 'utf8');
    } catch {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const r = CanvasWindowState.safeParse(parsed);
    if (r.success) return r.data;
    this.#log('canvas window: file invalid; using the default size');
    return undefined;
  }

  save(s: CanvasWindowState): Promise<void> {
    const parsed = CanvasWindowState.safeParse(s);
    if (!parsed.success) return Promise.reject(new Error('estado da janela inválido'));
    const data = parsed.data;
    const run = this.#saving.then(async () => {
      await fs.promises.mkdir(path.dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await fs.promises.writeFile(tmp, `${JSON.stringify(data)}\n`);
        await renameOver(tmp, this.#file);
      } catch (e) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
    });
    this.#saving = run.catch(() => {});
    return run;
  }
}
