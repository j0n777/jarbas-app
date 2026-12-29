import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROUTINES_MAX, Routine } from '@jarbas/protocol';
import { routineProblems } from '@jarbas/voice';
import { z } from 'zod';
import type { Log } from '../layout-store';

/** `<userData>/routines.json` (spec 3R §1): the user's own file, next to voice-settings.json. */
export const RoutinesFile = z.object({ version: z.literal(1), routines: z.array(Routine).max(ROUTINES_MAX) }).strict();
export type RoutinesFile = z.infer<typeof RoutinesFile>;

/** Spec §7: two disabled samples, created when routines.json does not exist yet; the user enables them if they want. */
export const SAMPLE_ROUTINES: readonly Routine[] = Object.freeze([
  { id: 'bom-dia-jarbas', name: 'Bom dia, Jarbas', enabled: false, trigger: { kind: 'phrase', text: 'bom dia Jarbas' }, actions: [{ kind: 'briefing' }] },
  { id: 'tres-palmas', name: 'Três palmas', enabled: false, trigger: { kind: 'claps3' }, actions: [{ kind: 'speak', text: 'Pois não.' }, { kind: 'briefing' }] },
]) as readonly Routine[];

/**
 * The same pattern as VoicePrefsStore: strict zod, atomic serialized writes. An invalid or unreadable file — including
 * a schema-valid one that breaks the list limits (routineProblems: it could never be edited) — is an EMPTY list (never
 * half of it) and is logged; only a missing file is "fresh" (the service seeds the samples then). The user's file is
 * never lost: before the first write over it, it is copied aside to `routines.json.invalid-<timestamp>`; when that copy
 * fails, nothing is written over it (the save rejects).
 */
export class RoutineStore {
  readonly #file: string;
  readonly #log: Log;
  readonly #now: () => number;
  #saving: Promise<void> = Promise.resolve();
  /** The file on disk was invalid/unreadable at the last load: copy it aside before writing over it. */
  #asidePending = false;

  constructor(file: string, log: Log, now: () => number = Date.now) {
    this.#file = file;
    this.#log = log;
    this.#now = now;
  }

  async load(): Promise<{ routines: Routine[]; fresh: boolean }> {
    let raw: string | undefined;
    try {
      raw = await fs.promises.readFile(this.#file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        this.#asidePending = false;
        return { routines: [], fresh: true };
      }
      this.#asidePending = true;
      this.#log('routines: file unreadable; using an empty list', { code: 'routines_unreadable' });
      return { routines: [], fresh: false };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const r = RoutinesFile.safeParse(parsed);
    if (r.success) {
      const problems = routineProblems(r.data.routines);
      if (problems.length === 0) {
        this.#asidePending = false;
        return { routines: r.data.routines, fresh: false };
      }
      // codes only (never a name, phrase or text)
      this.#asidePending = true;
      this.#log('routines: file invalid; using an empty list', { code: 'routines_limits', problems: problems.map((p) => p.code).slice(0, 8) });
      return { routines: [], fresh: false };
    }
    this.#asidePending = true;
    this.#log('routines: file invalid; using an empty list', { code: 'routines_invalid' });
    return { routines: [], fresh: false };
  }

  /** Validated first (an invalid list rejects and writes nothing); atomic (unique tmp + rename); serialized. */
  save(routines: readonly Routine[]): Promise<void> {
    const parsed = RoutinesFile.safeParse({ version: 1, routines });
    if (!parsed.success) return Promise.reject(new Error('rotinas inválidas'));
    const data = parsed.data;
    const run = this.#saving.then(async () => {
      if (this.#asidePending) await this.#setAside();
      await fs.promises.mkdir(path.dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await fs.promises.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`);
        await fs.promises.rename(tmp, this.#file);
      } catch (e) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
    });
    this.#saving = run.catch(() => {});
    return run;
  }

  /** Plan 3S-1: resolves once every save queued so far has finished (a restore must not race a write). */
  idle(): Promise<void> {
    return this.#saving;
  }

  /** The invalid file, copied aside once (never overwriting another copy). Gone meanwhile: nothing to keep. Fails: rejects. */
  async #setAside(): Promise<void> {
    const aside = `${this.#file}.invalid-${this.#now()}`;
    try {
      await fs.promises.copyFile(this.#file, aside, fs.constants.COPYFILE_EXCL);
      this.#log('routines: invalid file set aside', { code: 'routines_set_aside', file: path.basename(aside) });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#log('routines: invalid file could not be set aside; not overwritten', { code: 'routines_aside_failed' });
        throw new Error('rotinas: arquivo inválido preservado');
      }
    }
    this.#asidePending = false;
  }
}
