import fs from 'node:fs';
import path from 'node:path';
import { EXTERNAL_LIST_MAX } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalSessions, fromRel, type IndexSource, type IndexVerdict } from '../src/external-sessions';
import { cleanup, line, uuid, world } from './helpers/external-world';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

describe('ExternalSessions.scanAll', () => {
  it('has no 500 cap (the cap stays in the live listing), reads titles/cwd/dates and never message text', async () => {
    const w = world();
    for (let i = 1; i <= EXTERNAL_LIST_MAX + 100; i++) w.add(i, path.join(w.base, `p${i % 7}`));
    const r = await w.sessions.scanAll('claude', w.opts());
    expect(r.complete).toBe(true);
    expect(r.rows).toHaveLength(EXTERNAL_LIST_MAX + 100);
    expect((await w.sessions.list('claude')).length).toBe(EXTERNAL_LIST_MAX);
    expect(JSON.stringify(r.rows)).not.toContain('RESPOSTA-SECRETA');
    expect(r.rows[0]).toMatchObject({ provider: 'claude', fileRel: expect.stringMatching(/^\.claude\/projects\/.+\.jsonl$/) });
  }, 900_000);

  it('never re-reads a file whose (mtime,size) verdict is known; a changed file is read again', async () => {
    const w = world();
    const f = w.add(1, path.join(w.base, 'a'));
    w.add(2, path.join(w.base, 'a'));
    const first = await w.sessions.scanAll('claude', w.opts());
    const known = new Map<string, IndexVerdict>(first.rows.map((r) => [r.fileRel, { mtime: r.fileMtime, size: r.fileSize, skip: false }]));
    const open = vi.spyOn(fs.promises, 'open');
    const second = await w.sessions.scanAll('claude', w.opts({ known }));
    expect(second.rows).toEqual([]);
    expect(second.reads).toBe(0);
    expect(open).not.toHaveBeenCalled();
    fs.appendFileSync(f, line({ type: 'user', message: { role: 'user', content: 'mais' } }));
    fs.utimesSync(f, 1_770_000_000, 1_770_000_000);
    const third = await w.sessions.scanAll('claude', w.opts({ known }));
    expect(third.rows.map((r) => r.externalId)).toEqual([uuid(1)]);
  });

  it('respects the time budget: nothing is read after the deadline, the files stay in `seen`, the next round finishes', async () => {
    const w = world();
    for (let i = 1; i <= 5; i++) w.add(i, path.join(w.base, 'a'));
    const none = await w.sessions.scanAll('claude', w.opts({ budgetMs: 0 }));
    expect(none).toMatchObject({ complete: false, reads: 0 });
    expect(none.rows).toEqual([]);
    expect(none.seen.size).toBe(5);
    const all = await w.sessions.scanAll('claude', w.opts());
    expect(all.rows).toHaveLength(5);
    expect(all.complete).toBe(true);
  });

  it('skips (with a verdict) out-of-scope cwds; Jarbas-owned folders are never even entered; never follows a link', async () => {
    const w = world();
    w.add(1, path.join(w.base, 'a'));
    w.add(2, path.join(w.data, 'brain', 'work')); // own folder: not enumerated at all (#ownClaudeFolder), so no skip either
    w.add(3, path.join(w.base, 'out'));
    const r = await w.sessions.scanAll('claude', w.opts({ inScope: (cwd?: string) => !cwd?.endsWith('out') }));
    expect(r.rows.map((x) => x.externalId)).toEqual([uuid(1)]);
    expect(r.skips).toHaveLength(1);
    // a linked project dir is not entered
    const outside = path.join(w.base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, `${uuid(9)}.jsonl`), line({ type: 'user', cwd: w.base, message: { role: 'user', content: 'x' } }));
    try {
      fs.symlinkSync(outside, path.join(w.home, '.claude', 'projects', 'linked'), 'junction');
    } catch {
      return; // no permission to create links here: the layout test above is what matters
    }
    const r2 = await w.sessions.scanAll('claude', w.opts());
    expect(r2.rows.map((x) => x.externalId)).not.toContain(uuid(9));
  });

  it('maxRows keeps the most recent', async () => {
    const w = world();
    for (let i = 1; i <= 5; i++) w.add(i, path.join(w.base, 'a'));
    const r = await w.sessions.scanAll('claude', w.opts({ maxRows: 2 }));
    expect(r.rows.map((x) => x.externalId)).toEqual([uuid(5), uuid(4)]);
  });

  it('maxRows counts the known sessions too, so an incremental round does not grow past it', async () => {
    const w = world();
    for (let i = 1; i <= 5; i++) w.add(i, path.join(w.base, 'a'));
    const first = await w.sessions.scanAll('claude', w.opts({ maxRows: 3 }));
    const known = new Map<string, IndexVerdict>(first.rows.map((r) => [r.fileRel, { mtime: r.fileMtime, size: r.fileSize, skip: false }]));
    const second = await w.sessions.scanAll('claude', w.opts({ maxRows: 3, known }));
    expect(second.rows).toEqual([]);
    expect(second.seen.size).toBe(3);
  });

  it('without a home it touches nothing', async () => {
    const lstat = vi.spyOn(fs.promises, 'lstat');
    const readdir = vi.spyOn(fs.promises, 'readdir');
    const s = new ExternalSessions({ homeDir: undefined, ignoredRoots: [], resumable: () => ({ claude: true, codex: true }), log: vi.fn() });
    expect((await s.scanAll('claude', { budgetMs: 1000, now: Date.now, known: new Map(), maxRows: 10 })).rows).toEqual([]);
    expect(lstat).not.toHaveBeenCalled();
    expect(readdir).not.toHaveBeenCalled();
  });
});

describe('resolve falls back to the index; rel paths cannot escape the home', () => {
  it('finds an old session the live top-500 no longer holds', async () => {
    const w = world();
    const old = w.add(1, path.join(w.base, 'a'), 'antiga', 1_700_000_000);
    for (let i = 2; i <= EXTERNAL_LIST_MAX + 5; i++) w.add(i, path.join(w.base, 'a'));
    const rel = path.relative(w.home, old).split(path.sep).join('/');
    const src: IndexSource = {
      active: () => true,
      get: (p, id) => (p === 'claude' && id === uuid(1) ? { provider: 'claude', externalId: uuid(1), title: 'antiga', cwd: path.join(w.base, 'a'), startedAt: 1, updatedAt: 1, bytes: 1, fileRel: rel, fileMtime: 1, fileSize: 1 } : undefined),
      list: async () => [],
    };
    w.sessions.setIndexSource(src);
    const r = await w.sessions.resolve('claude', uuid(1));
    expect(r.file).toBe(old);
    expect(r.entry.title).toBe('antiga');
  }, 300_000);
  it('fromRel refuses ..  and absolute paths', () => {
    expect(fromRel('C:\\h', '../x')).toBeUndefined();
    expect(fromRel('C:\\h', '.claude/../../x')).toBeUndefined();
    expect(fromRel('C:\\h', 'C:/x')).toBeUndefined();
    expect(fromRel('C:\\h', '.claude/projects/p/a.jsonl')).toBe(path.join('C:\\h', '.claude', 'projects', 'p', 'a.jsonl'));
  });
  it('a row whose file vanished is not_found at the time of use', async () => {
    const w = world();
    const src: IndexSource = {
      active: () => true,
      get: () => ({ provider: 'claude', externalId: uuid(1), title: 't', startedAt: 1, updatedAt: 1, bytes: 1, fileRel: '.claude/projects/p/gone.jsonl', fileMtime: 1, fileSize: 1 }),
      list: async () => [],
    };
    w.sessions.setIndexSource(src);
    await expect(w.sessions.resolve('claude', uuid(1))).rejects.toThrow('not_found');
  });
});
