import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserWindowConstructorOptions } from 'electron';
import { z } from 'zod';
import { AppearanceMode, Effects3D } from '../shared/ipc';
import type { Log } from './layout-store';
import { renameOver } from './rename-over';

/**
 * `<userData>/appearance.json` (Plan 3E): the mode the app runs in (changed at runtime by `mode_set`, no relaunch),
 * `closeToTray` (the canvas window's X hides it and the Jarbas keeps running; on by default) and `trayNoticed` (the
 * one-time "o Jarbas continua rodando na bandeja" notification was already shown) and `effects3d` ("Efeitos 3D": ligado, leve, desligado) and `islandOnMinimize` (the canvas's minimize button puts the Jarbas in island
 * mode; on by default). Files without the last four load with their defaults.
 */
export const AppearancePrefs = z.object({ mode: AppearanceMode, closeToTray: z.boolean().default(true), trayNoticed: z.boolean().default(false), effects3d: Effects3D.default('ligado'), islandOnMinimize: z.boolean().default(true) }).strict();
export type AppearancePrefs = z.infer<typeof AppearancePrefs>;

export const DEFAULT_APPEARANCE: AppearancePrefs = Object.freeze({ mode: 'canvas', closeToTray: true, trayNoticed: false, effects3d: 'ligado', islandOnMinimize: true }) as AppearancePrefs;

/** The file as the retired "Fundo translúcido" option wrote it: loads as the canvas mode. */
const LegacyPrefs = z.object({ translucent: z.boolean() }).strict();

/** The canvas window's (opaque) look. Plan 3E retired the transparent/frameless option. */
export const OPAQUE_WINDOW = Object.freeze({ backgroundColor: '#060a10' }) satisfies BrowserWindowConstructorOptions;

/** Invalid or unreadable → defaults (canvas). Saves are validated, atomic (unique tmp + rename) and serialized. */
export class AppearanceStore {
  readonly #file: string;
  readonly #log: Log;
  #saving: Promise<void> = Promise.resolve();

  constructor(file: string, log: Log) {
    this.#file = file;
    this.#log = log;
  }

  async load(): Promise<AppearancePrefs> {
    let raw: string | undefined;
    try {
      raw = await fs.promises.readFile(this.#file, 'utf8');
    } catch {
      return { ...DEFAULT_APPEARANCE };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const r = AppearancePrefs.safeParse(parsed);
    if (r.success) return r.data;
    if (LegacyPrefs.safeParse(parsed).success) {
      this.#log('appearance: translucent option retired; using the canvas mode');
      return { ...DEFAULT_APPEARANCE };
    }
    this.#log('appearance: file invalid; using the defaults');
    return { ...DEFAULT_APPEARANCE };
  }

  save(p: z.input<typeof AppearancePrefs>): Promise<void> {
    const parsed = AppearancePrefs.safeParse(p);
    if (!parsed.success) return Promise.reject(new Error('aparência inválida'));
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
