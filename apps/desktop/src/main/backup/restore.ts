import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BackupCounts } from '@jarbas/protocol';
import type { Log } from '../layout-store';
import { type BackupFileEntry, type BackupManifest, BackupError, DB_REL, OPTIONAL_DATA_FILES, PROFILE_FILES, backupFolderName, readCounts, validateBackup } from './manifest';

/*
 * Plan 3S-1 — restore (spec §3/§5). planRestore: everything validated before anything moves (validateBackup) plus the
 * counts of the confirmation screen. applyRestore (the daemon already stopped by the caller): every current candidate
 * goes aside, the backup's files come in — each one hashed in the same pass that copies it, so a file changed after the
 * validation is caught (hash_mismatch); any failure undoes it all (never half). The aside folders stay until the user
 * deletes them (listAsides / deleteAsides). Error codes and log extras never carry a path; the detail (log only) may.
 */
export const ASIDE_RE = /^restore-aside-\d{4}-\d{2}-\d{2}-\d{6}$/;
/** `restore-aside-AAAA-MM-DD-HHMMSS`, local time (the backup folder's own stamp format). */
const stampOf = (ts: number): string => backupFolderName(ts).slice('jarbas-backup-'.length);
export const asideName = (ts: number): string => `restore-aside-${stampOf(ts)}`;
/**
 * The recordings' aside is a SIBLING of the recordings root (`<recordingsDir>-aside-AAAA-MM-DD-HHMMSS` next to it), so
 * its rename never crosses drives.
 */
export const recordingsAsidePath = (recordingsDir: string, ts: number): string => path.join(path.dirname(recordingsDir), `${path.basename(recordingsDir)}-aside-${stampOf(ts)}`);
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const recordingsAsideRe = (recordingsDir: string): RegExp => new RegExp(`^${escapeRe(path.basename(recordingsDir))}-aside-\\d{4}-\\d{2}-\\d{2}-\\d{6}$`);
/** The database and its WAL sidecars: moved aside together (a restored file must never meet a stale -wal, and the aside stays consistent). */
const DB_MAIN = 'jarbas.db';
const DB_FILES: readonly string[] = [DB_MAIN, 'jarbas.db-wal', 'jarbas.db-shm'];
const COPY_CHUNK = 1024 * 1024;
/** Windows: an antivirus or indexer briefly holding a file makes rename/unlink fail with these (voice/downloader.ts pattern). */
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_TRIES = 10;
const RETRY_DELAY_MS = 200;
/** One retry budget for the whole rollback: past it, every remaining step gets a single try (no sleeps), so it always ends. */
export const ROLLBACK_RETRY_BUDGET_MS = 30_000;
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
interface RetryBudget {
  deadline: number;
  now(): number;
  exhausted: boolean;
  /** Called once, when the budget runs out. */
  onExhausted(): void;
}
interface RetryPolicy {
  delayMs: number;
  sleep(ms: number): Promise<void>;
  budget?: RetryBudget | undefined;
}
async function retrying<T>(fn: () => Promise<T>, p: RetryPolicy): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= RETRY_TRIES || !RETRY_CODES.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      const b = p.budget;
      if (b !== undefined && (b.exhausted || b.now() >= b.deadline)) {
        if (!b.exhausted) {
          b.exhausted = true;
          b.onExhausted();
        }
        throw e;
      }
      await p.sleep(p.delayMs);
    }
  }
}
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** An errno code (`EPERM`, `ENOENT`…) or nothing: never a message (messages carry paths). */
const errnoOf = (e: unknown): string | undefined => {
  const c = (e as NodeJS.ErrnoException | undefined)?.code;
  return typeof c === 'string' && /^[A-Z0-9_]{1,32}$/.test(c) ? c : undefined;
};

export interface RestorePlan {
  folder: string;
  manifest: BackupManifest;
  counts: BackupCounts;
}

export async function planRestore(folder: string, o: { schemaVersion: number }): Promise<RestorePlan> {
  const manifest = await validateBackup(folder, o);
  let counts: BackupCounts;
  try {
    counts = readCounts(path.join(folder, ...DB_REL.split('/')));
  } catch (e) {
    throw new BackupError('manifest_invalid', `banco ilegível: ${errText(e)}`);
  }
  return { folder, manifest, counts };
}

export interface ApplyRestoreOptions {
  plan: RestorePlan;
  dataDir: string;
  userDataDir: string;
  recordingsDir?: string | undefined;
  now(): number;
  log: Log;
  /** The pause between retries of a rename/unlink held by another process (default 200 ms; tests pass 0). */
  retryDelayMs?: number | undefined;
  /** The pause itself (default a real timer; tests inject a fake one that advances their clock). */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** The asides' stamp (default `now()`): the caller recorded these very names before the daemon stopped (restoreAsideDirs). */
  stamp?: number | undefined;
}
export interface ApplyRestoreResult {
  /** The aside folders that got something (data dir, profile, recordings' sibling), no duplicates. */
  asides: string[];
  moved: number;
  copied: number;
}

const exists = async (p: string): Promise<boolean> => {
  try {
    await fs.promises.lstat(p);
    return true;
  } catch {
    return false;
  }
};

/** Removes `dir` when it holds no file (empty subfolders are removed too); true when gone. Never removes a file or follows a link. */
async function removeIfEmpty(dir: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
  let empty = true;
  for (const d of entries) {
    if (d.isDirectory() && !d.isSymbolicLink()) {
      if (!(await removeIfEmpty(path.join(dir, d.name)))) empty = false;
    } else empty = false;
  }
  if (!empty) return false;
  await fs.promises.rmdir(dir);
  return true;
}

function targetOf(rel: string, o: ApplyRestoreOptions): string | undefined {
  const [rootName, ...rest] = rel.split('/');
  if (rootName === 'data') return path.join(o.dataDir, ...rest);
  if (rootName === 'profile') return path.join(o.userDataDir, ...rest);
  if (rootName === 'recordings') return o.recordingsDir === undefined ? undefined : path.join(o.recordingsDir, ...rest);
  return undefined;
}

/**
 * Copies `src` to `dst` (never over something: `wx`) hashing the bytes it copies, and compares them with the manifest
 * entry: the bytes that land are the bytes that were checked (TOCTOU — a source changed after validateBackup →
 * hash_mismatch). `created` runs as soon as `dst` exists, so a partial copy is always undone.
 */
async function copyChecked(src: string, dst: string, f: BackupFileEntry, created: () => void): Promise<void> {
  // a throwing close() never replaces the error in flight (a hash_mismatch must reach the caller as such)
  let inFlight: unknown;
  const closing = async (h: fs.promises.FileHandle): Promise<void> => {
    try {
      await h.close();
    } catch (ce) {
      if (inFlight === undefined) throw ce;
    }
  };
  const input = await fs.promises.open(src, 'r');
  try {
    const out = await fs.promises.open(dst, 'wx');
    created();
    try {
      const h = createHash('sha256');
      const buf = Buffer.allocUnsafe(COPY_CHUNK);
      let total = 0;
      for (;;) {
        const { bytesRead } = await input.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > f.bytes) throw new BackupError('hash_mismatch', 'arquivo cresceu depois da validação');
        h.update(buf.subarray(0, bytesRead));
        let off = 0;
        while (off < bytesRead) off += (await out.write(buf, off, bytesRead - off)).bytesWritten;
      }
      if (total !== f.bytes) throw new BackupError('hash_mismatch', 'tamanho mudou depois da validação');
      if (h.digest('hex') !== f.sha256) throw new BackupError('hash_mismatch', 'sha256 mudou depois da validação');
      await out.sync();
    } catch (e) {
      inFlight = e;
      throw e;
    } finally {
      await closing(out);
    }
  } catch (e) {
    inFlight ??= e;
    throw e;
  } finally {
    await closing(input);
  }
}

/**
 * The aside folders a restore stamped `ts` creates: `restore-aside-<stamp>` in the data dir and in the profile (one
 * folder when they are the same) and, with `recordingsDir` (only when the backup carries recordings), its sibling.
 */
export function restoreAsideDirs(o: { dataDir: string; userDataDir: string; recordingsDir?: string | undefined }, ts: number): string[] {
  const dirs = [...new Set([path.join(o.dataDir, asideName(ts)), path.join(o.userDataDir, asideName(ts))])];
  if (o.recordingsDir !== undefined) dirs.push(recordingsAsidePath(o.recordingsDir, ts));
  return dirs;
}

export async function applyRestore(o: ApplyRestoreOptions): Promise<ApplyRestoreResult> {
  const ts = o.stamp ?? o.now();
  /** Forward moves: the full retries per file (nothing has been copied yet; a failure here is cheap to undo). */
  const forward: RetryPolicy = { delayMs: o.retryDelayMs ?? RETRY_DELAY_MS, sleep: o.sleep ?? realSleep };
  const asideData = path.join(o.dataDir, asideName(ts));
  const asideProfile = path.join(o.userDataDir, asideName(ts));
  /** data dir and profile asides (one folder when userDataDir === dataDir). */
  const asideDirs = [...new Set([asideData, asideProfile])];
  const recordingsDir = o.plan.manifest.recordings ? o.recordingsDir : undefined;
  const asideRec = recordingsDir !== undefined ? recordingsAsidePath(recordingsDir, ts) : undefined;
  const moved: { from: string; to: string }[] = [];
  const copied: string[] = [];
  /** Folders mkdir created for the backup's copies (outside the asides): removed again on a failure when empty. */
  const madeDirs: string[] = [];
  const move = async (from: string, to: string): Promise<void> => {
    if (!(await exists(from))) return;
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await retrying(() => fs.promises.rename(from, to), forward);
    moved.push({ from, to });
  };
  if (o.plan.manifest.recordings && o.recordingsDir === undefined) o.log('backup: recordings in the backup skipped (no recordings dir)', { code: 'restore_recordings_skipped' });
  // an aside of the same name (two restores in one second): refused before anything moves, never mixed
  for (const dir of [...asideDirs, ...(asideRec !== undefined ? [asideRec] : [])]) if (await exists(dir)) throw new BackupError('swap_failed', 'pasta aside já existe');
  try {
    // 1. every current candidate aside (a candidate absent from the backup ends up absent: the machine takes the backup's state)
    for (const name of DB_FILES) await move(path.join(o.dataDir, name), path.join(asideData, name));
    for (const rel of OPTIONAL_DATA_FILES) await move(path.join(o.dataDir, ...rel.split('/')), path.join(asideData, ...rel.split('/')));
    for (const name of PROFILE_FILES) await move(path.join(o.userDataDir, name), path.join(asideProfile, name));
    if (recordingsDir !== undefined && asideRec !== undefined) await move(recordingsDir, asideRec);
    // 2. the backup's files in, each hashed while copied
    for (const f of o.plan.manifest.files) {
      const target = targetOf(f.path, o);
      if (target === undefined) continue;
      const made = await fs.promises.mkdir(path.dirname(target), { recursive: true });
      if (made !== undefined) madeDirs.push(made);
      await copyChecked(path.join(o.plan.folder, ...f.path.split('/')), target, f, () => void copied.push(target));
    }
    const asides: string[] = [];
    for (const dir of asideDirs) if (moved.some((m) => m.to.startsWith(dir + path.sep))) asides.push(dir);
    if (asideRec !== undefined && moved.some((m) => m.to === asideRec)) asides.push(asideRec);
    return { asides, moved: moved.length, copied: copied.length };
  } catch (e) {
    // never half: what came in goes, what went aside comes back (reverse order), the aside folders vanish if empty.
    // Every step is tried even after one fails; a failed step is logged with codes only and makes the outcome
    // rollback_incomplete (the caller must tell the user the current files are in the aside, never restart blindly).
    let incomplete = false;
    const failed = (step: string, err: unknown): void => {
      incomplete = true;
      const errno = errnoOf(err);
      o.log('backup: rollback step failed after a failed restore', { code: 'restore_rollback_failed', step, ...(errno !== undefined ? { errno } : {}) });
    };
    // one retry budget for the whole rollback (on the injected clock): thousands of files that keep failing must not
    // retry for hours; once it runs out every remaining step gets a single try, no sleeps
    const rollback: RetryPolicy = {
      ...forward,
      budget: { deadline: o.now() + ROLLBACK_RETRY_BUDGET_MS, now: () => o.now(), exhausted: false, onExhausted: () => failed('retry_budget_exhausted', undefined) },
    };
    const putBack = async (m: { from: string; to: string }): Promise<boolean> => {
      try {
        // the place must be free again: a folder left there (only ever empty folders of ours) is removed first
        if ((await exists(m.from)) && !(await removeIfEmpty(m.from))) throw new BackupError('swap_failed', 'lugar ocupado');
        await fs.promises.mkdir(path.dirname(m.from), { recursive: true });
        await retrying(() => fs.promises.rename(m.to, m.from), rollback);
        return true;
      } catch (err) {
        failed('put_back', err);
        return false;
      }
    };
    for (const c of [...copied].reverse()) {
      try {
        await retrying(() => fs.promises.rm(c, { force: true }), rollback);
      } catch (err) {
        failed('remove_copied', err);
      }
    }
    for (const d of [...madeDirs].reverse()) {
      try {
        if (!(await removeIfEmpty(d))) failed('remove_made_dir', undefined);
      } catch (err) {
        failed('remove_made_dir', err);
      }
    }
    const dbMain = path.join(o.dataDir, DB_MAIN);
    const dbPaths = new Set(DB_FILES.map((n) => path.join(o.dataDir, n)));
    for (const m of [...moved].reverse()) if (!dbPaths.has(m.from)) await putBack(m);
    // the database is ONE unit with its sidecars: they come back only next to their own database, otherwise all stay aside
    const mainMove = moved.find((m) => m.from === dbMain);
    const sidecars = moved.filter((m) => dbPaths.has(m.from) && m.from !== dbMain).reverse();
    const dbBack = mainMove !== undefined ? await putBack(mainMove) : !(await exists(dbMain));
    if (dbBack) for (const m of sidecars) await putBack(m);
    else if (sidecars.length > 0) failed('db_sidecars_left_aside', undefined);
    for (const dir of asideDirs) {
      try {
        await removeIfEmpty(dir);
      } catch (err) {
        failed('remove_aside', err);
      }
    }
    if (incomplete) throw new BackupError('rollback_incomplete', errText(e));
    if (e instanceof BackupError && e.code === 'hash_mismatch') throw new BackupError('hash_mismatch', e.message);
    throw new BackupError('swap_failed', errText(e));
  }
}

export interface RecoverAsidesOptions {
  dataDir: string;
  userDataDir: string;
  /** Only when the interrupted restore moved the recordings (its marker lists their sibling aside). */
  recordingsDir?: string | undefined;
  /** The interrupted restore's stamp: the names of its aside folders. */
  at: number;
  /** Only the database unit (jarbas.db, then its -wal/-shm): a rollback that could not put the database back. */
  dbOnly?: boolean | undefined;
  now(): number;
  log: Log;
  retryDelayMs?: number | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}
export interface RecoverAsidesResult {
  /** Entries moved back to their places. */
  restored: number;
  /** Something stayed in an aside (its place taken, a move that kept failing). */
  incomplete: boolean;
}

/** `restore-partial-<stamp>`: where an interrupted copy's files go (never deleted by the app). */
export const partialName = (ts: number): string => `restore-partial-${stampOf(ts)}`;
export const recordingsPartialPath = (recordingsDir: string, ts: number): string => path.join(path.dirname(recordingsDir), `${path.basename(recordingsDir)}-partial-${stampOf(ts)}`);

export interface QuarantinePartialResult {
  /** Entries moved into the restore-partial folders. */
  moved: number;
  incomplete: boolean;
}

/**
 * An interrupted restore whose copy had not finished: the candidate files now in place (DB_FILES, OPTIONAL_DATA_FILES,
 * PROFILE_FILES, the recordings folder) may be partial copies of the backup. Each one whose original waits in the
 * aside is moved into `restore-partial-<at>` (data dir / profile; the recordings' `-partial-` sibling) — never deleted
 * — so recoverAsides can put the original back. A candidate without an aside counterpart stays where it is (it may be
 * an original the swap had not moved yet). Same retry rules as the rollback; logs carry codes only.
 */
export async function quarantinePartial(o: Omit<RecoverAsidesOptions, 'dbOnly'>): Promise<QuarantinePartialResult> {
  let moved = 0;
  let incomplete = false;
  const failed = (step: string, err: unknown): void => {
    incomplete = true;
    const errno = errnoOf(err);
    o.log('backup: partial copy quarantine step failed', { code: 'restore_partial_failed', step, ...(errno !== undefined ? { errno } : {}) });
  };
  const policy: RetryPolicy = {
    delayMs: o.retryDelayMs ?? RETRY_DELAY_MS,
    sleep: o.sleep ?? realSleep,
    budget: { deadline: o.now() + ROLLBACK_RETRY_BUDGET_MS, now: () => o.now(), exhausted: false, onExhausted: () => failed('retry_budget_exhausted', undefined) },
  };
  const quarantine = async (from: string, aside: string, to: string): Promise<void> => {
    if (!(await exists(from)) || !(await exists(aside))) return;
    try {
      if (await exists(to)) throw new BackupError('swap_failed', 'lugar ocupado');
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await retrying(() => fs.promises.rename(from, to), policy);
      moved++;
    } catch (err) {
      failed('quarantine', err);
    }
  };
  const asideData = path.join(o.dataDir, asideName(o.at));
  const asideProfile = path.join(o.userDataDir, asideName(o.at));
  const partialData = path.join(o.dataDir, partialName(o.at));
  const partialProfile = path.join(o.userDataDir, partialName(o.at));
  for (const rel of [...DB_FILES, ...OPTIONAL_DATA_FILES]) {
    const parts = rel.split('/');
    await quarantine(path.join(o.dataDir, ...parts), path.join(asideData, ...parts), path.join(partialData, ...parts));
  }
  for (const name of PROFILE_FILES) await quarantine(path.join(o.userDataDir, name), path.join(asideProfile, name), path.join(partialProfile, name));
  if (o.recordingsDir !== undefined) await quarantine(o.recordingsDir, recordingsAsidePath(o.recordingsDir, o.at), recordingsPartialPath(o.recordingsDir, o.at));
  return { moved, incomplete };
}

/** The regular entries (files, links — never followed) under `dir`, as relative path parts. */
async function entriesUnder(dir: string, rel: string[] = []): Promise<string[][]> {
  let list: fs.Dirent[];
  try {
    list = await fs.promises.readdir(path.join(dir, ...rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[][] = [];
  for (const d of list) {
    if (d.isDirectory() && !d.isSymbolicLink()) out.push(...(await entriesUnder(dir, [...rel, d.name])));
    else out.push([...rel, d.name]);
  }
  return out;
}

/**
 * Puts an interrupted (or not fully undone) restore's aside folders back (spec §3, "never half"): the database unit
 * first (`jarbas.db`, then its `-wal`/`-shm` only next to their own database), then — unless `dbOnly` — every other
 * file to its place in the data dir / profile and the recordings folder. Never overwrites: an occupied place keeps its
 * entry in the aside (`incomplete`). The rollback's retry rules (EPERM/EBUSY/EACCES retried, one 30 s budget). Empty
 * asides are removed. Logs carry codes only.
 */
export async function recoverAsides(o: RecoverAsidesOptions): Promise<RecoverAsidesResult> {
  let restored = 0;
  let incomplete = false;
  const failed = (step: string, err: unknown): void => {
    incomplete = true;
    const errno = errnoOf(err);
    o.log('backup: aside recovery step failed', { code: 'restore_recover_failed', step, ...(errno !== undefined ? { errno } : {}) });
  };
  const policy: RetryPolicy = {
    delayMs: o.retryDelayMs ?? RETRY_DELAY_MS,
    sleep: o.sleep ?? realSleep,
    budget: { deadline: o.now() + ROLLBACK_RETRY_BUDGET_MS, now: () => o.now(), exhausted: false, onExhausted: () => failed('retry_budget_exhausted', undefined) },
  };
  const putBack = async (from: string, to: string): Promise<boolean> => {
    try {
      // never over something: an empty folder of ours is cleared, anything else keeps the entry aside
      if ((await exists(to)) && !(await removeIfEmpty(to))) {
        failed('place_taken', undefined);
        return false;
      }
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await retrying(() => fs.promises.rename(from, to), policy);
      restored++;
      return true;
    } catch (err) {
      failed('put_back', err);
      return false;
    }
  };
  const asideData = path.join(o.dataDir, asideName(o.at));
  const asideProfile = path.join(o.userDataDir, asideName(o.at));
  // 1. the database unit: the sidecars only ever next to their own database
  const dbAside = path.join(asideData, DB_MAIN);
  const sidecars = DB_FILES.filter((n) => n !== DB_MAIN);
  if (await exists(dbAside)) {
    if (await putBack(dbAside, path.join(o.dataDir, DB_MAIN))) {
      for (const n of sidecars) if (await exists(path.join(asideData, n))) await putBack(path.join(asideData, n), path.join(o.dataDir, n));
    } else if ((await Promise.all(sidecars.map((n) => exists(path.join(asideData, n))))).some(Boolean)) failed('db_sidecars_left_aside', undefined);
  }
  if (!o.dbOnly) {
    // 2. every other file of the data dir and profile asides
    const pairs: [string, string][] = asideData === asideProfile ? [[asideData, o.dataDir]] : [[asideData, o.dataDir], [asideProfile, o.userDataDir]];
    for (const [aside, root] of pairs) {
      for (const rel of await entriesUnder(aside)) {
        if (aside === asideData && rel.length === 1 && DB_FILES.includes(rel[0]!)) continue; // the database unit: step 1 only
        await putBack(path.join(aside, ...rel), path.join(root, ...rel));
      }
    }
    // 3. the recordings folder (moved whole)
    if (o.recordingsDir !== undefined) {
      const rec = recordingsAsidePath(o.recordingsDir, o.at);
      if (await exists(rec)) await putBack(rec, o.recordingsDir);
    }
  }
  for (const dir of [...new Set([asideData, asideProfile])]) {
    try {
      await removeIfEmpty(dir);
    } catch (err) {
      failed('remove_aside', err);
    }
  }
  return { restored, incomplete };
}

async function asidesIn(dir: string, re: RegExp): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((d) => d.isDirectory() && !d.isSymbolicLink() && re.test(d.name)).map((d) => path.join(dir, d.name));
}

/**
 * The aside folders still on disk (real folders, never links): restore-aside-<AAAA-MM-DD-HHMMSS> in the data dir and
 * the profile, and — with `recordingsDir` — `<basename>-aside-<AAAA-MM-DD-HHMMSS>` next to the recordings root.
 */
export async function listAsides(dataDir: string, userDataDir: string, recordingsDir?: string | undefined): Promise<string[]> {
  const out = [...(await asidesIn(dataDir, ASIDE_RE)), ...(await asidesIn(userDataDir, ASIDE_RE))];
  if (recordingsDir !== undefined) out.push(...(await asidesIn(path.dirname(recordingsDir), recordingsAsideRe(recordingsDir))));
  return [...new Set(out)];
}

/** "Apagar cópias antigas": removes every aside folder (a link inside is unlinked, never followed); returns how many. */
export async function deleteAsides(dataDir: string, userDataDir: string, recordingsDir?: string | undefined): Promise<number> {
  let removed = 0;
  for (const dir of await listAsides(dataDir, userDataDir, recordingsDir)) {
    // re-checked right before removing: still a real folder, not swapped for a link since the listing
    try {
      const st = await fs.promises.lstat(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    removed++;
  }
  return removed;
}
