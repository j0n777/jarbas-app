import fs from 'node:fs';
import path from 'node:path';
import { BACKUP_FOLDER_RE, MANIFEST_FILE } from './manifest';

/*
 * Plan 3S-1 — the automatic daily backup (spec §3), the 3R daily pattern: a 30 s check, lastRunAt stamped before the
 * run. The tolerance is the whole local day (a backup late in the day beats no backup): due at the first check of a
 * day whose 00:00 is after lastRunAt; a clock set back never repeats.
 */
export const BACKUP_AUTO_CHECK_MS = 30_000;
export const BACKUP_KEEP = 7;
const DAY_MS = 24 * 3600_000;
/** A manifest bigger than this is not read by the retention (validateBackup's own cap). */
const PRUNE_MANIFEST_MAX_BYTES = 16 * 1024 * 1024;

export function autoBackupDue(now: number, lastRunAt: number | undefined): boolean {
  if (!Number.isFinite(now)) return false;
  if (lastRunAt === undefined || !Number.isFinite(lastRunAt)) return true;
  // a stamp more than a day in the future (a clock that was far ahead, then fixed) would block every backup until that
  // date: it counts as due (a clock set back by less than a day still never repeats today's)
  if (lastRunAt > now + DAY_MS) return true;
  const d = new Date(now);
  const today = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
  return lastRunAt < today;
}

/** A finished backup of ours: a real folder (never a link) holding a regular manifest.json that parses as JSON. */
async function isFinishedBackup(dir: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const manifest = path.join(dir, MANIFEST_FILE);
    const mst = await fs.promises.lstat(manifest);
    if (!mst.isFile() || mst.size > PRUNE_MANIFEST_MAX_BYTES) return false;
    JSON.parse(await fs.promises.readFile(manifest, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Retention: keeps the newest `keep` folders named jarbas-backup-<AAAA-MM-DD-HHMMSS> that hold a regular manifest.json
 * that parses (the name sorts chronologically; mtime never decides); removes the older ones. Anything else in the
 * folder — other names, a folder without a (parseable) manifest, a file, a link — is never touched. A missing folder: 0.
 */
export async function pruneBackups(folder: string, keep = BACKUP_KEEP): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(folder, { withFileTypes: true });
  } catch {
    return 0;
  }
  const backups: string[] = [];
  for (const d of entries) {
    if (!d.isDirectory() || d.isSymbolicLink() || !BACKUP_FOLDER_RE.test(d.name)) continue;
    if (await isFinishedBackup(path.join(folder, d.name))) backups.push(d.name);
  }
  backups.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  let removed = 0;
  const kept = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : BACKUP_KEEP;
  for (const name of backups.slice(kept)) {
    const dir = path.join(folder, name);
    // re-checked right before removing: still a real folder, not swapped for a link since the listing
    if (!(await isFinishedBackup(dir))) continue;
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    removed++;
  }
  return removed;
}
