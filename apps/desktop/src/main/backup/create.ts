import fs from 'node:fs';
import path from 'node:path';
import type { BackupPhase, SnapshotResult } from '@jarbas/protocol';
import { insideOrSame, realLocation } from '../voice/fake-gate';
import {
  type BackupFileEntry,
  type BackupManifest,
  BackupError,
  DB_REL,
  MANIFEST_FILE,
  MANIFEST_VERSION,
  backupFolderName,
  isForbiddenFolder,
  manifestDigest,
  selectSources,
  sha256File,
  sortEntries,
  validateBackup,
} from './manifest';

/*
 * Plan 3S-1 — one backup (spec §3): the daemon's snapshot, the other files, each copy checked by reading it back, the
 * manifest, the whole folder validated the way a restore will read it. Any failure removes the folder this call
 * created; the snapshot is always deleted (it is ours, and only ever under <dataDir>/backups).
 */
export interface CreateBackupOptions {
  /** The folder the user picked (the caller already ran isForbiddenFolder). It must exist. */
  dest: string;
  /** The data dir, the profile, the repo root: `dest` inside any of them is refused here too (dest_forbidden; defence in depth). */
  forbidden?: readonly string[] | undefined;
  dataDir: string;
  userDataDir: string;
  recordingsDir?: string | undefined;
  includeRecordings: boolean;
  appVersion: string;
  protocolVersion: number;
  /** Bridge.snapshotDb: the daemon's `VACUUM INTO` copy under <dataDir>/backups. */
  snapshot(): Promise<SnapshotResult>;
  now(): number;
  onPhase?(phase: BackupPhase): void;
}
export interface CreateBackupResult {
  folder: string;
  /** Bytes of the files inside (the manifest not counted). */
  bytes: number;
  files: number;
  recordings: boolean;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function createBackup(o: CreateBackupOptions): Promise<CreateBackupResult> {
  // an unresolvable destination (an unplugged drive, a dangling link) is unwritable, not forbidden
  if (path.isAbsolute(o.dest) && realLocation(o.dest) === undefined) throw new BackupError('dest_unwritable', 'pasta inacessível');
  if (o.forbidden !== undefined && isForbiddenFolder(o.dest, o.forbidden)) throw new BackupError('dest_forbidden');
  const folder = path.join(o.dest, backupFolderName(o.now()));
  try {
    // the destination must exist (it was picked); the backup folder must not (never written into twice)
    await fs.promises.mkdir(folder, { recursive: false });
  } catch (e) {
    throw new BackupError('dest_unwritable', errText(e));
  }
  let snapshotPath: string | undefined;
  try {
    o.onPhase?.('snapshot');
    let snap: SnapshotResult;
    try {
      snap = await o.snapshot();
    } catch (e) {
      throw new BackupError('snapshot_failed', errText(e));
    }
    // the daemon only writes under <dataDir>/backups: anything else is refused here too, and never deleted by us
    const backups = realLocation(path.join(o.dataDir, 'backups'));
    const real = realLocation(snap.path);
    if (!backups || !real || !insideOrSame(backups, real) || path.dirname(real) !== backups) throw new BackupError('snapshot_failed', 'snapshot fora de backups/');
    snapshotPath = snap.path;

    o.onPhase?.('copy');
    const sources = await selectSources({ dataDir: o.dataDir, userDataDir: o.userDataDir, recordingsDir: o.recordingsDir, includeRecordings: o.includeRecordings });
    const all: { rel: string; abs: string; sha256?: string; bytes?: number }[] = [{ rel: DB_REL, abs: snap.path, sha256: snap.sha256, bytes: snap.bytes }, ...sources];
    const entries: BackupFileEntry[] = [];
    let bytes = 0;
    for (const s of all) {
      const target = path.join(folder, ...s.rel.split('/'));
      let expected: string;
      try {
        expected = s.sha256 ?? (await sha256File(s.abs));
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.copyFile(s.abs, target, fs.constants.COPYFILE_EXCL);
      } catch (e) {
        throw new BackupError('copy_failed', errText(e));
      }
      // verified by reading the copy back, never by trusting the write
      let st: fs.Stats;
      let got: string;
      try {
        st = await fs.promises.stat(target);
        got = await sha256File(target);
      } catch (e) {
        throw new BackupError('verify_failed', errText(e));
      }
      if (got !== expected || (s.bytes !== undefined && st.size !== s.bytes)) throw new BackupError('verify_failed', s.rel);
      entries.push({ path: s.rel, bytes: st.size, sha256: got });
      bytes += st.size;
    }

    o.onPhase?.('verify');
    const files = sortEntries(entries);
    const recordings = files.some((f) => f.path.startsWith('recordings/'));
    const manifest: BackupManifest = {
      version: MANIFEST_VERSION,
      createdAt: o.now(),
      appVersion: o.appVersion,
      protocolVersion: o.protocolVersion,
      db: { userVersion: snap.userVersion, migrations: snap.migrations },
      recordings,
      files,
      sha256: manifestDigest(files),
    };
    try {
      await fs.promises.writeFile(path.join(folder, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    } catch (e) {
      throw new BackupError('copy_failed', errText(e));
    }
    // the whole folder, read the way a restore will read it
    try {
      await validateBackup(folder, { schemaVersion: snap.migrations });
    } catch (e) {
      throw new BackupError('verify_failed', errText(e));
    }
    return { folder, bytes, files: files.length, recordings };
  } catch (e) {
    // the manifest first: a folder the removal leaves behind (a file held open) must never count as a backup
    // (retention and restore only take folders with a manifest.json)
    await fs.promises.rm(path.join(folder, MANIFEST_FILE), { force: true, maxRetries: 3 }).catch(() => {});
    await fs.promises.rm(folder, { recursive: true, force: true }).catch(() => {});
    throw e;
  } finally {
    if (snapshotPath !== undefined) await fs.promises.rm(snapshotPath, { force: true }).catch(() => {});
  }
}
