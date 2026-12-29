import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PermissionCountsRepo, Store } from '../src/index';

let base: string;
beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-counts-'));
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const clock = () => {
  let t = 1000;
  return () => ++t;
};
const rowsOf = (store: Store) => store.db.prepare('SELECT * FROM permission_counts').all();

describe('PermissionCountsRepo', () => {
  it('counts per project, kind and value, and starts again after reset', () => {
    const store = Store.open(':memory:');
    const repo = new PermissionCountsRepo(store, clock());
    expect([1, 2, 3].map(() => repo.bump('/p/a', 'command_exact', 'pnpm test'))).toEqual([1, 2, 3]);
    expect(repo.bump('/p/b', 'command_exact', 'pnpm test')).toBe(1);
    expect(repo.bump('/p/a', 'command_prefix', 'pnpm test')).toBe(1);
    expect(repo.bump('/p/a', 'command_exact', 'pnpm lint')).toBe(1);
    repo.reset('/p/a', 'command_exact', 'pnpm test');
    expect(repo.bump('/p/a', 'command_exact', 'pnpm test')).toBe(1);
    expect(repo.bump('/p/b', 'command_exact', 'pnpm test')).toBe(2);
  });

  it('treats the root the way the rules do (case-insensitive on Windows, normalized)', () => {
    const repo = new PermissionCountsRepo(Store.open(':memory:'), clock());
    const root = path.join(base, 'Proj');
    repo.bump(root, 'command_exact', 'x');
    expect(repo.bump(path.join(base, 'Proj', '.'), 'command_exact', 'x')).toBe(2);
  });

  it('never stores the command or the project path: the whole database is swept', () => {
    const file = path.join(base, 'sweep.db');
    const store = Store.open(file);
    const repo = new PermissionCountsRepo(store, clock());
    const root = path.join(base, 'zzProjetoSecretozz');
    repo.bump(root, 'command_exact', 'pnpm test --filter zzMARCADORzz');
    expect(rowsOf(store)).toHaveLength(1);
    const dump = JSON.stringify([rowsOf(store), store.db.prepare('SELECT * FROM kv').all()]);
    for (const secret of ['pnpm', 'zzMARCADORzz', 'zzProjetoSecretozz', 'zzprojetosecretozz', base, base.toLowerCase(), 'command_exact']) {
      expect(dump).not.toContain(secret);
    }
    store.db.close();
    // the file on disk too (WAL included)
    for (const f of fs.readdirSync(base).filter((n) => n.startsWith('sweep.db'))) {
      const bytes = fs.readFileSync(path.join(base, f)).toString('latin1');
      expect(bytes).not.toContain('zzMARCADORzz');
      expect(bytes).not.toContain('zzProjetoSecretozz');
    }
  });

  it('keeps the same fingerprints after the database is reopened (the salt persists)', () => {
    const file = path.join(base, 'reopen.db');
    const a = Store.open(file);
    const repoA = new PermissionCountsRepo(a, clock());
    repoA.bump('/p/a', 'command_exact', 'pnpm test');
    const before = rowsOf(a);
    a.db.close();
    const b = Store.open(file);
    const repoB = new PermissionCountsRepo(b, clock());
    expect(repoB.bump('/p/a', 'command_exact', 'pnpm test')).toBe(2);
    expect(rowsOf(b)).toHaveLength(1);
    expect((rowsOf(b)[0] as { fingerprint: string }).fingerprint).toBe((before[0] as { fingerprint: string }).fingerprint);
    b.db.close();
  });

  it('two installations do not share fingerprints (random salt)', () => {
    const one = Store.open(':memory:');
    const two = Store.open(':memory:');
    new PermissionCountsRepo(one, clock()).bump('/p/a', 'command_exact', 'pnpm test');
    new PermissionCountsRepo(two, clock()).bump('/p/a', 'command_exact', 'pnpm test');
    expect(JSON.stringify(rowsOf(one))).not.toBe(JSON.stringify(rowsOf(two)));
  });

  it('snooze zeroes the count and asks for `extra` more approvals', () => {
    const repo = new PermissionCountsRepo(Store.open(':memory:'), clock());
    repo.bump('/p/a', 'command_exact', 'pnpm test');
    repo.bump('/p/a', 'command_exact', 'pnpm test');
    repo.snooze('/p/a', 'command_exact', 'pnpm test', 10);
    expect(repo.bump('/p/a', 'command_exact', 'pnpm test')).toBe(-9);
    for (let i = 0; i < 9; i++) repo.bump('/p/a', 'command_exact', 'pnpm test');
    expect(repo.bump('/p/a', 'command_exact', 'pnpm test')).toBe(1);
    // a value never seen can be snoozed too
    repo.snooze('/p/a', 'command_exact', 'git status', 10);
    expect(repo.bump('/p/a', 'command_exact', 'git status')).toBe(-9);
  });

  it('keeps at most 2000 rows, dropping the oldest', () => {
    const store = Store.open(':memory:');
    const repo = new PermissionCountsRepo(store, clock());
    for (let i = 0; i < 2001; i++) repo.bump('/p/a', 'command_exact', `cmd ${i}`);
    expect(rowsOf(store)).toHaveLength(2000);
    // the newest is still there (count goes on), the oldest started again
    expect(repo.bump('/p/a', 'command_exact', 'cmd 2000')).toBe(2);
    expect(repo.bump('/p/a', 'command_exact', 'cmd 0')).toBe(1);
  });
});
