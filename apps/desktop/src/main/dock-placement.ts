import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Log } from './layout-store';
import { renameOver } from './rename-over';

/**
 * `<userData>/dock-placement.json` (Plan 3E deferred): the monitor the user dropped the system-mode dock on and the y
 * they left it at, so the next start finds it there. A desktop preference — it never goes through the daemon.
 * `y` is absolute (screen coordinates); absent means "the top of that display".
 */
export const DockPlacement = z.object({ displayId: z.number().int(), y: z.number().int().optional() }).strict();
export type DockPlacement = z.infer<typeof DockPlacement>;

/** Missing, unreadable or invalid → undefined (the dock opens at the top of the primary display). Saves are validated, atomic and serialized. */
export class DockPlacementStore {
  readonly #file: string;
  readonly #log: Log;
  #saving: Promise<void> = Promise.resolve();

  constructor(file: string, log: Log) {
    this.#file = file;
    this.#log = log;
  }

  async load(): Promise<DockPlacement | undefined> {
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
    const r = DockPlacement.safeParse(parsed);
    if (r.success) return r.data;
    this.#log('dock placement: file invalid; using the primary display');
    return undefined;
  }

  save(p: DockPlacement): Promise<void> {
    const parsed = DockPlacement.safeParse(p);
    if (!parsed.success) return Promise.reject(new Error('posição do dock inválida'));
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
