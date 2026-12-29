import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { MIGRATIONS } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { SNAPSHOT_RE, backupsDir, snapshotDb, sweepSnapshots } from '../src/snapshot';
import { connect } from './helpers/client';

const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
const newDataDir = () => {
  const d = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-snapshot-')), 'data');
  dirs.push(path.dirname(d));
  return d;
};
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const start = async (dataDir: string, logs: string[] = []) => {
  const d = await startDaemon({ dataDir, factories: { pty: new FakeAdapterFactory() }, log: (m) => void logs.push(m) });
  daemons.push(d);
  return d;
};
const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
type Snap = { path: string; bytes: number; sha256: string; userVersion: number; migrations: number };

describe('snapshot_db (spec 3S-1 §4)', () => {
  it('writes a consistent copy under <dataDir>/backups with quick_check ok, the same rows, hash and schema version', async () => {
    const dataDir = newDataDir();
    const proj = path.join(path.dirname(dataDir), 'proj');
    fs.mkdirSync(proj);
    const d = await start(dataDir);
    const ctl = await connect(d.port, d.controlToken);
    try {
      await ctl.request({ type: 'register_project', root: proj, name: 'p' });
      const r = (await ctl.request({ type: 'snapshot_db' })) as Snap;
      expect(path.dirname(r.path)).toBe(backupsDir(dataDir));
      expect(SNAPSHOT_RE.test(path.basename(r.path))).toBe(true);
      expect(fs.statSync(r.path).size).toBe(r.bytes);
      expect(sha256(r.path)).toBe(r.sha256);
      expect(r.userVersion).toBe(MIGRATIONS.length);
      expect(r.migrations).toBe(MIGRATIONS.length);
      // a plain rollback-journal file: opens read-only anywhere (no -wal/-shm needed)
      const copy = new DatabaseSync(r.path, { readOnly: true });
      try {
        expect((copy.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check).toBe('ok');
        expect((copy.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('delete');
        expect((copy.prepare('SELECT count(*) AS n FROM projects').get() as { n: number }).n).toBe(1);
        expect((copy.prepare("SELECT count(*) AS n FROM audit WHERE action = 'register_project'").get() as { n: number }).n).toBe(1);
      } finally {
        copy.close();
      }
      // two snapshots never share a name; both stay until the desktop deletes them
      const r2 = (await ctl.request({ type: 'snapshot_db' })) as Snap;
      expect(r2.path).not.toBe(r.path);
      expect(fs.existsSync(r.path) && fs.existsSync(r2.path)).toBe(true);
      // single portable files: no -wal/-shm/-journal left beside them
      expect(fs.readdirSync(backupsDir(dataDir)).sort()).toEqual([path.basename(r.path), path.basename(r2.path)].sort());
      // audited by counts only (never the path)
      const rows = d.audit.list(1000).filter((a) => a.action === 'snapshot_db');
      expect(rows).toHaveLength(2);
      expect(Object.keys(JSON.parse(rows[0]!.detail) as object).sort()).toEqual(['bytes', 'userVersion']);
      expect(rows[0]!.detail).not.toContain('backups');
      // the live database is untouched and still works
      expect(await ctl.request({ type: 'list_projects' })).toHaveLength(1);
    } finally {
      ctl.close();
    }
  });

  it('the copy runs off the event loop: timers fire while it is still copying, and the result is a consistent database', async () => {
    const dataDir = newDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(path.join(dataDir, 'live.db'));
    try {
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
      const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
      db.exec('BEGIN');
      for (let i = 0; i < 3000; i++) ins.run('x'.repeat(1500));
      db.exec('COMMIT');
      let ticks = 0;
      const timer = setInterval(() => void ticks++, 1);
      let ticksWhenCopied = -1;
      let r: Snap;
      try {
        // one page per step: the old synchronous `VACUUM INTO` could not have let a single timer run before returning
        r = (await snapshotDb(db, dataDir, {
          rate: 1,
          copy: async (src, target, o) => {
            await backup(src, target, o);
            ticksWhenCopied = ticks;
          },
        })) as Snap;
      } finally {
        clearInterval(timer);
      }
      expect(ticksWhenCopied).toBeGreaterThan(0);
      const copy = new DatabaseSync(r.path, { readOnly: true });
      try {
        expect((copy.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check).toBe('ok');
        expect((copy.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n).toBe(3000);
      } finally {
        copy.close();
      }
      expect(sha256(r.path)).toBe(r.sha256);
    } finally {
      db.close();
    }
  });

  it('a failing copy removes the half-written file and rethrows', async () => {
    const dataDir = newDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(':memory:');
    try {
      await expect(
        snapshotDb(db, dataDir, {
          copy: async (_src, target) => {
            fs.writeFileSync(target, 'half');
            throw new Error('disk full');
          },
        }),
      ).rejects.toThrow('disk full');
      expect(fs.readdirSync(backupsDir(dataDir))).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('a read client is forbidden; health reports schemaVersion', async () => {
    const dataDir = newDataDir();
    const d = await start(dataDir);
    const reader = await connect(d.port, d.readToken);
    const ctl = await connect(d.port, d.controlToken);
    try {
      await expect(reader.request({ type: 'snapshot_db' })).rejects.toThrow('forbidden');
      await expect(reader.request({ type: 'audit_event', event: 'restore_done', detail: {} })).rejects.toThrow('forbidden');
      expect(await ctl.request({ type: 'health' })).toMatchObject({ schemaVersion: MIGRATIONS.length });
      expect(fs.existsSync(backupsDir(dataDir))).toBe(false);
    } finally {
      reader.close();
      ctl.close();
    }
  });

  it('orphan snapshots are swept at start; other files under backups/ are kept', async () => {
    const dataDir = newDataDir();
    const dir = backupsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'snapshot-0123456789abcdef.sqlite'), 'stale');
    fs.writeFileSync(path.join(dir, 'snapshot-0123456789abcdef.sqlite-journal'), 'stale');
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'mine');
    fs.mkdirSync(path.join(dir, 'snapshot-fedcba9876543210.sqlite')); // a directory with the name: never touched
    fs.writeFileSync(path.join(dir, 'snapshot-short.sqlite'), 'not ours');
    const logs: string[] = [];
    await start(dataDir, logs);
    expect(fs.existsSync(path.join(dir, 'snapshot-0123456789abcdef.sqlite'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'snapshot-0123456789abcdef.sqlite-journal'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'keep.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'snapshot-fedcba9876543210.sqlite'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'snapshot-short.sqlite'))).toBe(true);
    expect(logs).toContain('orphan snapshots removed');
    expect(sweepSnapshots(path.join(dataDir, 'nowhere'), () => {})).toBe(0);
  });

  it('sweep logs carry an error code, never the fs message (it carries paths)', () => {
    const dataDir = newDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(backupsDir(dataDir), 'a file where the folder should be'); // readdir: ENOTDIR
    const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
    expect(sweepSnapshots(dataDir, (msg, extra) => void logs.push({ msg, ...(extra !== undefined ? { extra } : {}) }))).toBe(0);
    expect(logs).toEqual([{ msg: 'could not read the backups directory', extra: { code: expect.stringMatching(/^[A-Z0-9_]+$/) } }]);
    expect(JSON.stringify(logs)).not.toContain(path.basename(path.dirname(dataDir)));
  });

  it('audit_event: audited as desktop_<event> with the strict detail; an invalid detail is refused', async () => {
    const dataDir = newDataDir();
    const d = await start(dataDir);
    const ctl = await connect(d.port, d.controlToken);
    try {
      expect(await ctl.request({ type: 'audit_event', event: 'backup_created', detail: { bytes: 2048, files: 4, recordings: true } })).toBeNull();
      expect(await ctl.request({ type: 'audit_event', event: 'backup_failed', detail: { code: 'dest_forbidden' } })).toBeNull();
      expect(await ctl.request({ type: 'audit_event', event: 'restore_started', detail: { backupAt: 1_700_000_000_000 } })).toBeNull();
      expect(await ctl.request({ type: 'audit_event', event: 'restore_done', detail: {} })).toBeNull();
      expect(await ctl.request({ type: 'audit_event', event: 'backup_auto', detail: { ok: false, code: 'dest_unwritable' } })).toBeNull();
      await expect(ctl.request({ type: 'audit_event', event: 'backup_created', detail: { bytes: 1, files: 1, recordings: false, folder: 'c:\\x' } } as never)).rejects.toThrow('invalid message');
      await expect(ctl.request({ type: 'audit_event', event: 'restore_done', detail: { code: 'busy' } } as never)).rejects.toThrow('invalid message');
      const rows = d.audit.list(1000).filter((a) => a.action.startsWith('desktop_'));
      expect(rows.map((r) => [r.actor, r.action, JSON.parse(r.detail)])).toEqual([
        ['user', 'desktop_backup_created', { bytes: 2048, files: 4, recordings: true }],
        ['user', 'desktop_backup_failed', { code: 'dest_forbidden' }],
        ['user', 'desktop_restore_started', { backupAt: 1_700_000_000_000 }],
        ['user', 'desktop_restore_done', {}],
        ['user', 'desktop_backup_auto', { ok: false, code: 'dest_unwritable' }],
      ]);
    } finally {
      ctl.close();
    }
  });
});
