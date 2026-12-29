import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ConversationRepo, Store } from '../src/index';
import { ensureFtsHealthy, FTS_FULL_CHECK_INTERVAL_MS } from '../src/store/fts';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-fts-'));
  tmpDirs.push(dir);
  return path.join(dir, 'jarbas.db');
}

const stamp = (db: DatabaseSync) => (db.prepare("SELECT value FROM kv WHERE key = 'fts_full_check_at'").get() as { value: string } | undefined)?.value;

/** Same row count, different indexed text: only the full index-against-content check can see this. */
function desyncSameCount(store: Store, id: number, wrongText: string) {
  store.db.prepare("INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', ?, 'avião perdido')").run(id);
  store.db.prepare('INSERT INTO messages_fts(rowid, text) VALUES (?, ?)').run(id, wrongText);
}

function seeded(): { file: string; id: number } {
  const file = tmpFile();
  const s = Store.open(file, { now: () => 1000 });
  const repo = new ConversationRepo(s);
  const id = repo.addMessage(repo.ensureOpen().id, 'user', 'avião perdido').id;
  s.close();
  return { file, id };
}

describe('ensureFtsHealthy', () => {
  it('records the full check and does not repeat it while the stamp is fresh and the cheap probe agrees', () => {
    const { file } = seeded();
    const s = Store.open(file, { now: () => 2000 }); // stamp from the first open (1000) is fresh
    expect(stamp(s.db)).toBe('1000');
    expect(ensureFtsHealthy(s.db, 3000)).toEqual([]);
    expect(stamp(s.db)).toBe('1000'); // no full check, no write
    s.close();
  });

  it('a cheap-probe mismatch (row count) triggers the full check and the rebuild, even with a fresh stamp', () => {
    const { file, id } = seeded();
    const s1 = Store.open(file, { now: () => 2000 });
    s1.db.prepare("INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', ?, 'avião perdido')").run(id);
    s1.close();
    const rebuilt: string[][] = [];
    const s2 = Store.open(file, { now: () => 3000, onFtsRebuilt: (t) => rebuilt.push(t) });
    expect(rebuilt).toEqual([['messages_fts']]);
    expect(stamp(s2.db)).toBe('3000');
    expect(new ConversationRepo(s2).search({ query: 'aviao', limit: 5 })).toHaveLength(1);
    s2.close();
  });

  it('damage the cheap probe cannot see is caught by the periodic full check, not by every open', () => {
    const { file, id } = seeded();
    const s1 = Store.open(file, { now: () => 2000 });
    desyncSameCount(s1, id, 'texto trocado');
    s1.close();
    const early: string[][] = [];
    const s2 = Store.open(file, { now: () => 1000 + FTS_FULL_CHECK_INTERVAL_MS - 1,onFtsRebuilt: (t) => early.push(t) });
    expect(early).toEqual([]); // fresh stamp + same counts: the O(n) check is skipped
    s2.close();
    const late: string[][] = [];
    const s3 = Store.open(file, { now: () => 1000 + FTS_FULL_CHECK_INTERVAL_MS + 1, onFtsRebuilt: (t) => late.push(t) });
    expect(late).toEqual([['messages_fts']]);
    expect(new ConversationRepo(s3).search({ query: 'aviao', limit: 5 })).toHaveLength(1);
    s3.close();
  });

  it('a stamp from the future (clock went back) counts as expired', () => {
    const { file, id } = seeded();
    const s1 = Store.open(file, { now: () => 9_000_000 });
    s1.db.prepare("UPDATE kv SET value = '99999999999999' WHERE key = 'fts_full_check_at'").run();
    desyncSameCount(s1, id, 'texto trocado');
    s1.close();
    const rebuilt: string[][] = [];
    Store.open(file, { now: () => 5000, onFtsRebuilt: (t) => rebuilt.push(t) }).close();
    expect(rebuilt).toEqual([['messages_fts']]);
  });

  it('an error that is not corruption (database busy) propagates and rebuilds nothing', () => {
    const { file } = seeded();
    const s = Store.open(file, { now: () => 2000 });
    s.db.exec('PRAGMA busy_timeout = 0');
    const other = new DatabaseSync(file);
    other.exec('BEGIN IMMEDIATE'); // holds the write lock
    try {
      let err: unknown;
      try {
        ensureFtsHealthy(s.db, 1000 + FTS_FULL_CHECK_INTERVAL_MS + 1); // due: needs the (write-locked) integrity-check command
      } catch (e) {
        err = e;
      }
      expect((err as { errcode?: number } | undefined)?.errcode).toBe(5);
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
    s.close();
  });
});
