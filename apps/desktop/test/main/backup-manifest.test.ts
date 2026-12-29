import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BACKUP_FOLDER_RE,
  type BackupFileEntry,
  BackupError,
  BackupManifest,
  DB_REL,
  OPTIONAL_DATA_FILES,
  PROFILE_FILES,
  backupFolderName,
  isForbiddenFolder,
  isKnownRel,
  manifestDigest,
  readCounts,
  selectSources,
  sortEntries,
  validateBackup,
} from '../../src/main/backup/manifest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-backup-manifest-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const write = (file: string, data: Buffer | string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
let n = 0;
const fresh = (name: string) => {
  const d = path.join(root, `${name}-${++n}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
/** A backup folder with these files (rel → content) and a manifest computed from them, patched by `over`. */
function writeBackup(dir: string, files: Record<string, Buffer | string>, over: Partial<BackupManifest> = {}): BackupManifest {
  const entries: BackupFileEntry[] = [];
  for (const [rel, data] of Object.entries(files)) {
    write(path.join(dir, ...rel.split('/')), data);
    entries.push({ path: rel, bytes: Buffer.byteLength(data), sha256: sha(data) });
  }
  const base = { version: 1 as const, createdAt: 1_700_000_000_000, appVersion: '0.0.0', protocolVersion: 8, db: { userVersion: 9, migrations: 9 }, recordings: Object.keys(files).some((f) => f.startsWith('recordings/')), files: sortEntries(entries) };
  const m: BackupManifest = { ...base, ...over, sha256: over.sha256 ?? manifestDigest(over.files ?? base.files) };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2));
  return m;
}
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof BackupError ? e.code : `other:${String(e)}`;
  }
};

describe('manifest format (spec §2)', () => {
  it('the digest is over the entries sorted by path and changes with any field', () => {
    const a: BackupFileEntry = { path: 'data/jarbas.db', bytes: 3, sha256: 'a'.repeat(64) };
    const b: BackupFileEntry = { path: 'profile/layout.json', bytes: 5, sha256: 'b'.repeat(64) };
    expect(manifestDigest([a, b])).toBe(manifestDigest([b, a]));
    expect(manifestDigest([a, b])).toBe(sha(`data/jarbas.db\u00003\u0000${'a'.repeat(64)}\nprofile/layout.json\u00005\u0000${'b'.repeat(64)}\n`));
    expect(manifestDigest([a, { ...b, bytes: 6 }])).not.toBe(manifestDigest([a, b]));
    expect(manifestDigest([a])).not.toBe(manifestDigest([a, b]));
    expect(sortEntries([b, a]).map((e) => e.path)).toEqual(['data/jarbas.db', 'profile/layout.json']);
  });

  it('isKnownRel: the fixed data/profile files, any safe recordings path, never an escape', () => {
    for (const ok of [DB_REL, ...OPTIONAL_DATA_FILES.map((f) => `data/${f}`), ...PROFILE_FILES.map((f) => `profile/${f}`), 'recordings/20261007-101010/01.wav', 'recordings/index.json']) {
      expect(isKnownRel(ok), ok).toBe(true);
    }
    for (const bad of [
      'data/../run/daemon.json', 'profile/../../x', '/data/jarbas.db', 'c:/data/jarbas.db', 'data\\jarbas.db', 'data/sessions/x/claude-settings.json', 'data/run/daemon.json',
      'data/daemon.lock.db', 'data/status.json', 'data/voice/engines/x', 'profile/Cache/x', 'profile/evil.json', 'recordings/../x', 'recordings/', 'recordings', 'data', 'manifest.json',
      'recordings/a\u0000b', 'recordings/./x', 'other/x',
    ]) {
      expect(isKnownRel(bad), bad).toBe(false);
    }
  });

  it('backupFolderName: local time, fixed width, matches the folder pattern', () => {
    const name = backupFolderName(new Date(2026, 9, 7, 9, 5, 3).getTime());
    expect(name).toBe('jarbas-backup-2026-10-07-090503');
    expect(BACKUP_FOLDER_RE.test(name)).toBe(true);
    expect(BACKUP_FOLDER_RE.test('jarbas-backup-2026-10-07-090503-copy')).toBe(false);
  });
});

describe('selectSources (spec §1: what goes in, what never does)', () => {
  it('picks only the known optional files that exist; never run/, sessions/, the lock, engines, caches or status.json', async () => {
    const dataDir = fresh('data');
    const userDataDir = path.join(dataDir, 'desktop');
    const TOKEN = 'READ-TOKEN-NEVER-IN-A-BACKUP';
    write(path.join(dataDir, 'jarbas.db'), 'live db');
    write(path.join(dataDir, 'run', 'daemon.json'), JSON.stringify({ readToken: TOKEN }));
    write(path.join(dataDir, 'run', 'daemon.lock.db'), 'lock');
    write(path.join(dataDir, 'sessions', 's1', 'claude-settings.json'), `{"hook":"${TOKEN}"}`);
    write(path.join(dataDir, 'voice', 'wake', 'jarbas-user.onnx'), 'model');
    write(path.join(dataDir, 'voice', 'wake', 'jarbas-user.results.md'), 'results');
    write(path.join(dataDir, 'voice', 'wake', 'train.log'), 'log');
    write(path.join(dataDir, 'voice', 'engines', 'whisper.exe'), 'exe');
    write(path.join(dataDir, 'voice', 'status.json'), '{}');
    write(path.join(dataDir, 'backups', 'snapshot-0123456789abcdef.sqlite'), 'snap');
    write(path.join(userDataDir, 'voice-settings.json'), '{}');
    write(path.join(userDataDir, 'routines.json'), '{}');
    write(path.join(userDataDir, 'Cache', 'index'), 'cache');
    write(path.join(userDataDir, 'Local Storage', 'leveldb', 'x.ldb'), 'ls');
    const rels = (await selectSources({ dataDir, userDataDir, includeRecordings: true })).map((s) => s.rel).sort();
    expect(rels).toEqual(['data/voice/wake/jarbas-user.onnx', 'data/voice/wake/jarbas-user.results.md', 'profile/routines.json', 'profile/voice-settings.json']);
    // the database never comes from here (the snapshot does); layout.json only when it exists
    expect(rels).not.toContain(DB_REL);
    write(path.join(userDataDir, 'layout.json'), '{}');
    expect((await selectSources({ dataDir, userDataDir, includeRecordings: false })).map((s) => s.rel)).toContain('profile/layout.json');
    for (const s of await selectSources({ dataDir, userDataDir, includeRecordings: true })) expect(fs.readFileSync(s.abs, 'utf8')).not.toContain(TOKEN);
  });

  it('recordings: only with the flag and a dir; files only (links skipped); a missing dir is simply empty; too many files fail', async () => {
    const dataDir = fresh('data');
    const userDataDir = path.join(dataDir, 'desktop');
    const rec = path.join(root, `rec-${n}`);
    write(path.join(rec, '20261007-101010', '01.wav'), 'wav1');
    write(path.join(rec, '20261007-101010', 'index.json'), '{}');
    write(path.join(rec, 'notes.txt'), 'x');
    // a junction (no privilege needed on Windows) to a folder holding a secret: never followed
    const secret = fresh('secret');
    write(path.join(secret, 'daemon.json'), 'TOKEN');
    fs.symlinkSync(secret, path.join(rec, 'linked-dir'), 'junction');
    const withRec = (await selectSources({ dataDir, userDataDir, recordingsDir: rec, includeRecordings: true })).map((s) => s.rel).sort();
    expect(withRec).toEqual(['recordings/20261007-101010/01.wav', 'recordings/20261007-101010/index.json', 'recordings/notes.txt']);
    expect((await selectSources({ dataDir, userDataDir, recordingsDir: rec, includeRecordings: false })).map((s) => s.rel)).toEqual([]);
    expect((await selectSources({ dataDir, userDataDir, includeRecordings: true })).map((s) => s.rel)).toEqual([]);
    expect((await selectSources({ dataDir, userDataDir, recordingsDir: path.join(rec, 'missing'), includeRecordings: true })).map((s) => s.rel)).toEqual([]);
  });

  it('too many recordings fail with copy_failed just over the limit, not at it', async () => {
    const dataDir = fresh('data');
    const userDataDir = path.join(dataDir, 'desktop');
    const rec = fresh('rec-max');
    for (const f of ['a.wav', 'b.wav', 'c.wav']) write(path.join(rec, f), 'x');
    expect((await selectSources({ dataDir, userDataDir, recordingsDir: rec, includeRecordings: true, recordingsMax: 3 })).length).toBe(3);
    expect(await code(selectSources({ dataDir, userDataDir, recordingsDir: rec, includeRecordings: true, recordingsMax: 2 }))).toBe('copy_failed');
  });

  it('a recordings root that is a link, or overlaps the data dir/profile in either direction, is refused (copy_failed)', async () => {
    const base = fresh('overlap');
    const dataDir = path.join(base, 'data');
    const userDataDir = path.join(dataDir, 'desktop');
    write(path.join(dataDir, 'run', 'daemon.json'), 'READ-TOKEN');
    write(path.join(userDataDir, 'routines.json'), '{}');
    // the root is a junction to the data dir
    const link = path.join(base, 'recordings-link');
    fs.symlinkSync(dataDir, link, 'junction');
    expect(await code(selectSources({ dataDir, userDataDir, recordingsDir: link, includeRecordings: true }))).toBe('copy_failed');
    // the root is the data dir, or inside it
    expect(await code(selectSources({ dataDir, userDataDir, recordingsDir: dataDir, includeRecordings: true }))).toBe('copy_failed');
    expect(await code(selectSources({ dataDir, userDataDir, recordingsDir: path.join(dataDir, 'run'), includeRecordings: true }))).toBe('copy_failed');
    // the data dir lives under the recordings root
    expect(await code(selectSources({ dataDir, userDataDir, recordingsDir: base, includeRecordings: true }))).toBe('copy_failed');
    // overlap only matters with the flag on
    expect(await code(selectSources({ dataDir, userDataDir, recordingsDir: base, includeRecordings: false }))).toBe('ok');
  });
});

describe('isForbiddenFolder (spec §5)', () => {
  it('refuses the data dir, the profile, the repo root and anything inside them; allows siblings and parents', () => {
    const base = fresh('forbid');
    const dataDir = path.join(base, 'data');
    const userData = path.join(dataDir, 'desktop');
    const repo = path.join(base, 'repo');
    for (const d of [dataDir, userData, repo, path.join(base, 'ok')]) fs.mkdirSync(d, { recursive: true });
    const forbidden = [repo, dataDir, userData];
    expect(isForbiddenFolder(dataDir, forbidden)).toBe(true);
    expect(isForbiddenFolder(userData, forbidden)).toBe(true);
    expect(isForbiddenFolder(repo, forbidden)).toBe(true);
    expect(isForbiddenFolder(path.join(dataDir, 'backups'), forbidden)).toBe(true);
    expect(isForbiddenFolder(path.join(repo, 'docs', 'new'), forbidden)).toBe(true);
    expect(isForbiddenFolder(path.join(base, 'ok'), forbidden)).toBe(false);
    expect(isForbiddenFolder(path.join(base, 'ok', 'not-yet-created'), forbidden)).toBe(false);
    expect(isForbiddenFolder(base, forbidden)).toBe(false); // the parent of the data dir holds it: allowed (a home folder is a normal choice)
    expect(isForbiddenFolder('relative/folder', forbidden)).toBe(true);
  });
});

describe('validateBackup (spec §3/§5: everything checked before anything is copied in)', () => {
  const files = { [DB_REL]: 'sqlite bytes', 'profile/voice-settings.json': '{"enabled":false}', 'recordings/20261007-101010/01.wav': 'wav' };

  it('a valid folder returns its manifest; the schema version equal to the app\'s is accepted', async () => {
    const dir = fresh('valid');
    const m = writeBackup(dir, files, { recordings: true });
    expect(await validateBackup(dir, { schemaVersion: 9 })).toEqual(m);
    expect(await validateBackup(dir, { schemaVersion: 12 })).toEqual(m);
  });

  it('a newer backup is refused (newer_version) before any file is hashed', async () => {
    const dir = fresh('newer');
    writeBackup(dir, files, { db: { userVersion: 10, migrations: 10 } });
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('newer_version');
  });

  it('missing, corrupt, off-schema or tampered manifest → manifest_invalid', async () => {
    const dir = fresh('bad-manifest');
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('manifest_invalid');
    fs.writeFileSync(path.join(dir, 'manifest.json'), 'not json');
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('manifest_invalid');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: 2 }));
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('manifest_invalid');
    const m = writeBackup(dir, files);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...m, files: [...m.files, { path: 'profile/layout.json', bytes: 2, sha256: 'c'.repeat(64) }] }));
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('manifest_invalid'); // digest no longer matches
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...m, sha256: 'd'.repeat(64) }));
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('manifest_invalid');
  });

  it('validateBackup refuses escaping, absolute and unknown paths (manifest_invalid) and a backup without the database', async () => {
    for (const bad of ['data/../run/daemon.json', '/etc/passwd', 'c:/x/y', 'data/sessions/s/claude-settings.json', 'profile/Cache/x']) {
      const dir = fresh('escape');
      const m = writeBackup(dir, files);
      const entries = [...m.files, { path: bad, bytes: 1, sha256: 'e'.repeat(64) }];
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...m, files: entries, sha256: manifestDigest(entries) }));
      expect(await code(validateBackup(dir, { schemaVersion: 9 })), bad).toBe('manifest_invalid');
    }
    const dir = fresh('no-db');
    writeBackup(dir, { 'profile/voice-settings.json': '{}' });
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('manifest_invalid');
    const dup = fresh('dup');
    const m = writeBackup(dup, files);
    const entries = [...m.files, m.files[0]!];
    fs.writeFileSync(path.join(dup, 'manifest.json'), JSON.stringify({ ...m, files: entries, sha256: manifestDigest(entries) }));
    expect(await code(validateBackup(dup, { schemaVersion: 9 }))).toBe('manifest_invalid');
  });

  it('the recordings flag must agree with the entries (manifest_invalid either way)', async () => {
    const withRec = fresh('rec-flag');
    writeBackup(withRec, files, { recordings: false }); // recordings/… entries, flag false
    expect(await code(validateBackup(withRec, { schemaVersion: 9 }))).toBe('manifest_invalid');
    const noRec = fresh('rec-flag');
    writeBackup(noRec, { [DB_REL]: 'sqlite bytes' }, { recordings: true }); // flag true, no recordings/… entry
    expect(await code(validateBackup(noRec, { schemaVersion: 9 }))).toBe('manifest_invalid');
    const ok = fresh('rec-flag');
    writeBackup(ok, { [DB_REL]: 'sqlite bytes' });
    expect(await code(validateBackup(ok, { schemaVersion: 9 }))).toBe('ok');
  });

  it('a manifest over 16 MB is refused before being read (manifest_invalid)', async () => {
    const dir = fresh('huge');
    fs.writeFileSync(path.join(dir, 'manifest.json'), Buffer.alloc(16 * 1024 * 1024 + 1, 0x20));
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('manifest_invalid');
  });

  it('a changed, truncated or missing file → hash_mismatch', async () => {
    const dir = fresh('tamper');
    writeBackup(dir, files);
    fs.writeFileSync(path.join(dir, 'profile', 'voice-settings.json'), '{"enabled":true} ');
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('hash_mismatch');
    fs.writeFileSync(path.join(dir, 'profile', 'voice-settings.json'), '{"enabled":falsX}'); // same size, other bytes
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('hash_mismatch');
    fs.rmSync(path.join(dir, 'profile', 'voice-settings.json'));
    expect(await code(validateBackup(dir, { schemaVersion: 9 }))).toBe('hash_mismatch');
  });
});

describe('readCounts (the confirmation screen, read-only)', () => {
  it('counts sessions, tasks and active memories; a database without those tables counts zero', () => {
    const file = path.join(fresh('counts'), 'jarbas.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      CREATE TABLE tasks (id INTEGER PRIMARY KEY);
      CREATE TABLE memories (id INTEGER PRIMARY KEY, status TEXT NOT NULL);
      INSERT INTO sessions VALUES ('a'), ('b');
      INSERT INTO tasks VALUES (1);
      INSERT INTO memories VALUES (1, 'ativa'), (2, 'substituida'), (3, 'ativa');
    `);
    db.close();
    expect(readCounts(file)).toEqual({ sessions: 2, tasks: 1, memories: 2 });
    const empty = path.join(fresh('counts-empty'), 'jarbas.db');
    new DatabaseSync(empty).close();
    expect(readCounts(empty)).toEqual({ sessions: 0, tasks: 0, memories: 0 });
    expect(() => readCounts(path.join(root, 'nope', 'jarbas.db'))).toThrow();
  });

  it('is really read-only: a WAL-mode database file is byte-identical afterwards and no -wal/-shm appears', () => {
    const file = path.join(fresh('counts-ro'), 'jarbas.db');
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE sessions (id TEXT); INSERT INTO sessions VALUES ('a'); PRAGMA wal_checkpoint(TRUNCATE);`);
    db.close();
    for (const ext of ['-wal', '-shm']) fs.rmSync(`${file}${ext}`, { force: true });
    const before = { mtime: fs.statSync(file).mtimeMs, sha: sha(fs.readFileSync(file)) };
    expect(readCounts(file)).toEqual({ sessions: 1, tasks: 0, memories: 0 });
    expect(fs.statSync(file).mtimeMs).toBe(before.mtime);
    expect(sha(fs.readFileSync(file))).toBe(before.sha);
    expect(fs.existsSync(`${file}-wal`)).toBe(false);
    expect(fs.existsSync(`${file}-shm`)).toBe(false);
  });

  it('a counted name that is a view (e.g. an endless recursive CTE) is never executed: manifest_invalid', async () => {
    const file = path.join(fresh('counts-view'), 'jarbas.db');
    const db = new DatabaseSync(file);
    db.exec(`CREATE VIEW sessions AS WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT n FROM r;`);
    db.close();
    let err: unknown;
    try {
      readCounts(file);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BackupError);
    expect((err as BackupError).code).toBe('manifest_invalid');
  });
});
