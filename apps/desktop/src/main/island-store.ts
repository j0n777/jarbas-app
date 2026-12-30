import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Log } from './layout-store';
import { renameOver } from './rename-over';

/**
 * `<userData>/island.json`: where the user left the island on each display (its center as a share of the display's
 * width). A desktop preference: it never goes through the daemon.
 */
const IslandPlacement = z.object({ centers: z.record(z.string().max(32), z.number().finite().min(0).max(1)) }).strict();
export type IslandCenters = Record<string, number>;

/** Invalid or unreadable → no positions (the top centre). Saves are atomic and serialized. */
export class IslandStore {
  readonly #file: string;
  readonly #log: Log;
  #saving: Promise<void> = Promise.resolve();

  constructor(file: string, log: Log) {
    this.#file = file;
    this.#log = log;
  }

  async load(): Promise<IslandCenters> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.#file, 'utf8');
    } catch {
      return {};
    }
    try {
      return IslandPlacement.parse(JSON.parse(raw)).centers;
    } catch {
      this.#log('island: file invalid; using the top centre');
      return {};
    }
  }

  save(centers: IslandCenters): Promise<void> {
    const data = JSON.stringify(IslandPlacement.parse({ centers }));
    const run = this.#saving.then(async () => {
      await fs.promises.mkdir(path.dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await fs.promises.writeFile(tmp, `${data}\n`);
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
