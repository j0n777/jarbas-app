import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FirstRunState } from '@jarbas/protocol';
import { z } from 'zod';
import type { Log } from './layout-store';
import { renameOver } from './rename-over';

/**
 * `<userData>/first-run.json` (Item 0): whether the guided first run (Boas-vindas, Contas, Sessões, Pronto) is still to
 * be offered. Main's alone — the renderer asks to complete or skip it, never writes it. A missing, unreadable or
 * unknown-shape file is "pending" (the same defensive reading as appearance.json / voice-settings.json); saves are
 * validated, atomic (unique tmp + rename) and serialized.
 */
export const FirstRunPrefs = z.object({ version: z.literal(1), status: z.enum(['done', 'skipped']) }).strict();
export type FirstRunPrefs = z.infer<typeof FirstRunPrefs>;

export class FirstRunStore {
  readonly #file: string;
  readonly #log: Log;
  #saving: Promise<void> = Promise.resolve();

  constructor(file: string, log: Log) {
    this.#file = file;
    this.#log = log;
  }

  async load(): Promise<FirstRunState> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.#file, 'utf8');
    } catch {
      return { status: 'pending' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const r = FirstRunPrefs.safeParse(parsed);
    if (r.success) return { status: r.data.status };
    this.#log('first run: file invalid; the first run is offered again');
    return { status: 'pending' };
  }

  async save(status: 'done' | 'skipped'): Promise<FirstRunState> {
    const parsed = FirstRunPrefs.safeParse({ version: 1, status });
    if (!parsed.success) throw new Error('estado da primeira experiência inválido');
    const data = parsed.data;
    const run = this.#saving.then(async () => {
      await fs.promises.mkdir(path.dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await fs.promises.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`);
        await renameOver(tmp, this.#file);
      } catch (e) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
    });
    this.#saving = run.catch(() => {});
    await run;
    return { status: data.status };
  }
}
