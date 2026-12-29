import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureFtsHealthy } from './fts';
import { migrate, safeRollback } from './migrations';

export interface OpenStoreOptions {
  onCorrupt?: (movedTo: string, reason: string) => void;
  now?: () => number;
  /** The full-text index of these tables was out of sync and was rebuilt at open. */
  onFtsRebuilt?: (tables: string[]) => void;
}

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

export class CorruptDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorruptDatabaseError';
  }
}

function isCorruption(err: unknown): boolean {
  if (err instanceof CorruptDatabaseError) return true;
  const code = (err as { errcode?: unknown } | null)?.errcode;
  if (typeof code === 'number') {
    const primary = code & 0xff;
    return primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB;
  }
  const msg = err instanceof Error ? err.message : '';
  return /file is not a database|database disk image is malformed/i.test(msg);
}

export class Store {
  private constructor(
    readonly db: DatabaseSync,
    readonly file: string,
  ) {}

  static open(file: string, opts: OpenStoreOptions = {}): Store {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      return Store.openChecked(file, opts);
    } catch (err) {
      if (file === ':memory:' || !isCorruption(err)) throw err;
      const movedTo = quarantine(file, (opts.now ?? Date.now)());
      try {
        opts.onCorrupt?.(movedTo, err instanceof Error ? err.message : String(err));
      } catch {
        // a failing notification callback must not prevent opening the fresh database
      }
      return Store.openChecked(file, opts);
    }
  }

  private static openChecked(file: string, opts: OpenStoreOptions): Store {
    const db = new DatabaseSync(file);
    try {
      // secure_delete: deleted history and memories are overwritten on disk, not just unlinked (spec 3M §2.1).
      db.exec(
        'PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;',
      );
      const row = db.prepare('PRAGMA quick_check').get() as { quick_check: string } | undefined;
      if (row?.quick_check !== 'ok') throw new CorruptDatabaseError(`integrity check failed: ${row?.quick_check ?? 'no result'}`);
      migrate(db);
      const rebuilt = ensureFtsHealthy(db, (opts.now ?? Date.now)());
      if (rebuilt.length > 0) {
        try {
          opts.onFtsRebuilt?.(rebuilt);
        } catch {
          // a failing notification callback must not prevent opening
        }
      }
      return new Store(db, file);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      safeRollback(this.db);
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}

function quarantine(file: string, ts: number): string {
  const target = `${file}.corrupt-${ts}`;
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(file + suffix)) fs.renameSync(file + suffix, target + suffix);
  }
  return target;
}
