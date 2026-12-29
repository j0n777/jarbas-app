import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BackupPhase, SnapshotResult } from '@jarbas/protocol';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { pruneBackups } from '../../src/main/backup/auto';
import { createBackup } from '../../src/main/backup/create';
import { BACKUP_FOLDER_RE, BackupError, DB_REL, readCounts, validateBackup } from '../../src/main/backup/manifest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-backup-create-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const TOKEN = 'READ-TOKEN-NEVER-IN-A-BACKUP-0123456789';
const write = (file: string, data: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
let n = 0;
/** A data dir with everything that must stay out, the optional files, a profile and a recordings dir. */
function seed() {
  const base = path.join(root, `case-${++n}`);
  const dataDir = path.join(base, 'data');
  const userDataDir = path.join(dataDir, 'desktop');
  const recordingsDir = path.join(base, 'home', 'jarbas-wakeword-recordings');
  const dest = path.join(base, 'Jarbas Backups');
  fs.mkdirSync(dest, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'jarbas.db'));
  db.exec("CREATE TABLE sessions (id TEXT); CREATE TABLE tasks (id INTEGER); CREATE TABLE memories (id INTEGER, status TEXT); INSERT INTO memories VALUES (1, 'ativa'); PRAGMA user_version = 9;");
  db.close();
  write(path.join(dataDir, 'run', 'daemon.json'), JSON.stringify({ pid: 1, port: 2, readToken: TOKEN }));
  write(path.join(dataDir, 'run', 'daemon.lock.db'), 'lock');
  write(path.join(dataDir, 'sessions', 's1', 'claude-settings.json'), `{"hook":"${TOKEN}"}`);
  write(path.join(dataDir, 'voice', 'wake', 'jarbas-user.onnx'), 'model bytes');
  write(path.join(dataDir, 'voice', 'wake', 'jarbas-user.results.md'), '# results');
  write(path.join(dataDir, 'voice', 'engines', 'whisper.exe'), 'exe');
  write(path.join(dataDir, 'voice', 'status.json'), '{}');
  write(path.join(userDataDir, 'voice-settings.json'), '{"enabled":false}');
  write(path.join(userDataDir, 'routines.json'), '{"version":1,"routines":[]}');
  write(path.join(userDataDir, 'Cache', 'index'), TOKEN);
  write(path.join(recordingsDir, '20261007-101010', '01.wav'), 'RIFF');
  write(path.join(recordingsDir, '20261007-101010', 'index.json'), '{}');
  return { base, dataDir, userDataDir, recordingsDir, dest };
}
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** What Bridge.snapshotDb does in the real app: a copy under <dataDir>/backups (here: a plain file copy of the seeded db). */
function fakeSnapshot(dataDir: string, over: Partial<SnapshotResult> = {}): () => Promise<SnapshotResult> {
  return async () => {
    const dir = path.join(dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `snapshot-${'0123456789abcdef'}.sqlite`);
    fs.copyFileSync(path.join(dataDir, 'jarbas.db'), file);
    return { path: file, bytes: fs.statSync(file).size, sha256: sha(file), userVersion: 9, migrations: 9, ...over };
  };
}
function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...walk(path.join(dir, d.name), r));
    else out.push(r);
  }
  return out.sort();
}
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof BackupError ? e.code : `other:${String(e)}`;
  }
};
const opts = (s: ReturnType<typeof seed>, over: Partial<Parameters<typeof createBackup>[0]> = {}) => ({
  dest: s.dest,
  dataDir: s.dataDir,
  userDataDir: s.userDataDir,
  recordingsDir: s.recordingsDir,
  includeRecordings: false,
  appVersion: '0.0.0',
  protocolVersion: 8,
  snapshot: fakeSnapshot(s.dataDir),
  now: () => new Date(2026, 9, 7, 10, 10, 10).getTime(),
  ...over,
});

describe('createBackup (spec §3 backup flow)', () => {
  it('defence in depth: a destination inside a forbidden folder is refused (dest_forbidden) before the snapshot or any write', async () => {
    const s = seed();
    let snapshots = 0;
    const snapshot = fakeSnapshot(s.dataDir);
    const counting = async () => (snapshots++, snapshot());
    const forbidden = [s.dataDir, s.userDataDir];
    for (const dest of [s.dataDir, path.join(s.dataDir, 'backups'), s.userDataDir]) {
      fs.mkdirSync(dest, { recursive: true });
      const before = fs.readdirSync(dest);
      expect(await code(createBackup(opts(s, { dest, forbidden, snapshot: counting })))).toBe('dest_forbidden');
      expect(fs.readdirSync(dest)).toEqual(before);
    }
    expect(snapshots).toBe(0);
    // an allowed destination with the same list goes through
    expect(await code(createBackup(opts(s, { forbidden, snapshot: counting })))).toBe('ok');
    expect(snapshots).toBe(1);
  });

  it('creates jarbas-backup-<ts>/ with data/, profile/, a valid manifest; the snapshot is deleted; nothing excluded leaks', async () => {
    const s = seed();
    const phases: BackupPhase[] = [];
    const r = await createBackup(opts(s, { onPhase: (p) => void phases.push(p) }));
    expect(path.dirname(r.folder)).toBe(s.dest);
    expect(BACKUP_FOLDER_RE.test(path.basename(r.folder))).toBe(true);
    expect(path.basename(r.folder)).toBe('jarbas-backup-2026-10-07-101010');
    expect(walk(r.folder)).toEqual(['data/jarbas.db', 'data/voice/wake/jarbas-user.onnx', 'data/voice/wake/jarbas-user.results.md', 'manifest.json', 'profile/routines.json', 'profile/voice-settings.json']);
    expect(r).toMatchObject({ files: 5, recordings: false });
    expect(r.bytes).toBe(walk(r.folder).filter((f) => f !== 'manifest.json').reduce((sum, f) => sum + fs.statSync(path.join(r.folder, f)).size, 0));
    expect(phases).toEqual(['snapshot', 'copy', 'verify']);
    const m = await validateBackup(r.folder, { schemaVersion: 9 });
    expect(m).toMatchObject({ version: 1, createdAt: opts(s).now(), appVersion: '0.0.0', protocolVersion: 8, db: { userVersion: 9, migrations: 9 }, recordings: false });
    expect(m.files.map((f) => f.path)).toEqual(['data/jarbas.db', 'data/voice/wake/jarbas-user.onnx', 'data/voice/wake/jarbas-user.results.md', 'profile/routines.json', 'profile/voice-settings.json']);
    expect(readCounts(path.join(r.folder, ...DB_REL.split('/')))).toEqual({ sessions: 0, tasks: 0, memories: 1 });
    // the daemon's copy is gone; the live database untouched
    expect(fs.readdirSync(path.join(s.dataDir, 'backups'))).toEqual([]);
    expect(readCounts(path.join(s.dataDir, 'jarbas.db'))).toEqual({ sessions: 0, tasks: 0, memories: 1 });
    // never: the token, daemon.json, run/, sessions/, the lock, engines, caches, status.json
    const files = walk(r.folder);
    expect(files.some((f) => /daemon\.json|daemon\.lock|^run\/|\/run\/|sessions\/|engines|Cache|status\.json/.test(f))).toBe(false);
    for (const f of files) expect(fs.readFileSync(path.join(r.folder, f), 'latin1'), f).not.toContain(TOKEN);
    expect(fs.readFileSync(path.join(r.folder, 'manifest.json'), 'utf8')).not.toContain(s.dataDir.replace(/\\/g, '\\\\'));
  });

  it('recordings go in only with the flag (and count in the result/manifest)', async () => {
    const s = seed();
    const r = await createBackup(opts(s, { includeRecordings: true }));
    expect(walk(r.folder)).toContain('recordings/20261007-101010/01.wav');
    expect(r).toMatchObject({ files: 7, recordings: true });
    expect((await validateBackup(r.folder, { schemaVersion: 9 })).recordings).toBe(true);
    const s2 = seed();
    const r2 = await createBackup(opts(s2, { includeRecordings: true, recordingsDir: undefined }));
    expect(r2.recordings).toBe(false);
  });

  it('a failing snapshot → snapshot_failed; the folder is removed, nothing else written', async () => {
    const s = seed();
    expect(await code(createBackup(opts(s, { snapshot: async () => { throw new Error('conexão perdida'); } })))).toBe('snapshot_failed');
    expect(fs.readdirSync(s.dest)).toEqual([]);
  });

  it('a snapshot path outside <dataDir>/backups is refused and never deleted', async () => {
    const s = seed();
    const elsewhere = path.join(s.base, 'elsewhere.sqlite');
    fs.copyFileSync(path.join(s.dataDir, 'jarbas.db'), elsewhere);
    const live = path.join(s.dataDir, 'jarbas.db');
    for (const p of [elsewhere, live, path.join(s.dataDir, 'backups', '..', 'jarbas.db')]) {
      const snap = async (): Promise<SnapshotResult> => ({ path: p, bytes: fs.statSync(p).size, sha256: sha(p), userVersion: 9, migrations: 9 });
      expect(await code(createBackup(opts(s, { snapshot: snap }))), p).toBe('snapshot_failed');
      expect(fs.existsSync(p), p).toBe(true);
    }
    expect(fs.readdirSync(s.dest)).toEqual([]);
  });

  it('a snapshot whose hash does not match its bytes → verify_failed; folder removed, snapshot deleted', async () => {
    const s = seed();
    expect(await code(createBackup(opts(s, { snapshot: fakeSnapshot(s.dataDir, { sha256: 'f'.repeat(64) }) })))).toBe('verify_failed');
    expect(fs.readdirSync(s.dest)).toEqual([]);
    expect(fs.readdirSync(path.join(s.dataDir, 'backups'))).toEqual([]);
  });

  it('a snapshot whose size does not match the reported bytes → verify_failed', async () => {
    const s = seed();
    expect(await code(createBackup(opts(s, { snapshot: fakeSnapshot(s.dataDir, { bytes: 1 }) })))).toBe('verify_failed');
    expect(fs.readdirSync(s.dest)).toEqual([]);
    expect(fs.readdirSync(path.join(s.dataDir, 'backups'))).toEqual([]);
  });

  it('a source that cannot be selected (recordings root is a file) → copy_failed; folder removed, snapshot deleted', async () => {
    const s = seed();
    fs.rmSync(s.recordingsDir, { recursive: true, force: true });
    fs.writeFileSync(s.recordingsDir, 'not a directory');
    expect(await code(createBackup(opts(s, { includeRecordings: true })))).toBe('copy_failed');
    expect(fs.readdirSync(s.dest)).toEqual([]);
    expect(fs.readdirSync(path.join(s.dataDir, 'backups'))).toEqual([]);
  });

  it('a snapshot file that vanished → copy_failed; a missing destination → dest_unwritable; an existing folder name → dest_unwritable', async () => {
    const s = seed();
    const gone = fakeSnapshot(s.dataDir);
    expect(await code(createBackup(opts(s, { snapshot: async () => { const r = await gone(); fs.rmSync(r.path); return r; } })))).toBe('copy_failed');
    expect(fs.readdirSync(s.dest)).toEqual([]);
    expect(await code(createBackup(opts(s, { dest: path.join(s.base, 'missing') })))).toBe('dest_unwritable');
    fs.mkdirSync(path.join(s.dest, 'jarbas-backup-2026-10-07-101010'));
    expect(await code(createBackup(opts(s)))).toBe('dest_unwritable');
    expect(fs.readdirSync(path.join(s.dest, 'jarbas-backup-2026-10-07-101010'))).toEqual([]); // not ours: untouched
  });

  it('cleanup removes manifest.json first: a folder its removal leaves behind never counts as a backup', async () => {
    const s = seed();
    const rm = fs.promises.rm;
    const calls: string[] = [];
    // the folder's own removal fails (a file held open by an antivirus): only what was unlinked before it is gone
    const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (p, o) => {
      calls.push(path.basename(String(p)));
      if (String(p).endsWith('jarbas-backup-2026-10-07-101010')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return rm(p, o);
    });
    try {
      // the manifest is written, then the whole-folder validation fails (userVersion 9 > migrations 0): verify_failed
      expect(await code(createBackup(opts(s, { snapshot: fakeSnapshot(s.dataDir, { migrations: 0 }) })))).toBe('verify_failed');
    } finally {
      spy.mockRestore();
    }
    const folder = path.join(s.dest, 'jarbas-backup-2026-10-07-101010');
    expect(calls.indexOf('manifest.json')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('manifest.json')).toBeLessThan(calls.indexOf('jarbas-backup-2026-10-07-101010'));
    expect(fs.existsSync(folder)).toBe(true);
    expect(fs.existsSync(path.join(folder, 'manifest.json'))).toBe(false);
    // the retention never takes it for a backup (and never deletes it either)
    expect(await pruneBackups(s.dest, 0)).toBe(0);
    expect(fs.existsSync(folder)).toBe(true);
  });

  it('an unresolvable destination (a dangling link: an unplugged drive) is dest_unwritable, not dest_forbidden', async () => {
    const s = seed();
    const dangling = path.join(s.base, 'unplugged');
    fs.symlinkSync(path.join(s.base, 'no-such-drive'), dangling, 'junction');
    expect(await code(createBackup(opts(s, { dest: dangling, forbidden: [s.dataDir] })))).toBe('dest_unwritable');
    expect(await code(createBackup(opts(s, { dest: path.join(dangling, 'Jarbas Backups'), forbidden: [s.dataDir] })))).toBe('dest_unwritable');
  });
});
