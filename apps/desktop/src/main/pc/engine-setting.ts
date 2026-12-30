import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Log } from '../layout-store';
import { renameOver } from '../rename-over';

/**
 * `<userData>/pc-engine.json`: which engine drives the computer ("Motor do computador"). `jarbas` (default) is the
 * native UI Automation helper; `windows-mcp` is the experimental CursorTouch/Windows-MCP server behind the same guards.
 * Missing, unreadable or unknown-shape file → `jarbas`. Saves are validated, atomic (unique tmp + rename) and serialized.
 */
export const PcEngine = z.enum(['jarbas', 'windows-mcp']);
export type PcEngine = z.infer<typeof PcEngine>;
export const DEFAULT_PC_ENGINE: PcEngine = 'jarbas';
const File = z.object({ engine: PcEngine }).strict();

export class PcEngineStore {
  readonly #file: string;
  readonly #log: Log;
  #saving: Promise<void> = Promise.resolve();

  constructor(file: string, log: Log) {
    this.#file = file;
    this.#log = log;
  }

  async load(): Promise<PcEngine> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.#file, 'utf8');
    } catch {
      return DEFAULT_PC_ENGINE;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const r = File.safeParse(parsed);
    if (r.success) return r.data.engine;
    this.#log('pc engine: file invalid; using the Jarbas engine');
    return DEFAULT_PC_ENGINE;
  }

  save(engine: PcEngine): Promise<void> {
    const parsed = File.safeParse({ engine });
    if (!parsed.success) return Promise.reject(new Error('motor do computador inválido'));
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
    return run;
  }
}
