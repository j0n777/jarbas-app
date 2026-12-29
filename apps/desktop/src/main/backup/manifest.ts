import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { BackupCode, BackupCounts } from '@jarbas/protocol';
import { z } from 'zod';
import { sha256File } from '../voice/engines';
import { insideOrSame, realLocation } from '../voice/fake-gate';

/*
 * Plan 3S-1 — the backup's model (spec §1/§2/§5): which files go in (and the fixed list of what never does), the
 * manifest format, its digest, the folder checks and the validation that runs BEFORE any restore touches anything.
 * No daemon, no Electron here: plain fs + node:sqlite (read-only) for the confirmation counts.
 */

/** A refusal with a fixed code (the only thing audited or shown); `detail` is for the log. */
export class BackupError extends Error {
  constructor(
    readonly code: BackupCode,
    detail?: string,
  ) {
    super(detail ?? code);
    this.name = 'BackupError';
  }
}

export const MANIFEST_VERSION = 1;
export const MANIFEST_FILE = 'manifest.json';
/** The database inside a backup: the daemon's snapshot (never the live file). */
export const DB_REL = 'data/jarbas.db';
/** Besides the database: in a backup only when they exist (the user's wake model and its results; spec §1). */
export const OPTIONAL_DATA_FILES: readonly string[] = ['voice/wake/jarbas-user.onnx', 'voice/wake/jarbas-user.results.md'];
/** Electron's profile files; the wake model's pin travels in voice-settings.json. */
export const PROFILE_FILES: readonly string[] = ['voice-settings.json', 'routines.json', 'layout.json'];
export const RECORDINGS_FILES_MAX = 10_000;
const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;
export const BACKUP_FOLDER_RE = /^jarbas-backup-\d{4}-\d{2}-\d{2}-\d{6}$/;

const pad = (v: number): string => String(v).padStart(2, '0');
/** `jarbas-backup-AAAA-MM-DD-HHMMSS`, local time (spec §2). */
export function backupFolderName(now: number): string {
  const d = new Date(now);
  return `jarbas-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

const SEGMENT_BAD = /[\\:\u0000]/;
/**
 * The relative paths a backup may hold: the database, the optional data files, the profile files, and any safe path
 * under recordings/. Never `.`/`..`/empty segments, backslashes, drive letters or NUL; never absolute.
 */
export function isKnownRel(rel: string): boolean {
  if (typeof rel !== 'string') return false;
  const parts = rel.split('/');
  if (parts.length < 2 || parts.some((p) => p === '' || p === '.' || p === '..' || SEGMENT_BAD.test(p))) return false;
  const [root, ...rest] = parts;
  const tail = rest.join('/');
  if (root === 'data') return tail === 'jarbas.db' || OPTIONAL_DATA_FILES.includes(tail);
  if (root === 'profile') return rest.length === 1 && PROFILE_FILES.includes(tail);
  return root === 'recordings';
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().nonnegative();
export const BackupFileEntry = z.object({ path: z.string().min(1).max(1024).refine(isKnownRel, { message: 'caminho fora do backup' }), bytes: count, sha256 }).strict();
export type BackupFileEntry = z.infer<typeof BackupFileEntry>;
/** manifest.json v1 (spec §2): no absolute path of the origin anywhere. */
export const BackupManifest = z
  .object({
    version: z.literal(MANIFEST_VERSION),
    createdAt: count,
    appVersion: z.string().max(64),
    protocolVersion: z.number().int().positive(),
    db: z.object({ userVersion: count, migrations: count }).strict(),
    recordings: z.boolean(),
    files: z.array(BackupFileEntry).min(1).max(RECORDINGS_FILES_MAX + 16),
    /** manifestDigest(files): the manifest's own integrity. */
    sha256,
  })
  .strict();
export type BackupManifest = z.infer<typeof BackupManifest>;

const byPath = (a: BackupFileEntry, b: BackupFileEntry): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
export const sortEntries = (files: readonly BackupFileEntry[]): BackupFileEntry[] => [...files].sort(byPath);
/** SHA-256 of `path\0bytes\0sha256\n` per entry, entries sorted by path (code-point order): deterministic. */
export function manifestDigest(files: readonly BackupFileEntry[]): string {
  const h = createHash('sha256');
  for (const f of sortEntries(files)) h.update(`${f.path}\u0000${f.bytes}\u0000${f.sha256}\n`);
  return h.digest('hex');
}

export { sha256File };

export interface SourceFile {
  /** Inside the backup, forward slashes (`profile/routines.json`). */
  rel: string;
  abs: string;
}
export interface SelectOptions {
  dataDir: string;
  userDataDir: string;
  /** `<home>/jarbas-wakeword-recordings`; absent: recordings never go in. */
  recordingsDir?: string | undefined;
  includeRecordings: boolean;
  /** Cap on the recordings' file count (default RECORDINGS_FILES_MAX; injectable for tests). */
  recordingsMax?: number | undefined;
}

const isRegular = async (p: string): Promise<boolean> => {
  try {
    return (await fs.promises.lstat(p)).isFile();
  } catch {
    return false;
  }
};

/**
 * What goes into a backup besides the database (spec §1): the optional data files and the profile files that exist as
 * regular files, and — only with the flag and a dir — every regular file under the recordings dir (links never
 * followed). By construction nothing else is ever listed: run/, sessions/, the lock, engines, caches, status.json have
 * no entry here.
 */
export async function selectSources(o: SelectOptions): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  for (const rel of OPTIONAL_DATA_FILES) {
    const abs = path.join(o.dataDir, ...rel.split('/'));
    if (await isRegular(abs)) out.push({ rel: `data/${rel}`, abs });
  }
  for (const name of PROFILE_FILES) {
    const abs = path.join(o.userDataDir, name);
    if (await isRegular(abs)) out.push({ rel: `profile/${name}`, abs });
  }
  if (o.includeRecordings && o.recordingsDir !== undefined) {
    const rootDir = o.recordingsDir;
    const max = o.recordingsMax ?? RECORDINGS_FILES_MAX;
    // The root itself must be a real directory (never a link) and must not overlap the data dir or the profile in
    // either direction: otherwise run/ (read token) or sessions/ (hook tokens) could be walked as "recordings".
    let rootStat: fs.Stats;
    try {
      rootStat = await fs.promises.lstat(rootDir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return out;
      throw new BackupError('copy_failed', e instanceof Error ? e.message : String(e));
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new BackupError('copy_failed', 'pasta de gravações é um link');
    const realRec = realLocation(rootDir);
    if (!realRec) throw new BackupError('copy_failed', 'pasta de gravações irresolúvel');
    for (const other of [o.dataDir, o.userDataDir]) {
      const ro = realLocation(other) ?? path.resolve(other);
      if (insideOrSame(realRec, ro) || insideOrSame(ro, realRec)) throw new BackupError('copy_failed', 'pasta de gravações sobrepõe os dados');
    }
    let found = 0;
    const walk = async (rel: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(rel === '' ? rootDir : path.join(rootDir, rel), { withFileTypes: true });
      } catch (e) {
        if (rel === '' && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw new BackupError('copy_failed', e instanceof Error ? e.message : String(e));
      }
      for (const d of entries) {
        const r = rel === '' ? d.name : `${rel}/${d.name}`;
        if (d.isSymbolicLink()) continue;
        if (d.isDirectory()) await walk(r);
        else if (d.isFile()) {
          if (!isKnownRel(`recordings/${r}`)) throw new BackupError('copy_failed', 'nome de gravação inválido');
          if (++found > max) throw new BackupError('copy_failed', 'gravações demais');
          out.push({ rel: `recordings/${r}`, abs: path.join(rootDir, r) });
        }
      }
    };
    await walk('');
  }
  return out;
}

/**
 * Spec §5: a destination/source picked in the native dialog is still refused when it is the data dir, the profile or
 * the repository — or inside any of them — judged by real locations (links resolved). Relative or unresolvable: refused.
 */
export function isForbiddenFolder(folder: string, forbidden: readonly string[]): boolean {
  if (!path.isAbsolute(folder)) return true;
  const real = realLocation(folder);
  if (!real) return true;
  for (const f of forbidden) {
    const fr = realLocation(f) ?? path.resolve(f);
    if (insideOrSame(fr, real)) return true;
  }
  return false;
}

/**
 * Everything checked before any restore copies a byte (spec §5): the manifest (readable, parseable, v1, its own
 * digest), every path known and unique with the database present, the schema version not newer than the daemon's,
 * then every file present as a regular file with the manifest's size and SHA-256.
 */
export async function validateBackup(folder: string, o: { schemaVersion: number }): Promise<BackupManifest> {
  let raw: string;
  try {
    const mst = await fs.promises.stat(path.join(folder, MANIFEST_FILE));
    if (mst.size > MANIFEST_MAX_BYTES) throw new Error('manifest.json grande demais');
    raw = await fs.promises.readFile(path.join(folder, MANIFEST_FILE), 'utf8');
  } catch (e) {
    throw new BackupError('manifest_invalid', `manifest.json: ${e instanceof Error ? e.message : String(e)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BackupError('manifest_invalid', 'manifest.json não é JSON');
  }
  const r = BackupManifest.safeParse(parsed);
  if (!r.success) throw new BackupError('manifest_invalid', 'manifest.json fora do formato');
  const m = r.data;
  if (manifestDigest(m.files) !== m.sha256) throw new BackupError('manifest_invalid', 'hash do manifest');
  const seen = new Set<string>();
  for (const f of m.files) {
    if (!isKnownRel(f.path) || seen.has(f.path)) throw new BackupError('manifest_invalid', 'caminho repetido ou desconhecido');
    seen.add(f.path);
  }
  if (!seen.has(DB_REL)) throw new BackupError('manifest_invalid', 'sem o banco');
  // the flag and the entries must agree: a restore decides from the flag whether the current recordings go aside
  if (m.files.some((f) => f.path.startsWith('recordings/')) !== m.recordings) throw new BackupError('manifest_invalid', 'recordings não confere com os arquivos');
  if (m.db.userVersion > o.schemaVersion) throw new BackupError('newer_version', `user_version ${m.db.userVersion} > ${o.schemaVersion}`);
  for (const f of m.files) {
    const abs = path.join(folder, ...f.path.split('/'));
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(abs);
    } catch {
      throw new BackupError('hash_mismatch', 'arquivo ausente');
    }
    if (!st.isFile() || st.size !== f.bytes) throw new BackupError('hash_mismatch', 'tamanho');
    if ((await sha256File(abs)) !== f.sha256) throw new BackupError('hash_mismatch', 'sha256');
  }
  return m;
}

/** The counts of the confirmation screen, read from the backup's database in read-only mode; a missing table is 0. */
export function readCounts(dbFile: string): BackupCounts {
  // immutable=1: even a WAL-mode file is read without creating -wal/-shm next to the backup (nothing is ever written).
  const uri = `${pathToFileURL(path.resolve(dbFile)).href}?immutable=1`;
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    // Only real tables are counted: a crafted VIEW (e.g. an endless recursive CTE) must never be executed.
    const kinds = new Map<string, string>();
    for (const r of db.prepare("SELECT name, type FROM sqlite_schema WHERE name IN ('sessions', 'tasks', 'memories')").all() as { name: string; type: string }[]) kinds.set(r.name, r.type);
    const n = (table: string, where = ''): number => {
      const kind = kinds.get(table);
      if (kind === undefined) return 0;
      if (kind !== 'table') throw new BackupError('manifest_invalid', `${table} não é uma tabela`);
      return Number((db.prepare(`SELECT count(*) AS n FROM ${table}${where}`).get() as { n: number }).n);
    };
    return { sessions: n('sessions'), tasks: n('tasks'), memories: n('memories', " WHERE status = 'ativa'") };
  } finally {
    db.close();
  }
}
