import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { type BackupFileEntry, type BackupManifest, BackupError, manifestDigest, sortEntries } from '../../src/main/backup/manifest';
import { ASIDE_RE, ROLLBACK_RETRY_BUDGET_MS, applyRestore, asideName, deleteAsides, listAsides, partialName, planRestore, quarantinePartial, recordingsAsidePath, recoverAsides } from '../../src/main/backup/restore';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-backup-restore-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const write = (file: string, data: Buffer | string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
const read = (file: string) => fs.readFileSync(file, 'utf8');
let n = 0;
/** A backup folder with a real (tiny) sqlite database and these other files. */
function writeBackup(dir: string, files: Record<string, string>, over: Partial<BackupManifest> = {}): BackupManifest {
  const dbFile = path.join(dir, 'data', 'jarbas.db');
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec("CREATE TABLE sessions (id TEXT); CREATE TABLE tasks (id INTEGER); CREATE TABLE memories (id INTEGER, status TEXT); INSERT INTO sessions VALUES ('a'), ('b'); INSERT INTO tasks VALUES (1); INSERT INTO memories VALUES (1, 'ativa'), (2, 'substituida');");
  db.close();
  const entries: BackupFileEntry[] = [{ path: 'data/jarbas.db', bytes: fs.statSync(dbFile).size, sha256: sha(fs.readFileSync(dbFile)) }];
  for (const [rel, data] of Object.entries(files)) {
    write(path.join(dir, ...rel.split('/')), data);
    entries.push({ path: rel, bytes: Buffer.byteLength(data), sha256: sha(data) });
  }
  const base = { version: 1 as const, createdAt: 1_700_000_000_000, appVersion: '0.0.0', protocolVersion: 8, db: { userVersion: 9, migrations: 9 }, recordings: Object.keys(files).some((f) => f.startsWith('recordings/')), files: sortEntries(entries) };
  const m: BackupManifest = { ...base, ...over, sha256: manifestDigest(over.files ?? base.files) };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2));
  return m;
}
/** The machine being restored: a live database with sidecars, wake files, a profile, recordings. */
function machine() {
  const base = path.join(root, `m-${++n}`);
  const dataDir = path.join(base, 'data');
  const userDataDir = path.join(dataDir, 'desktop');
  const recordingsDir = path.join(base, 'home', 'jarbas-wakeword-recordings');
  write(path.join(dataDir, 'jarbas.db'), 'OLD DB');
  write(path.join(dataDir, 'jarbas.db-wal'), 'OLD WAL');
  write(path.join(dataDir, 'jarbas.db-shm'), 'OLD SHM');
  write(path.join(dataDir, 'run', 'daemon.json'), '{"readToken":"keep"}');
  write(path.join(dataDir, 'voice', 'wake', 'jarbas-user.onnx'), 'OLD MODEL');
  write(path.join(dataDir, 'voice', 'engines', 'whisper.exe'), 'keep');
  write(path.join(userDataDir, 'voice-settings.json'), 'OLD VOICE');
  write(path.join(userDataDir, 'routines.json'), 'OLD ROUTINES');
  write(path.join(userDataDir, 'layout.json'), 'OLD LAYOUT');
  write(path.join(userDataDir, 'backup.json'), 'KEEP PREFS');
  write(path.join(recordingsDir, 'old', '01.wav'), 'OLD WAV');
  const backup = path.join(base, 'jarbas-backup-2026-10-07-101010');
  return { base, dataDir, userDataDir, recordingsDir, backup };
}
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof BackupError ? e.code : `other:${String(e)}`;
  }
};
const NOW = 1_800_000_000_000;

/** Everything of the machine as it was before any restore: the originals, nothing of the backup, no aside. */
async function expectUntouched(m: ReturnType<typeof machine>): Promise<void> {
  expect(read(path.join(m.dataDir, 'jarbas.db'))).toBe('OLD DB');
  expect(read(path.join(m.dataDir, 'jarbas.db-wal'))).toBe('OLD WAL');
  expect(read(path.join(m.dataDir, 'jarbas.db-shm'))).toBe('OLD SHM');
  expect(read(path.join(m.dataDir, 'voice', 'wake', 'jarbas-user.onnx'))).toBe('OLD MODEL');
  expect(fs.existsSync(path.join(m.dataDir, 'voice', 'wake', 'jarbas-user.results.md'))).toBe(false);
  expect(read(path.join(m.userDataDir, 'voice-settings.json'))).toBe('OLD VOICE');
  expect(read(path.join(m.userDataDir, 'routines.json'))).toBe('OLD ROUTINES');
  expect(read(path.join(m.userDataDir, 'layout.json'))).toBe('OLD LAYOUT');
  expect(read(path.join(m.userDataDir, 'backup.json'))).toBe('KEEP PREFS');
  expect(read(path.join(m.recordingsDir, 'old', '01.wav'))).toBe('OLD WAV');
  expect(fs.readdirSync(m.recordingsDir)).toEqual(['old']);
  expect(fs.existsSync(path.join(m.dataDir, asideName(NOW)))).toBe(false);
  expect(fs.existsSync(path.join(m.userDataDir, asideName(NOW)))).toBe(false);
  expect(fs.existsSync(recordingsAsidePath(m.recordingsDir, NOW))).toBe(false);
  expect(await listAsides(m.dataDir, m.userDataDir, m.recordingsDir)).toEqual([]);
}

describe('planRestore', () => {
  it('validates and reads the counts; a backup whose database is not sqlite → manifest_invalid', async () => {
    const m = machine();
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE' });
    const plan = await planRestore(m.backup, { schemaVersion: 9 });
    expect(plan.counts).toEqual({ sessions: 2, tasks: 1, memories: 1 });
    expect(plan.folder).toBe(m.backup);
    expect(plan.manifest.files.map((f) => f.path)).toEqual(['data/jarbas.db', 'profile/voice-settings.json']);
    const bad = path.join(m.base, 'bad');
    const mm = writeBackup(bad, {});
    fs.writeFileSync(path.join(bad, 'data', 'jarbas.db'), 'not a database at all, but the right length?');
    const entries = [{ ...mm.files[0]!, bytes: fs.statSync(path.join(bad, 'data', 'jarbas.db')).size, sha256: sha(fs.readFileSync(path.join(bad, 'data', 'jarbas.db'))) }];
    fs.writeFileSync(path.join(bad, 'manifest.json'), JSON.stringify({ ...mm, files: entries, sha256: manifestDigest(entries) }));
    expect(await code(planRestore(bad, { schemaVersion: 9 }))).toBe('manifest_invalid');
    expect(await code(planRestore(path.join(m.base, 'nowhere'), { schemaVersion: 9 }))).toBe('manifest_invalid');
  });
});

describe('applyRestore (spec §3: aside, copy, never half)', () => {
  it('moves every current candidate aside (db + sidecars, wake files, profile) and copies the backup in; recordings untouched without them', async () => {
    const m = machine();
    const plan = await planRestore(m.backup, { schemaVersion: 9 }).catch(() => undefined);
    expect(plan).toBeUndefined(); // no backup yet
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE', 'profile/routines.json': 'NEW ROUTINES', 'data/voice/wake/jarbas-user.onnx': 'NEW MODEL' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    const logs: string[] = [];
    const r = await applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, log: (msg) => void logs.push(msg) });
    const asideData = path.join(m.dataDir, asideName(NOW));
    const asideProfile = path.join(m.userDataDir, asideName(NOW));
    expect(r.asides.sort()).toEqual([asideData, asideProfile].sort());
    expect(r).toMatchObject({ moved: 7, copied: 4 });
    // in place: the backup's files; a candidate absent from the backup (layout.json) is gone, not kept
    expect(fs.statSync(path.join(m.dataDir, 'jarbas.db')).size).toBe(p.manifest.files[0]!.bytes);
    expect(sha(fs.readFileSync(path.join(m.dataDir, 'jarbas.db')))).toBe(p.manifest.files[0]!.sha256);
    expect(fs.existsSync(path.join(m.dataDir, 'jarbas.db-wal'))).toBe(false);
    expect(fs.existsSync(path.join(m.dataDir, 'jarbas.db-shm'))).toBe(false);
    expect(read(path.join(m.dataDir, 'voice', 'wake', 'jarbas-user.onnx'))).toBe('NEW MODEL');
    expect(read(path.join(m.userDataDir, 'voice-settings.json'))).toBe('NEW VOICE');
    expect(read(path.join(m.userDataDir, 'routines.json'))).toBe('NEW ROUTINES');
    expect(fs.existsSync(path.join(m.userDataDir, 'layout.json'))).toBe(false);
    // aside: everything that was there, where it was
    expect(read(path.join(asideData, 'jarbas.db'))).toBe('OLD DB');
    expect(read(path.join(asideData, 'jarbas.db-wal'))).toBe('OLD WAL');
    expect(read(path.join(asideData, 'jarbas.db-shm'))).toBe('OLD SHM');
    expect(read(path.join(asideData, 'voice', 'wake', 'jarbas-user.onnx'))).toBe('OLD MODEL');
    expect(read(path.join(asideProfile, 'voice-settings.json'))).toBe('OLD VOICE');
    expect(read(path.join(asideProfile, 'routines.json'))).toBe('OLD ROUTINES');
    expect(read(path.join(asideProfile, 'layout.json'))).toBe('OLD LAYOUT');
    // untouched: run/, engines, backup.json, the recordings (the backup had none)
    expect(read(path.join(m.dataDir, 'run', 'daemon.json'))).toBe('{"readToken":"keep"}');
    expect(read(path.join(m.dataDir, 'voice', 'engines', 'whisper.exe'))).toBe('keep');
    expect(read(path.join(m.userDataDir, 'backup.json'))).toBe('KEEP PREFS');
    expect(read(path.join(m.recordingsDir, 'old', '01.wav'))).toBe('OLD WAV');
    expect(fs.existsSync(path.join(asideData, 'recordings'))).toBe(false);
    expect(logs).toEqual([]);
    expect((await listAsides(m.dataDir, m.userDataDir)).sort()).toEqual([asideData, asideProfile].sort());
  });

  it('the aside folder is named restore-aside-<AAAA-MM-DD-HHMMSS> in local time', () => {
    const t = new Date(2026, 9, 7, 9, 5, 3).getTime();
    expect(asideName(t)).toBe('restore-aside-2026-10-07-090503');
    expect(ASIDE_RE.test(asideName(t))).toBe(true);
    expect(ASIDE_RE.test(asideName(NOW))).toBe(true);
    for (const bad of ['restore-aside-1700000000000', 'restore-aside-x', 'restore-aside-2026-10-07-0905', 'xrestore-aside-2026-10-07-090503', 'restore-aside-2026-10-07-090503/']) expect(ASIDE_RE.test(bad)).toBe(false);
  });

  it("with recordings in the backup: the current recordings dir goes aside whole and the backup's comes in; without a recordings dir they are skipped", async () => {
    const m = machine();
    writeBackup(m.backup, { 'recordings/20261007-101010/01.wav': 'NEW WAV', 'recordings/20261007-101010/index.json': '{}' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    const r = await applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, log: () => {} });
    expect(read(path.join(m.recordingsDir, '20261007-101010', '01.wav'))).toBe('NEW WAV');
    expect(fs.existsSync(path.join(m.recordingsDir, 'old'))).toBe(false);
    // the recordings' aside is a sibling of the recordings root (same drive: the rename never crosses volumes)
    const recAside = recordingsAsidePath(m.recordingsDir, NOW);
    expect(path.dirname(recAside)).toBe(path.dirname(m.recordingsDir));
    expect(path.basename(recAside)).toBe(`jarbas-wakeword-recordings-aside-${asideName(NOW).slice('restore-aside-'.length)}`);
    expect(read(path.join(recAside, 'old', '01.wav'))).toBe('OLD WAV');
    expect(fs.existsSync(path.join(m.dataDir, asideName(NOW), 'recordings'))).toBe(false);
    const all = [path.join(m.dataDir, asideName(NOW)), path.join(m.userDataDir, asideName(NOW)), recAside].sort();
    expect(r.asides.sort()).toEqual(all);
    expect((await listAsides(m.dataDir, m.userDataDir, m.recordingsDir)).sort()).toEqual(all);
    expect((await listAsides(m.dataDir, m.userDataDir)).sort()).toEqual(all.filter((a) => a !== recAside));
    const m2 = machine();
    writeBackup(m2.backup, { 'recordings/20261007-101010/01.wav': 'NEW WAV' });
    const p2 = await planRestore(m2.backup, { schemaVersion: 9 });
    const logs: string[] = [];
    const r2 = await applyRestore({ plan: p2, dataDir: m2.dataDir, userDataDir: m2.userDataDir, now: () => NOW, log: (msg) => void logs.push(msg) });
    expect(r2.copied).toBe(1); // the database only
    expect(read(path.join(m2.recordingsDir, 'old', '01.wav'))).toBe('OLD WAV');
    expect(logs).toEqual(['backup: recordings in the backup skipped (no recordings dir)']);
  });

  it('a failure in the middle puts everything back: nothing of the backup stays, no aside folder is left, swap_failed', async () => {
    const m = machine();
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE', 'profile/routines.json': 'NEW ROUTINES', 'recordings/20261007-101010/01.wav': 'NEW WAV', 'data/voice/wake/jarbas-user.results.md': 'NEW RESULTS' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    // the source of the last profile file vanishes after the validation (a removable drive, a race): the copy fails
    fs.rmSync(path.join(m.backup, 'profile', 'routines.json'));
    const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
    expect(await code(applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, log: (msg, extra) => void logs.push({ msg, ...(extra !== undefined ? { extra } : {}) }) }))).toBe('swap_failed');
    await expectUntouched(m);
    expect(fs.existsSync(path.join(m.recordingsDir, '20261007-101010'))).toBe(false);
    expect(logs).toEqual([]); // the rollback itself never failed
  });

  it('a rollback step that still fails after the retries is logged with codes only (no path), every other step still runs, the file stays safe in its aside: rollback_incomplete', async () => {
    const m = machine();
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE', 'profile/routines.json': 'NEW ROUTINES' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    fs.rmSync(path.join(m.backup, 'profile', 'routines.json'));
    const realRename = fs.promises.rename.bind(fs.promises);
    let tries = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === path.join(m.userDataDir, 'layout.json')) {
        tries++;
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${String(from)}'`), { code: 'EPERM' });
      }
      return realRename(from, to);
    });
    const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
    try {
      expect(await code(applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, retryDelayMs: 0, log: (msg, extra) => void logs.push({ msg, ...(extra !== undefined ? { extra } : {}) }) }))).toBe('rollback_incomplete');
    } finally {
      spy.mockRestore();
    }
    expect(tries).toBe(10); // EPERM is retried (Windows antivirus/indexer) before giving up
    expect(logs).toEqual([{ msg: 'backup: rollback step failed after a failed restore', extra: { code: 'restore_rollback_failed', step: 'put_back', errno: 'EPERM' } }]);
    expect(JSON.stringify(logs)).not.toContain(path.basename(root));
    // everything else is back; layout.json waits in its aside (never lost), which therefore stays listed
    expect(read(path.join(m.dataDir, 'jarbas.db'))).toBe('OLD DB');
    expect(read(path.join(m.dataDir, 'jarbas.db-wal'))).toBe('OLD WAL');
    expect(read(path.join(m.userDataDir, 'voice-settings.json'))).toBe('OLD VOICE');
    expect(read(path.join(m.userDataDir, 'routines.json'))).toBe('OLD ROUTINES');
    expect(fs.existsSync(path.join(m.userDataDir, 'layout.json'))).toBe(false);
    expect(read(path.join(m.userDataDir, asideName(NOW), 'layout.json'))).toBe('OLD LAYOUT');
    expect(fs.existsSync(path.join(m.dataDir, asideName(NOW)))).toBe(false);
    expect(await listAsides(m.dataDir, m.userDataDir)).toEqual([path.join(m.userDataDir, asideName(NOW))]);
  });

  it('the database is one unit with its sidecars: when the copied jarbas.db cannot be removed, the old -wal/-shm never come back next to it (rollback_incomplete)', async () => {
    const m = machine();
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE', 'profile/routines.json': 'NEW ROUTINES' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    fs.rmSync(path.join(m.backup, 'profile', 'routines.json'));
    const realRm = fs.promises.rm.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, opts) => {
      if (String(target) === path.join(m.dataDir, 'jarbas.db')) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return realRm(target, opts);
    });
    const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
    try {
      expect(await code(applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, retryDelayMs: 0, log: (msg, extra) => void logs.push({ msg, ...(extra !== undefined ? { extra } : {}) }) }))).toBe('rollback_incomplete');
    } finally {
      spy.mockRestore();
    }
    const asideData = path.join(m.dataDir, asideName(NOW));
    // in place: the backup's database alone (it could not be removed), never with the old WAL
    expect(sha(fs.readFileSync(path.join(m.dataDir, 'jarbas.db')))).toBe(p.manifest.files[0]!.sha256);
    expect(fs.existsSync(path.join(m.dataDir, 'jarbas.db-wal'))).toBe(false);
    expect(fs.existsSync(path.join(m.dataDir, 'jarbas.db-shm'))).toBe(false);
    // the old unit stays whole in the aside
    expect(read(path.join(asideData, 'jarbas.db'))).toBe('OLD DB');
    expect(read(path.join(asideData, 'jarbas.db-wal'))).toBe('OLD WAL');
    expect(read(path.join(asideData, 'jarbas.db-shm'))).toBe('OLD SHM');
    // everything else is back
    expect(read(path.join(m.dataDir, 'voice', 'wake', 'jarbas-user.onnx'))).toBe('OLD MODEL');
    expect(read(path.join(m.userDataDir, 'voice-settings.json'))).toBe('OLD VOICE');
    expect(read(path.join(m.userDataDir, 'routines.json'))).toBe('OLD ROUTINES');
    expect(read(path.join(m.userDataDir, 'layout.json'))).toBe('OLD LAYOUT');
    expect(fs.existsSync(path.join(m.userDataDir, asideName(NOW)))).toBe(false);
    expect(await listAsides(m.dataDir, m.userDataDir, m.recordingsDir)).toEqual([asideData]);
    expect(logs.map((l) => l.extra?.step)).toEqual(['remove_copied', 'put_back', 'db_sidecars_left_aside']);
    expect(JSON.stringify(logs)).not.toContain(path.basename(root));
  });

  it('the rollback has ONE retry budget: 50 copies whose removal always fails EPERM end well within it, no sleep after it runs out', async () => {
    const m = machine();
    const files: Record<string, string> = {};
    for (let i = 0; i <= 50; i++) files[`recordings/20261007-101010/${String(i).padStart(2, '0')}.wav`] = `WAV ${i}`;
    writeBackup(m.backup, files);
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    fs.rmSync(path.join(m.backup, 'recordings', '20261007-101010', '50.wav')); // the last copy fails: 50 recordings already in
    let clock = NOW;
    let sleeps = 0;
    let sleepsAtExhaustion: number | undefined;
    const realRm = fs.promises.rm.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, opts) => {
      if (String(target).startsWith(m.recordingsDir + path.sep)) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return realRm(target, opts);
    });
    const steps: unknown[] = [];
    try {
      const outcome = await code(
        applyRestore({
          plan: p,
          dataDir: m.dataDir,
          userDataDir: m.userDataDir,
          recordingsDir: m.recordingsDir,
          now: () => clock,
          sleep: async (ms) => {
            sleeps++;
            clock += ms;
          },
          log: (_msg, extra) => {
            steps.push(extra?.step);
            if (extra?.step === 'retry_budget_exhausted') sleepsAtExhaustion = sleeps;
          },
        }),
      );
      expect(outcome).toBe('rollback_incomplete');
    } finally {
      spy.mockRestore();
    }
    expect(clock - NOW).toBeLessThanOrEqual(ROLLBACK_RETRY_BUDGET_MS + 200); // never past the budget (+ the last pause)
    expect(sleepsAtExhaustion).toBeDefined();
    expect(sleeps).toBe(sleepsAtExhaustion); // not one sleep after the budget ran out
    expect(steps.filter((s) => s === 'retry_budget_exhausted')).toHaveLength(1);
    expect(steps.filter((s) => s === 'remove_copied')).toHaveLength(50); // every copy still got its try
    // what could be put back is back: the database unit, the profile; the old recordings wait in their aside
    expect(read(path.join(m.dataDir, 'jarbas.db'))).toBe('OLD DB');
    expect(read(path.join(m.dataDir, 'jarbas.db-wal'))).toBe('OLD WAL');
    expect(read(path.join(m.userDataDir, 'layout.json'))).toBe('OLD LAYOUT');
    expect(read(path.join(recordingsAsidePath(m.recordingsDir, NOW), 'old', '01.wav'))).toBe('OLD WAV');
  });

  it('a forward move that fails on the Nth file (some aside, nothing copied yet) → everything put back, swap_failed', async () => {
    const m = machine();
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE', 'recordings/20261007-101010/01.wav': 'NEW WAV' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    const realRename = fs.promises.rename.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === path.join(m.userDataDir, asideName(NOW), 'routines.json')) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      return realRename(from, to);
    });
    const logs: string[] = [];
    try {
      expect(await code(applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, retryDelayMs: 0, log: (msg) => void logs.push(msg) }))).toBe('swap_failed');
    } finally {
      spy.mockRestore();
    }
    await expectUntouched(m);
    expect(logs).toEqual([]);
  });

  it('a transient EBUSY on a move is retried and the restore goes through', async () => {
    const m = machine();
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    const realRename = fs.promises.rename.bind(fs.promises);
    let busy = 2;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(from) === path.join(m.dataDir, 'jarbas.db') && busy-- > 0) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return realRename(from, to);
    });
    try {
      const r = await applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, retryDelayMs: 0, log: () => {} });
      expect(r).toMatchObject({ moved: 7, copied: 2 });
    } finally {
      spy.mockRestore();
    }
    expect(busy).toBe(-1);
    expect(read(path.join(m.dataDir, asideName(NOW), 'jarbas.db'))).toBe('OLD DB');
    expect(read(path.join(m.userDataDir, 'voice-settings.json'))).toBe('NEW VOICE');
  });

  it('a close() that throws during a failed copy never hides the hash_mismatch', async () => {
    const m = machine();
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    // the database (the first file copied) changes after the validation, same length
    const dbFile = path.join(m.backup, 'data', 'jarbas.db');
    const bytes = fs.readFileSync(dbFile);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    fs.writeFileSync(dbFile, bytes);
    // every handle opened from now on closes for real and then reports EIO
    const realOpen = fs.promises.open.bind(fs.promises);
    let wrapped = 0;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
      const h = await realOpen(...args);
      const realClose = h.close.bind(h);
      h.close = async () => {
        await realClose();
        throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
      };
      wrapped++;
      return h;
    });
    try {
      expect(await code(applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, retryDelayMs: 0, log: () => {} }))).toBe('hash_mismatch');
    } finally {
      spy.mockRestore();
    }
    expect(wrapped).toBe(2); // the source and the destination of the database copy
    await expectUntouched(m);
  });

  it('userDataDir === dataDir: a single aside folder, listed once', async () => {
    const m = machine();
    for (const [f, v] of [['voice-settings.json', 'OLD VOICE'], ['routines.json', 'OLD ROUTINES']] as const) write(path.join(m.dataDir, f), v);
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    const r = await applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.dataDir, now: () => NOW, log: () => {} });
    const aside = path.join(m.dataDir, asideName(NOW));
    expect(r.asides).toEqual([aside]);
    expect(read(path.join(m.dataDir, 'voice-settings.json'))).toBe('NEW VOICE');
    expect(read(path.join(aside, 'routines.json'))).toBe('OLD ROUTINES');
    expect(await listAsides(m.dataDir, m.dataDir)).toEqual([aside]);
  });

  it('TOCTOU: a file changed after the validation (same size, other bytes) is caught while copying → hash_mismatch, everything put back', async () => {
    const m = machine();
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE', 'profile/routines.json': 'NEW ROUTINES', 'recordings/20261007-101010/01.wav': 'NEW WAV' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    fs.writeFileSync(path.join(m.backup, 'recordings', '20261007-101010', '01.wav'), 'EVIL WAV'); // the same length
    expect(await code(applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, log: () => {} }))).toBe('hash_mismatch');
    await expectUntouched(m);
    // a file that grew after the validation: also caught
    fs.writeFileSync(path.join(m.backup, 'recordings', '20261007-101010', '01.wav'), 'NEW WAV');
    fs.appendFileSync(path.join(m.backup, 'profile', 'voice-settings.json'), ' and more');
    expect(await code(applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, log: () => {} }))).toBe('hash_mismatch');
    await expectUntouched(m);
  });

  it('an aside folder of the same name already there: refused before anything moves', async () => {
    const m = machine();
    writeBackup(m.backup, { 'profile/voice-settings.json': 'NEW VOICE' });
    const p = await planRestore(m.backup, { schemaVersion: 9 });
    write(path.join(m.userDataDir, asideName(NOW), 'voice-settings.json'), 'EARLIER ASIDE');
    expect(await code(applyRestore({ plan: p, dataDir: m.dataDir, userDataDir: m.userDataDir, recordingsDir: m.recordingsDir, now: () => NOW, log: () => {} }))).toBe('swap_failed');
    expect(read(path.join(m.userDataDir, asideName(NOW), 'voice-settings.json'))).toBe('EARLIER ASIDE');
    fs.rmSync(path.join(m.userDataDir, asideName(NOW)), { recursive: true });
    await expectUntouched(m);
  });

  it('listAsides / deleteAsides: only restore-aside-<AAAA-MM-DD-HHMMSS> folders, in both roots', async () => {
    const m = machine();
    const a1 = 'restore-aside-2026-10-01-101010';
    const a2 = 'restore-aside-2026-10-02-101010';
    fs.mkdirSync(path.join(m.dataDir, a1));
    fs.writeFileSync(path.join(m.dataDir, a1, 'jarbas.db'), 'x');
    fs.mkdirSync(path.join(m.userDataDir, a2));
    fs.mkdirSync(path.join(m.dataDir, 'restore-aside-x'));
    fs.mkdirSync(path.join(m.dataDir, 'restore-aside-1'));
    fs.writeFileSync(path.join(m.dataDir, 'restore-aside-2026-10-03-101010'), 'a file, not a folder');
    // a link named like an aside: never listed, never deleted through (its target survives)
    const target = path.join(m.base, 'elsewhere');
    write(path.join(target, 'precious.txt'), 'keep');
    fs.symlinkSync(target, path.join(m.dataDir, 'restore-aside-2026-10-04-101010'), 'junction');
    expect((await listAsides(m.dataDir, m.userDataDir)).sort()).toEqual([path.join(m.dataDir, a1), path.join(m.userDataDir, a2)].sort());
    expect(await deleteAsides(m.dataDir, m.userDataDir)).toBe(2);
    expect(await listAsides(m.dataDir, m.userDataDir)).toEqual([]);
    expect(fs.existsSync(path.join(m.dataDir, 'restore-aside-x'))).toBe(true);
    expect(fs.existsSync(path.join(m.dataDir, 'restore-aside-1'))).toBe(true);
    expect(fs.existsSync(path.join(m.dataDir, 'restore-aside-2026-10-03-101010'))).toBe(true);
    expect(read(path.join(target, 'precious.txt'))).toBe('keep');
    expect(fs.lstatSync(path.join(m.dataDir, 'restore-aside-2026-10-04-101010')).isSymbolicLink()).toBe(true);
    expect(await listAsides(path.join(m.base, 'nowhere'), path.join(m.base, 'nowhere2'))).toEqual([]);
    expect(await deleteAsides(path.join(m.base, 'nowhere'), path.join(m.base, 'nowhere2'))).toBe(0);
  });

  it('listAsides / deleteAsides with the recordings root: only <basename>-aside-<AAAA-MM-DD-HHMMSS> siblings, real folders', async () => {
    const m = machine();
    const home = path.dirname(m.recordingsDir);
    const ok = 'jarbas-wakeword-recordings-aside-2026-10-01-101010';
    write(path.join(home, ok, 'old', '01.wav'), 'x');
    fs.mkdirSync(path.join(home, 'jarbas-wakeword-recordings-aside-x'));
    fs.mkdirSync(path.join(home, 'other-aside-2026-10-01-101010'));
    fs.mkdirSync(path.join(home, 'restore-aside-2026-10-01-101010')); // the data/profile pattern is not matched in the home
    fs.mkdirSync(path.join(home, 'jarbasXwakeword-recordings-aside-2026-10-01-101010')); // the basename is matched literally
    fs.writeFileSync(path.join(home, 'jarbas-wakeword-recordings-aside-2026-10-02-101010'), 'a file');
    const target = path.join(m.base, 'elsewhere-rec');
    write(path.join(target, 'precious.txt'), 'keep');
    fs.symlinkSync(target, path.join(home, 'jarbas-wakeword-recordings-aside-2026-10-03-101010'), 'junction');
    expect(await listAsides(m.dataDir, m.userDataDir, m.recordingsDir)).toEqual([path.join(home, ok)]);
    expect(await deleteAsides(m.dataDir, m.userDataDir, m.recordingsDir)).toBe(1);
    expect(fs.existsSync(path.join(home, ok))).toBe(false);
    for (const left of ['jarbas-wakeword-recordings-aside-x', 'other-aside-2026-10-01-101010', 'restore-aside-2026-10-01-101010', 'jarbasXwakeword-recordings-aside-2026-10-01-101010', 'jarbas-wakeword-recordings-aside-2026-10-02-101010', 'jarbas-wakeword-recordings-aside-2026-10-03-101010']) expect(fs.existsSync(path.join(home, left)), left).toBe(true);
    expect(read(path.join(target, 'precious.txt'))).toBe('keep');
    expect(read(path.join(m.recordingsDir, 'old', '01.wav'))).toBe('OLD WAV');
  });
});

describe('recoverAsides (an interrupted restore put back: database unit first, never over something)', () => {
  const AT = new Date(2026, 9, 7, 10, 10, 10).getTime();
  const base = () => {
    const b = path.join(root, `recover-${++n}`);
    const dataDir = path.join(b, 'data');
    const userDataDir = path.join(dataDir, 'desktop');
    fs.mkdirSync(userDataDir, { recursive: true });
    return { dataDir, userDataDir, asideData: path.join(dataDir, asideName(AT)), asideProfile: path.join(userDataDir, asideName(AT)) };
  };
  const opts = (b: ReturnType<typeof base>, logs: unknown[] = []) => ({ dataDir: b.dataDir, userDataDir: b.userDataDir, at: AT, now: () => 0, log: (_m: string, e?: unknown) => void logs.push(e), retryDelayMs: 0 });

  it('the database with its sidecars, then every other file; empty asides removed', async () => {
    const b = base();
    for (const f of ['jarbas.db', 'jarbas.db-wal', 'jarbas.db-shm']) write(path.join(b.asideData, f), f);
    write(path.join(b.asideData, 'voice', 'wake', 'jarbas-user.onnx'), 'model');
    write(path.join(b.asideProfile, 'layout.json'), 'layout');
    expect(await recoverAsides(opts(b))).toEqual({ restored: 5, incomplete: false });
    for (const f of ['jarbas.db', 'jarbas.db-wal', 'jarbas.db-shm']) expect(read(path.join(b.dataDir, f))).toBe(f);
    expect(read(path.join(b.dataDir, 'voice', 'wake', 'jarbas-user.onnx'))).toBe('model');
    expect(read(path.join(b.userDataDir, 'layout.json'))).toBe('layout');
    expect(fs.existsSync(b.asideData)).toBe(false);
    expect(fs.existsSync(b.asideProfile)).toBe(false);
  });

  it('dbOnly moves the database unit only; a taken database place keeps the whole unit aside (incomplete, codes only)', async () => {
    const b = base();
    for (const f of ['jarbas.db', 'jarbas.db-wal']) write(path.join(b.asideData, f), f);
    write(path.join(b.asideProfile, 'layout.json'), 'layout');
    expect(await recoverAsides({ ...opts(b), dbOnly: true })).toEqual({ restored: 2, incomplete: false });
    expect(fs.existsSync(path.join(b.asideProfile, 'layout.json'))).toBe(true);
    const b2 = base();
    for (const f of ['jarbas.db', 'jarbas.db-wal']) write(path.join(b2.asideData, f), f);
    write(path.join(b2.dataDir, 'jarbas.db'), 'another');
    const logs: unknown[] = [];
    expect(await recoverAsides(opts(b2, logs))).toEqual({ restored: 0, incomplete: true });
    expect(read(path.join(b2.dataDir, 'jarbas.db'))).toBe('another');
    expect(fs.existsSync(path.join(b2.dataDir, 'jarbas.db-wal'))).toBe(false);
    expect(read(path.join(b2.asideData, 'jarbas.db-wal'))).toBe('jarbas.db-wal');
    expect(JSON.stringify(logs)).not.toContain(path.basename(root));
    expect(logs).toContainEqual({ code: 'restore_recover_failed', step: 'db_sidecars_left_aside' });
  });

  it('quarantinePartial moves only the candidates whose original waits aside (never deletes, never touches the rest)', async () => {
    const b = base();
    write(path.join(b.asideData, 'jarbas.db'), 'original');
    write(path.join(b.dataDir, 'jarbas.db'), 'partial');
    write(path.join(b.userDataDir, 'layout.json'), 'not moved yet'); // no aside counterpart: an original, stays
    write(path.join(b.dataDir, 'notes.txt'), 'not a candidate');
    expect(await quarantinePartial(opts(b))).toEqual({ moved: 1, incomplete: false });
    expect(read(path.join(b.dataDir, partialName(AT), 'jarbas.db'))).toBe('partial');
    expect(fs.existsSync(path.join(b.dataDir, 'jarbas.db'))).toBe(false);
    expect(read(path.join(b.userDataDir, 'layout.json'))).toBe('not moved yet');
    expect(read(path.join(b.dataDir, 'notes.txt'))).toBe('not a candidate');
    expect(await recoverAsides(opts(b))).toEqual({ restored: 1, incomplete: false });
    expect(read(path.join(b.dataDir, 'jarbas.db'))).toBe('original');
  });
});
