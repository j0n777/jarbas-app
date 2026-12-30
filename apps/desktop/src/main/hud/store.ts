import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Log } from '../layout-store';
import { renameOver } from '../rename-over';
import { DEFAULT_HUD_PREFS, HudPrefs } from './logic';

/** `<userData>/hud.json`: the "Painel (HUD)" choice. Missing, unreadable or invalid → the defaults. Saves are validated, atomic and serialized. */
export class HudPrefsStore {
  readonly #file: string;
  readonly #log: Log;
  #saving: Promise<void> = Promise.resolve();

  constructor(file: string, log: Log) {
    this.#file = file;
    this.#log = log;
  }

  async load(): Promise<HudPrefs> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.#file, 'utf8');
    } catch {
      return { ...DEFAULT_HUD_PREFS };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const r = HudPrefs.safeParse(parsed);
    if (r.success) return r.data;
    this.#log('hud: file invalid; using the defaults');
    return { ...DEFAULT_HUD_PREFS };
  }

  save(p: HudPrefs): Promise<void> {
    const parsed = HudPrefs.safeParse(p);
    if (!parsed.success) return Promise.reject(new Error('painel inválido'));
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
