import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface RuntimeInfo {
  pid: number;
  port: number;
  /** Read-capability token only. The control token is never written to disk. */
  readToken: string;
  nodeId: string;
  startedAt: number;
  protocolVersion: number;
}

const runDir = (dataDir: string) => path.join(dataDir, 'run');
const runtimePath = (dataDir: string) => path.join(runDir(dataDir), 'daemon.json');
const lockPath = (dataDir: string) => path.join(runDir(dataDir), 'daemon.lock.db');

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

function isCorruptLockError(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && [SQLITE_CORRUPT, SQLITE_NOTADB].includes(code & 0xff);
}

/**
 * Single-instance lock held by the OS: an EXCLUSIVE sqlite lock on run/daemon.lock.db is kept
 * until the connection closes, and the OS drops it if the process dies. No pid checks, no unlink races.
 * heldBy is the pid recorded in a valid daemon.json, or null when unknown.
 */
export function acquireLock(dataDir: string): { release(): void } | { heldBy: number | null } {
  fs.mkdirSync(runDir(dataDir), { recursive: true, mode: 0o700 });
  try {
    return tryAcquireLock(dataDir);
  } catch (err) {
    if (!isCorruptLockError(err)) throw err;
    // The lock file holds no data worth keeping: recreate it once.
    for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(lockPath(dataDir) + suffix, { force: true });
    return tryAcquireLock(dataDir);
  }
}

function tryAcquireLock(dataDir: string): { release(): void } | { heldBy: number | null } {
  const db = new DatabaseSync(lockPath(dataDir));
  try {
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE');
    db.exec('CREATE TABLE IF NOT EXISTS holder(pid INTEGER, started_at INTEGER)');
    db.exec('DELETE FROM holder');
    db.prepare('INSERT INTO holder(pid, started_at) VALUES (?, ?)').run(process.pid, Date.now());
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    const code = (err as { errcode?: number }).errcode;
    const msg = err instanceof Error ? err.message : '';
    if (code === 5 || code === 6 || /locked|busy/i.test(msg)) return { heldBy: readRuntimeFile(dataDir)?.pid ?? null };
    throw err;
  }
  let closed = false;
  return {
    release() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

export function writeRuntimeFile(dataDir: string, info: RuntimeInfo): void {
  const target = runtimePath(dataDir);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function isRuntimeInfo(v: unknown): v is RuntimeInfo {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    Number.isInteger(o.pid) &&
    Number.isInteger(o.port) &&
    typeof o.readToken === 'string' &&
    typeof o.nodeId === 'string' &&
    typeof o.startedAt === 'number' &&
    typeof o.protocolVersion === 'number'
  );
}

/** Returns the runtime info only if the file is well-formed and its recorded process is alive. */
export function readRuntimeFile(dataDir: string): RuntimeInfo | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(runtimePath(dataDir), 'utf8'));
    return isRuntimeInfo(parsed) && isAlive(parsed.pid) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function removeRuntimeFile(dataDir: string): void {
  fs.rmSync(runtimePath(dataDir), { force: true });
}
