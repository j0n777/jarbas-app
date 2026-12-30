import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BackupAuto, BackupOutcome, RestoreOutcome } from '@jarbas/protocol';
import { z } from 'zod';
import type { Log } from '../layout-store';
import { renameOver } from '../rename-over';

/**
 * A restore between "the daemon stops" and "every outcome settled": written BEFORE the stop and cleared on every outcome
 * (done, failed, rolled back). Found at the next start, the restore was interrupted (a crash, a kill, the quit cap): the
 * service puts the aside folders back before the daemon starts. `at` is the asides' stamp; `asides` the folders the
 * restore would create (data dir, profile, recordings' sibling).
 */
export const RestoreInProgress = z
  .object({
    at: z.number().int().nonnegative(),
    asides: z.array(z.string().min(1).max(1024)).max(3),
    /** Saved once applyRestore returned (every backup file in place): an interruption after it is not rolled back. */
    phase: z.literal('copied').optional(),
  })
  .strict();
export type RestoreInProgress = z.infer<typeof RestoreInProgress>;
/** `<userData>/backup.json` (spec §3): the automatic backup's settings and the last outcomes. Never a credential. */
export const BackupPrefs = z
  .object({ version: z.literal(1), auto: BackupAuto, lastBackup: BackupOutcome.optional(), lastRestore: RestoreOutcome.optional(), restoreInProgress: RestoreInProgress.optional() })
  .strict();
export type BackupPrefs = z.infer<typeof BackupPrefs>;
export const DEFAULT_BACKUP_PREFS: BackupPrefs = Object.freeze({ version: 1, auto: Object.freeze({ enabled: false }) }) as BackupPrefs;

/** The VoicePrefsStore pattern: strict zod, invalid/unreadable → defaults (logged), atomic serialized writes. */
export class BackupPrefsStore {
  readonly #file: string;
  readonly #log: Log;
  #saving: Promise<void> = Promise.resolve();

  constructor(file: string, log: Log) {
    this.#file = file;
    this.#log = log;
  }

  async load(): Promise<BackupPrefs> {
    let raw: string | undefined;
    try {
      raw = await fs.promises.readFile(this.#file, 'utf8');
    } catch {
      // first run
    }
    if (raw !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      const r = BackupPrefs.safeParse(parsed);
      if (r.success) return r.data;
      this.#log('backup: settings file invalid; using the defaults');
    }
    return { version: 1, auto: { enabled: false } };
  }

  save(p: BackupPrefs): Promise<void> {
    const parsed = BackupPrefs.safeParse(p);
    if (!parsed.success) return Promise.reject(new Error('preferências de backup inválidas'));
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
