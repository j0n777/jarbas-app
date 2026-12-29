import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { MIGRATIONS } from '@jarbas/core';
import type { SnapshotResult } from '@jarbas/protocol';
import type { Logger } from './server';

/*
 * Plan 3S-1 (spec §4): a consistent copy of jarbas.db for the desktop's backup. The daemon only ever writes under
 * <dataDir>/backups/ (snapshot-<16 hex>.sqlite); the desktop copies the file into the user's backup folder and deletes
 * it. A snapshot left behind (the desktop died in between) is an orphan: swept at the next start.
 */
export const SNAPSHOT_RE = /^snapshot-[0-9a-f]{16}\.sqlite$/;
export const backupsDir = (dataDir: string): string => path.join(dataDir, 'backups');
/** What a log may say about an fs error: its errno code (or a fixed one) — never its message (fs messages carry paths). */
const errCode = (err: unknown): string => {
  const c = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof c === 'string' && /^[A-Z0-9_]{1,32}$/.test(c) ? c : 'snapshot_fs_error';
};

/** Removes the regular files `snapshot-*.sqlite` (and their `-journal`) under backups/; nothing else. Returns how many. */
export function sweepSnapshots(dataDir: string, log: Logger): number {
  const dir = backupsDir(dataDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log('could not read the backups directory', { code: errCode(err) });
    return 0;
  }
  let removed = 0;
  for (const d of entries) {
    if (!d.isFile() || !SNAPSHOT_RE.test(d.name.replace(/-journal$/, ''))) continue;
    try {
      fs.rmSync(path.join(dir, d.name), { force: true });
      removed++;
    } catch (err) {
      log('could not remove an orphan snapshot', { code: errCode(err) });
    }
  }
  if (removed > 0) log('orphan snapshots removed', { removed });
  return removed;
}

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** Pages copied per step of the online backup: ~1 MB at the default 4 KiB page size. */
const BACKUP_PAGES_PER_STEP = 256;

export interface SnapshotOptions {
  /** Pages per backup step (default 256). Tests use 1 to prove the copy yields to the event loop between steps. */
  rate?: number;
  /** The copy itself (default: node:sqlite's online `backup`). */
  copy?: (source: DatabaseSync, target: string, o: { rate: number }) => Promise<unknown>;
}

/**
 * Copies the committed state (WAL included) into a fresh file with SQLite's online backup API (`node:sqlite` `backup`):
 * it runs in the thread pool a chunk of pages at a time, so a big database never blocks the daemon's event loop the way a
 * synchronous `VACUUM INTO` did (connections, events and voices kept waiting). The copy is switched to a plain rollback
 * journal (a WAL-flagged file could not be opened read-only without its -shm), checked with quick_check and hashed.
 * Any failure removes the file and rethrows.
 */
export async function snapshotDb(db: DatabaseSync, dataDir: string, o: SnapshotOptions = {}): Promise<SnapshotResult> {
  const dir = backupsDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `snapshot-${randomBytes(8).toString('hex')}.sqlite`);
  try {
    await (o.copy ?? backup)(db, target, { rate: o.rate ?? BACKUP_PAGES_PER_STEP });
    const copy = new DatabaseSync(target);
    let userVersion: number;
    try {
      copy.exec('PRAGMA journal_mode = DELETE');
      const check = copy.prepare('PRAGMA quick_check').get() as { quick_check: string } | undefined;
      if (check?.quick_check !== 'ok') throw new Error(`snapshot failed its integrity check: ${check?.quick_check ?? 'no result'}`);
      userVersion = (copy.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    } finally {
      copy.close();
    }
    const bytes = fs.statSync(target).size;
    return { path: target, bytes, sha256: await sha256File(target), userVersion, migrations: MIGRATIONS.length };
  } catch (err) {
    for (const suffix of ['', '-journal']) fs.rmSync(target + suffix, { force: true });
    throw err;
  }
}
