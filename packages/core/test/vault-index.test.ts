import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ensureFtsHealthy, MIGRATIONS, NewerSchemaError, Store, VaultIndexRepo } from '../src/index';
import { migrate } from '../src/store/migrations';

const note = (path: string, over: Partial<Parameters<VaultIndexRepo['upsert']>[0]> = {}) => ({
  path,
  title: path,
  mtime: 1,
  size: 10,
  tainted: false,
  area: 'wiki',
  body: 'texto',
  ...over,
});

describe('migration 13 — vault index, reflections, skill proposals', () => {
  it('creates the tables and the extra columns on a fresh database', () => {
    const s = Store.open(':memory:');
    const names = (s.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all() as { name: string }[]).map((r) => r.name);
    for (const n of ['vault_notes', 'vault_notes_fts', 'reflections', 'skill_proposals', 'vault_notes_by_area', 'reflections_by_day', 'skill_proposals_by_status']) expect(names, n).toContain(n);
    const cols = (t: string) => (s.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    expect(cols('memory_proposals')).toEqual(expect.arrayContaining(['auto', 'origin', 'undone_at']));
    expect(cols('memories')).toEqual(expect.arrayContaining(['proposal_id', 'auto']));
    s.close();
  });

  it('reflection statuses and skill proposal statuses are closed lists; source_key is unique', () => {
    const s = Store.open(':memory:');
    const ins = (key: string, status: string) => s.db.prepare("INSERT INTO reflections (source_key, kind, status, day, created_at) VALUES (?, 'manual', ?, '2026-11-23', 1)").run(key, status);
    expect(() => ins('a', 'ok')).not.toThrow();
    expect(() => ins('a', 'ok')).toThrow();
    expect(() => ins('b', 'quebrada')).toThrow();
    expect(() => s.db.prepare("INSERT INTO skill_proposals (status, name, description, body, reason, created_at, expires_at) VALUES ('instalada', 'x', 'd', 'b', 'r', 1, 2)").run()).toThrow();
    s.close();
  });

  it('a database at version 12 upgrades to the same schema as a new one, keeping its rows; a future version is still refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-mig13-'));
    try {
      const file = path.join(dir, 'a.db');
      const old = new DatabaseSync(file);
      migrate(old, MIGRATIONS.slice(0, 12));
      old.prepare("INSERT INTO memory_proposals (status, operations, reason, created_at, expires_at) VALUES ('pendente', '[]', 'r', 1, 2)").run();
      old.close();
      const upgraded = Store.open(file);
      expect((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(17);
      expect(upgraded.db.prepare('SELECT count(*) AS n FROM memory_proposals').get()).toEqual({ n: 1 });
      const fresh = Store.open(':memory:');
      const schema = (st: Store) => st.db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
      expect(schema(upgraded)).toEqual(schema(fresh));
      upgraded.close();
      fresh.close();
      const future = new DatabaseSync(path.join(dir, 'f.db'));
      future.exec('PRAGMA user_version = 18');
      expect(() => migrate(future)).toThrow(NewerSchemaError);
      future.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an existing proposal keeps working after the upgrade (new columns default off)', () => {
    const s = Store.open(':memory:');
    s.db.prepare("INSERT INTO memory_proposals (status, operations, reason, created_at, expires_at) VALUES ('pendente', '[]', 'r', 1, 2)").run();
    expect(s.db.prepare('SELECT auto, origin, undone_at FROM memory_proposals').get()).toEqual({ auto: 0, origin: 'brain', undone_at: null });
    s.close();
  });
});

describe('VaultIndexRepo', () => {
  const open = () => {
    const s = Store.open(':memory:');
    return { s, repo: new VaultIndexRepo(s) };
  };

  it('finds by a word of the body and of the title, accent and case insensitive, best first', () => {
    const { repo } = open();
    repo.upsert(note('a.md', { title: 'Receita de pão', body: 'farinha e água' }));
    repo.upsert(note('b.md', { title: 'Outra coisa', body: 'um pão doce com açúcar' }));
    repo.upsert(note('c.md', { title: 'Nada', body: 'sem relação' }));
    expect(repo.search('PAO').map((h) => h.path)).toEqual(['a.md', 'b.md']);
    expect(repo.search('acucar').map((h) => h.path)).toEqual(['b.md']);
    expect(repo.search('agua farinha').map((h) => h.path)).toEqual(['a.md']);
    expect(repo.search('zzz')).toEqual([]);
  });

  it('a query like `a OR b*` is a literal phrase search, never an FTS operator', () => {
    const { repo } = open();
    repo.upsert(note('a.md', { body: 'alfa beta' }));
    repo.upsert(note('b.md', { body: 'gama' }));
    expect(repo.search('alfa OR gama')).toEqual([]);
    expect(repo.search('gam*')).toEqual([]);
    expect(repo.search('NOT alfa')).toEqual([]);
    expect(repo.search('body: alfa')).toEqual([]);
    expect(repo.search('"')).toEqual([]);
    expect(repo.search('   ')).toEqual([]);
    expect(repo.search('alfa beta').map((h) => h.path)).toEqual(['a.md']);
  });

  it('filters by area, limits, and returns an excerpt of at most 300 characters', () => {
    const { repo } = open();
    for (let i = 0; i < 9; i++) repo.upsert(note(`w${i}.md`, { body: `palavra ${'x'.repeat(2000)}` }));
    repo.upsert(note('o.md', { area: 'outputs', body: 'palavra' }));
    expect(repo.search('palavra', { limit: 3 })).toHaveLength(3);
    expect(repo.search('palavra', { area: 'outputs' }).map((h) => h.path)).toEqual(['o.md']);
    expect(repo.search('palavra', { area: 'fora' })).toEqual([]);
    for (const h of repo.search('palavra', { limit: 50 })) expect(h.snippet.length).toBeLessThanOrEqual(300);
  });

  it('upsert replaces (old text no longer matches), remove drops, count and signatures follow', () => {
    const { repo } = open();
    repo.upsert(note('a.md', { body: 'antigo' }));
    repo.upsert(note('a.md', { body: 'novo', mtime: 5, size: 3 }));
    expect(repo.search('antigo')).toEqual([]);
    expect(repo.search('novo')).toHaveLength(1);
    expect(repo.count()).toBe(1);
    expect(repo.signatures().get('a.md')).toEqual({ mtime: 5, size: 3, area: 'wiki' });
    repo.remove('a.md');
    expect(repo.search('novo')).toEqual([]);
    expect(repo.count()).toBe(0);
  });

  it('carries the tainted flag and lists by area (recent first) with the head of the text', () => {
    const { repo } = open();
    repo.upsert(note('a.md', { tainted: true, mtime: 1, body: 'x' }));
    repo.upsert(note('b.md', { mtime: 9, body: 'y'.repeat(5000), area: 'outputs' }));
    expect(repo.search('x')[0]!.tainted).toBe(true);
    const l = repo.list(['wiki', 'outputs'], 10);
    expect(l.map((n) => n.path)).toEqual(['b.md', 'a.md']);
    expect(l[0]!.head).toHaveLength(1200);
    expect(repo.list([], 10)).toEqual([]);
    expect(repo.countsByArea()).toEqual({ wiki: 1, outputs: 1 });
  });

  it('topFolders counts notes outside Jarbas/ by their first folder', () => {
    const { repo } = open();
    for (const p of ['Diario/a.md', 'Diario/b.md', 'Projetos/c.md', 'raiz.md']) repo.upsert(note(p, { area: 'fora' }));
    repo.upsert(note('Jarbas/wiki/x.md'));
    expect(repo.topFolders()).toEqual([
      { name: 'Diario', notes: 2 },
      { name: '', notes: 1 },
      { name: 'Projetos', notes: 1 },
    ]);
  });

  it('is derived: clearing the table loses no source data and the index is rebuilt by upserting again', () => {
    const { repo } = open();
    const all = [note('a.md', { body: 'alfa' }), note('b.md', { body: 'beta' })];
    all.forEach((n) => repo.upsert(n));
    const before = repo.search('alfa');
    repo.clear();
    expect(repo.count()).toBe(0);
    expect(repo.search('alfa')).toEqual([]);
    all.forEach((n) => repo.upsert(n));
    expect(repo.search('alfa').map((h) => h.path)).toEqual(before.map((h) => h.path));
  });

  it('the FTS health check covers the new table (a desynchronized index is rebuilt)', () => {
    const { s, repo } = open();
    repo.upsert(note('a.md', { body: 'alfa' }));
    // same row count, different indexed text: only the full check sees it
    s.db.prepare("INSERT INTO vault_notes_fts(vault_notes_fts, rowid, title, body) VALUES ('delete', 1, 'a.md', 'alfa')").run();
    s.db.prepare("INSERT INTO vault_notes_fts(rowid, title, body) VALUES (1, 'a.md', 'errado')").run();
    expect(ensureFtsHealthy(s.db, Date.now() + 8 * 24 * 3600 * 1000)).toContain('vault_notes_fts');
    expect(repo.search('alfa')).toHaveLength(1);
    expect(repo.search('errado')).toEqual([]);
  });
});
