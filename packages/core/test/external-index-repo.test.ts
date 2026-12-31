import { describe, expect, it } from 'vitest';
import { ExternalIndexRepo, MIGRATIONS, Store } from '../src/index';

const row = (id: string, o: Partial<Parameters<ExternalIndexRepo['upsert']>[0]> = {}) => ({
  provider: 'claude' as const,
  externalId: id,
  title: `t-${id}`,
  cwd: 'C:\\proj\\a',
  startedAt: 1,
  updatedAt: 100,
  bytes: 10,
  fileRel: `.claude/projects/p/${id}.jsonl`,
  fileMtime: 100,
  fileSize: 10,
  ...o,
});
const open = () => {
  const store = Store.open(':memory:');
  return { store, repo: new ExternalIndexRepo(store) };
};

describe('migration 11 + ExternalIndexRepo (Item 0)', () => {
  it('is the 11th migration and the tables exist with no message-content column', () => {
    expect(MIGRATIONS.length).toBe(18);
    const { store } = open();
    const cols = (t: string) => (store.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    expect(cols('external_index')).toEqual(['provider', 'external_id', 'title', 'cwd', 'started_at', 'updated_at', 'bytes', 'file_rel', 'file_mtime', 'file_size', 'seen_at']);
    expect(cols('external_alias')).toEqual(['provider', 'external_id', 'alias', 'updated_at']);
  });

  it('upserts (the tool title follows the file, the alias is untouched) and lists the most recent first', () => {
    const { repo } = open();
    repo.upsertMany([row('a', { updatedAt: 100 }), row('b', { updatedAt: 300 }), row('c', { updatedAt: 200, provider: 'codex', fileRel: '.codex/sessions/2026/10/02/rollout-c.jsonl' })], 5);
    repo.setAlias('claude', 'a', 'E-book', 6);
    repo.upsert(row('a', { title: 'novo título da ferramenta', updatedAt: 150 }), 7);
    expect(repo.list().map((r) => r.externalId)).toEqual(['b', 'c', 'a']);
    expect(repo.list({ provider: 'claude' }).map((r) => r.externalId)).toEqual(['b', 'a']);
    expect(repo.get('claude', 'a')).toMatchObject({ title: 'novo título da ferramenta', alias: 'E-book', updatedAt: 150 });
    expect(repo.list({ limit: 1 })).toHaveLength(1);
    expect(repo.list({ cwds: ['C:\\proj\\other'] })).toEqual([]);
    expect(repo.list({ cwds: ['C:\\proj\\a'] })).toHaveLength(3);
  });

  it('keeps verdicts by file (rows and skips), removes the vanished files, counts and folders', () => {
    const { repo } = open();
    repo.upsertMany([row('a'), row('b', { cwd: 'C:\\proj\\b' }), row('c', { cwd: 'C:\\proj\\b' })], 1);
    repo.markSkip('claude', '.claude/projects/own/x.jsonl', 5, 6);
    const v = repo.verdicts('claude');
    expect(v.get('.claude/projects/p/a.jsonl')).toEqual({ mtime: 100, size: 10, skip: false });
    expect(v.get('.claude/projects/own/x.jsonl')).toEqual({ mtime: 5, size: 6, skip: true });
    expect(repo.counts()).toEqual({ total: 3, byProvider: { claude: 3, codex: 0, opencode: 0 } });
    expect(repo.folders(10)).toEqual([{ cwd: 'C:\\proj\\b', count: 2 }, { cwd: 'C:\\proj\\a', count: 1 }]);
    const removed = repo.removeMissing('claude', new Set(['.claude/projects/p/a.jsonl']));
    expect(removed).toBe(2);
    expect(repo.list().map((r) => r.externalId)).toEqual(['a']);
    expect(repo.verdicts('claude').has('.claude/projects/own/x.jsonl')).toBe(false);
  });

  it("purge drops the index and the skips but keeps the aliases (the user's own names)", () => {
    const { repo } = open();
    repo.upsert(row('a'), 1);
    repo.setAlias('claude', 'a', 'E-book', 2);
    repo.purge();
    expect(repo.list()).toEqual([]);
    expect(repo.aliasOf('claude', 'a')).toBe('E-book');
    repo.setAlias('claude', 'a', null, 3);
    expect(repo.aliasOf('claude', 'a')).toBeUndefined();
  });

  it('an alias longer than SESSION_NAME_MAX is refused', () => {
    const { repo } = open();
    expect(() => repo.setAlias('claude', 'a', 'x'.repeat(61), 1)).toThrow(/alias/);
  });
});
