import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectsRepo, Store } from '../src/index';
import { MIGRATIONS, migrate } from '../src/store/migrations';

const tmpDirs: string[] = [];
function tmpFile(name = 'jarbas.db'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-store-'));
  tmpDirs.push(dir);
  return path.join(dir, name);
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('Store', () => {
  it('opens in WAL mode with schema version 14', () => {
    const store = Store.open(tmpFile());
    const mode = store.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    const ver = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(mode.journal_mode).toBe('wal');
    expect(ver.user_version).toBe(18);
    store.close();
  });

  it('upgrades a populated v2 database to v9, keeping its data', () => {
    const file = tmpFile();
    const v2 = new DatabaseSync(file);
    migrate(v2, MIGRATIONS.slice(0, 2));
    v2.prepare('INSERT INTO projects (root, name, created_at) VALUES (?, ?, ?)').run('/legacy/root', 'Legado', 7);
    v2.prepare("INSERT INTO kv (key, value) VALUES ('rules:/legacy/root', '{}')").run();
    v2.close();
    const store = Store.open(file);
    expect((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(18);
    expect(new ProjectsRepo(store).list()).toEqual([{ root: '/legacy/root', displayRoot: '/legacy/root', realRoot: path.resolve('/legacy/root'), name: 'Legado', createdAt: 7 }]);
    expect(store.db.prepare("SELECT value FROM kv WHERE key = 'rules:/legacy/root'").get()).toEqual({ value: '{}' });
    store.close();
  });

  it('upgrades a populated v7 database to v9 additively, keeping conversations and messages', () => {
    const file = tmpFile();
    const v7 = new DatabaseSync(file);
    migrate(v7, MIGRATIONS.slice(0, 7));
    v7.prepare("INSERT INTO conversations (id, started_at) VALUES ('c1', 5)").run();
    v7.prepare("INSERT INTO messages (conversation_id, ts, role, text) VALUES ('c1', 6, 'user', 'olá avião')").run();
    v7.close();
    const store = Store.open(file);
    expect((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(18);
    expect(store.db.prepare("SELECT id, started_at, read_untrusted, focus_task_id FROM conversations WHERE id = 'c1'").get()).toEqual({
      id: 'c1',
      started_at: 5,
      read_untrusted: 0,
      focus_task_id: null,
    });
    expect(store.db.prepare('SELECT text, task_id FROM messages').all()).toEqual([{ text: 'olá avião', task_id: null }]);
    expect(store.db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH '\"aviao\"'").all()).toHaveLength(1);
    expect(store.db.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 0 });
    store.close();
  });

  it('upgrades a populated v8 database to v9 additively: existing tasks are not tainted_write', () => {
    const file = tmpFile();
    const v8 = new DatabaseSync(file);
    migrate(v8, MIGRATIONS.slice(0, 8));
    v8.prepare("INSERT INTO tasks (title, status, summary, created_at, updated_at, last_activity_at) VALUES ('t', 'a_fazer', '', 1, 1, 1)").run();
    v8.close();
    const store = Store.open(file);
    expect((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(18);
    expect(store.db.prepare('SELECT title, tainted_write FROM tasks').all()).toEqual([{ title: 't', tainted_write: 0 }]);
    store.close();
  });

  it('upgrades a populated v9 database to v10 additively: existing sessions have no external origin', () => {
    const file = tmpFile();
    const v9 = new DatabaseSync(file);
    migrate(v9, MIGRATIONS.slice(0, 9));
    v9.prepare("INSERT INTO sessions (id, node_id, kind, preset, project_root, title, role, status, created_at, updated_at, resume_state) VALUES ('s1', 'n', 'pty', 'claude', '/p', 't', 'worker', 'done', 1, 1, 'r')").run();
    v9.close();
    const store = Store.open(file);
    expect(MIGRATIONS).toHaveLength(18);
    expect(store.db.prepare('SELECT id, resume_state, external_origin FROM sessions').all()).toEqual([{ id: 's1', resume_state: 'r', external_origin: null }]);
    store.close();
  });

  it('is idempotent across reopen', () => {
    const file = tmpFile();
    Store.open(file).close();
    const store = Store.open(file);
    const ver = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(ver.user_version).toBe(18);
    store.close();
  });

  it('quarantines a corrupt database and starts fresh', () => {
    const file = tmpFile();
    fs.writeFileSync(file, 'this is not a sqlite database'.repeat(200));
    let moved = '';
    const store = Store.open(file, { onCorrupt: (movedTo) => { moved = movedTo; }, now: () => 42 });
    expect(moved).toBe(`${file}.corrupt-42`);
    expect(fs.existsSync(moved)).toBe(true);
    store.db.prepare("INSERT INTO kv (key, value) VALUES ('a', 'b')").run();
    store.close();
  });

  it('quarantines a structurally corrupt database with a valid header', () => {
    const file = tmpFile();
    const first = Store.open(file);
    const ins = first.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)');
    first.transaction(() => {
      for (let i = 0; i < 2000; i++) ins.run(`key-${i}`, 'x'.repeat(200));
    });
    first.close();
    const buf = fs.readFileSync(file);
    expect(buf.length).toBeGreaterThan(8192);
    buf.fill(0xab, 4096, buf.length - 4096);
    fs.writeFileSync(file, buf);
    let moved = '';
    const store = Store.open(file, { onCorrupt: (movedTo) => { moved = movedTo; }, now: () => 7 });
    expect(moved).toBe(`${file}.corrupt-7`);
    expect(fs.existsSync(moved)).toBe(true);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'key-%'").get()).toEqual({ n: 0 });
    store.close();
  });

  it('does not leave stale -wal/-shm sidecars next to the fresh database', () => {
    const file = tmpFile();
    fs.writeFileSync(file, 'this is not a sqlite database'.repeat(200));
    fs.writeFileSync(`${file}-wal`, 'stale-wal');
    fs.writeFileSync(`${file}-shm`, 'stale-shm');
    const store = Store.open(file, { now: () => 9 });
    // SQLite itself discards sidecars of an unreadable db when the failed connection closes,
    // so whatever survives to quarantine time is moved; nothing stale may remain under the live name.
    expect(fs.readFileSync(`${file}.corrupt-9`, 'utf8')).toContain('not a sqlite');
    for (const suffix of ['-wal', '-shm']) {
      const live = `${file}${suffix}`;
      if (fs.existsSync(live)) expect(fs.readFileSync(live, 'utf8')).not.toContain('stale');
    }
    store.db.prepare("INSERT INTO kv (key, value) VALUES ('a', 'b')").run();
    store.close();
  });

  it('still opens a fresh database when onCorrupt throws', () => {
    const file = tmpFile();
    fs.writeFileSync(file, 'this is not a sqlite database'.repeat(200));
    const store = Store.open(file, { onCorrupt: () => { throw new Error('cb failed'); }, now: () => 5 });
    expect(fs.existsSync(`${file}.corrupt-5`)).toBe(true);
    store.close();
  });

  it('does not quarantine on non-corruption open failures', () => {
    const dir = tmpFile('db-as-dir');
    fs.mkdirSync(dir);
    let called = false;
    expect(() => Store.open(dir, { onCorrupt: () => { called = true; }, now: () => 1 })).toThrow();
    expect(called).toBe(false);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(fs.readdirSync(path.dirname(dir))).toEqual(['db-as-dir']);
  });

  it('keeps the audit table append-only', () => {
    const store = Store.open(tmpFile());
    store.db.prepare("INSERT INTO audit (ts, actor, action, detail) VALUES (1, 'system', 'x', '{}')").run();
    expect(() => store.db.exec("UPDATE audit SET actor = 'user'")).toThrow(/append-only/);
    expect(() => store.db.exec('DELETE FROM audit')).toThrow(/append-only/);
    store.close();
  });

  it('rolls back failed transactions', () => {
    const store = Store.open(tmpFile());
    expect(() =>
      store.transaction(() => {
        store.db.prepare("INSERT INTO kv (key, value) VALUES ('k', 'v')").run();
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(store.db.prepare("SELECT * FROM kv WHERE key = 'k'").get()).toBeUndefined();
    store.close();
  });

  it('opens with synchronous = FULL', () => {
    const store = Store.open(tmpFile());
    expect(store.db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
    store.close();
  });

  it('does not mask the original error when ROLLBACK fails in a transaction', () => {
    const store = Store.open(tmpFile());
    try {
      expect(() =>
        store.transaction(() => {
          store.db.exec('ROLLBACK'); // the transaction is already gone when fn throws
          throw new Error('original failure');
        }),
      ).toThrow('original failure');
    } finally {
      store.close();
    }
  });

  it('does not mask the original migration error when ROLLBACK fails', () => {
    const db = new DatabaseSync(':memory:');
    // COMMIT ends the migration's transaction, then the next statement fails.
    expect(() => migrate(db, ['CREATE TABLE t (a); COMMIT; SELECT no_such_function();'])).toThrow(/no_such_function/);
    db.close();
  });

  it('refuses a database from a newer version without quarantining it', () => {
    const file = tmpFile();
    const first = Store.open(file);
    first.db.exec('PRAGMA user_version = 99');
    first.close();
    let called = false;
    expect(() => Store.open(file, { onCorrupt: () => { called = true; }, now: () => 3 })).toThrow(/newer version of Jarbas/);
    expect(called).toBe(false);
    expect(fs.existsSync(`${file}.corrupt-3`)).toBe(false);
    const db = new DatabaseSync(file);
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 99 });
    db.close();
  });
});
