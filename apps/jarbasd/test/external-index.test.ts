import fs from 'node:fs';
import path from 'node:path';
import { ExternalIndexRepo, Store } from '@jarbas/core';
import { EXTERNAL_LIST_MAX } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalIndexer, kvScope } from '../src/external-index';
import { ExternalSessions } from '../src/external-sessions';
import { cleanup, line, uuid, world } from './helpers/external-world';

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await cleanup();
});

// a generous round budget: file opens can be slow on a loaded machine (real-time antivirus)
function boot(over: { roundMs?: number; maxRows?: number; everyMs?: number } = {}) {
  const w = world();
  const store = Store.open(':memory:');
  const repo = new ExternalIndexRepo(store);
  const audit: [string, Record<string, unknown>][] = [];
  const mk = (extra = {}) => new ExternalIndexer({ repo, scanner: w.sessions, scope: kvScope(store), homeDir: w.home, now: () => Date.now(), log: vi.fn(), audit: (a, d) => audit.push([a, d]), roundMs: 600_000, ...over, ...extra });
  const indexer = mk();
  w.sessions.setIndexSource(indexer);
  return { w, store, repo, indexer, audit, mk };
}

describe('ExternalIndexer (Item 0)', () => {
  it('off by default: nothing is persisted; the status is a live preview', async () => {
    const { w, repo, indexer } = boot();
    const a = path.join(w.base, 'a');
    w.add(1, a);
    w.add(2, a);
    w.add(3, path.join(w.base, 'b'));
    w.addCodex(4, a);
    const s = await indexer.status();
    expect(s).toMatchObject({ mode: 'off', persisted: false, scanning: false, total: 4, byProvider: { claude: 3, codex: 1, opencode: 0 } });
    expect(s.folders[0]).toEqual({ cwd: a, count: 3 });
    expect(repo.counts().total).toBe(0);
  });

  it('setScope("all") indexes every provider: the tool titles, no message text, audit by counts only', async () => {
    const { w, repo, indexer, audit } = boot();
    w.add(1, path.join(w.base, 'a'), 'Corrige o login');
    w.addCodex(2, path.join(w.base, 'a'));
    const st = await indexer.setScope('all');
    await indexer.scanNow();
    expect(st.mode).toBe('all');
    expect(repo.counts()).toEqual({ total: 2, byProvider: { claude: 1, codex: 1, opencode: 0 } });
    expect(repo.get('claude', uuid(1))?.title).toBe('Corrige o login');
    expect(JSON.stringify(repo.list())).not.toContain('RESPOSTA-SECRETA');
    expect(audit.find(([a]) => a === 'external_index_mode')?.[1]).toEqual({ mode: 'all', folders: 0 });
    expect(audit.find(([a]) => a === 'external_index_scan')?.[1]).toMatchObject({ sessions: 2, partial: false });
    expect(JSON.stringify(audit)).not.toContain('Corrige');
    expect(JSON.stringify(audit)).not.toContain(uuid(1));
  });

  it('is incremental: the second round reads nothing, a touched file is read once, a deleted file disappears', async () => {
    const { w, repo, indexer } = boot();
    const f1 = w.add(1, path.join(w.base, 'a'));
    w.add(2, path.join(w.base, 'a'));
    await indexer.setScope('all');
    await indexer.scanNow();
    const open = vi.spyOn(fs.promises, 'open');
    await indexer.scanNow();
    expect(open).not.toHaveBeenCalled();
    fs.appendFileSync(f1, line({ type: 'user', message: { role: 'user', content: 'mais' } }));
    fs.utimesSync(f1, 1_790_000_000, 1_790_000_000);
    await indexer.scanNow();
    expect(open).toHaveBeenCalledTimes(1);
    fs.rmSync(f1);
    await indexer.scanNow();
    expect(repo.list().map((r) => r.externalId)).toEqual([uuid(2)]);
  });

  it('a round without time budget persists nothing and reports partial; the next normal round finishes', async () => {
    const { w, repo, indexer, audit, mk } = boot({ roundMs: 0 });
    for (let i = 1; i <= 3; i++) w.add(i, path.join(w.base, 'a'));
    await indexer.setScope('all');
    await indexer.scanNow();
    expect(repo.counts().total).toBe(0);
    expect(audit.filter(([a]) => a === 'external_index_scan').at(-1)?.[1]).toMatchObject({ partial: true });
    await mk({ roundMs: 600_000 }).scanNow();
    expect(repo.counts().total).toBe(3);
  });

  it('a history longer than one round is read in rounds that follow each other, and says so until the end', async () => {
    const { w, repo, audit, mk } = boot();
    for (let i = 1; i <= 9; i++) w.add(i, path.join(w.base, 'a'));
    let clock = 0;
    const indexer = mk({ roundMs: 40, everyMs: 600_000, now: () => (clock += 10) }); // a few files a round
    indexer.start();
    try {
      await indexer.setScope('all');
      expect(indexer.filling()).toBe(true);
      await vi.waitFor(() => expect(repo.counts().total).toBeGreaterThan(0), { timeout: 10_000 });
      expect(repo.counts().total).toBeLessThan(9);
      expect((await indexer.status()).scanning).toBe(true);
      await vi.waitFor(() => expect(indexer.filling()).toBe(false), { timeout: 25_000, interval: 100 });
      expect(repo.counts().total).toBe(9);
      expect(audit.filter(([k]) => k === 'external_index_scan').at(-1)?.[1]).toMatchObject({ sessions: 9, partial: false });
      expect((await indexer.status()).scanning).toBe(false);
    } finally {
      await indexer.stop();
    }
  }, 40_000);

  it('turning the index off stops the follow-up rounds', async () => {
    const { w, repo, mk } = boot();
    for (let i = 1; i <= 9; i++) w.add(i, path.join(w.base, 'a'));
    let clock = 0;
    const indexer = mk({ roundMs: 40, everyMs: 600_000, now: () => (clock += 10) });
    indexer.start();
    try {
      await indexer.setScope('all');
      await indexer.scanNow();
      await indexer.setScope('off');
      expect(indexer.filling()).toBe(false);
      await new Promise((r) => setTimeout(r, 1300));
      expect(repo.counts().total).toBe(0);
    } finally {
      await indexer.stop();
    }
  });

  it('scope "folders" indexes only those folders; any change purges rows but keeps the aliases; bad folder lists are refused', async () => {
    const { w, repo, indexer } = boot();
    const a = path.join(w.base, 'a');
    w.add(1, a);
    w.add(2, path.join(w.base, 'b'));
    await indexer.setScope('folders', [a]);
    await indexer.scanNow();
    expect(repo.list().map((r) => r.externalId)).toEqual([uuid(1)]);
    expect(indexer.setAlias('claude', uuid(1), '  E-book  ')).toBe('E-book');
    await indexer.setScope('off');
    expect(repo.counts().total).toBe(0);
    expect(repo.aliasOf('claude', uuid(1))).toBe('E-book');
    await expect(indexer.setScope('folders', [])).rejects.toThrow('pastas inválidas');
    await expect(indexer.setScope('folders', ['C:\\x\u0000y'])).rejects.toThrow('pastas inválidas');
    await expect(indexer.setScope('folders', Array.from({ length: 101 }, (_, i) => `C:\\p${i}`))).rejects.toThrow('pastas inválidas');
    await expect(indexer.setScope('all', ['C:\\p'])).rejects.toThrow('pastas inválidas');
  });

  it('start() scans at once and every everyMs; stop() clears the timer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { w, repo, indexer } = boot({ everyMs: 1000 });
    w.add(1, path.join(w.base, 'a'));
    await indexer.setScope('all');
    indexer.start();
    await indexer.scanNow();
    expect(repo.counts().total).toBe(1);
    w.add(2, path.join(w.base, 'a'));
    await vi.advanceTimersByTimeAsync(1000);
    await indexer.scanNow();
    expect(repo.counts().total).toBe(2);
    await indexer.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the index holds more than the display cap of 500', async () => {
    const { w, repo, indexer } = boot();
    for (let i = 1; i <= EXTERNAL_LIST_MAX + 20; i++) w.add(i, path.join(w.base, 'a'));
    await indexer.setScope('all');
    await indexer.scanNow();
    expect(repo.counts().total).toBe(EXTERNAL_LIST_MAX + 20);
    expect((await indexer.list('claude')).length).toBe(EXTERNAL_LIST_MAX);
    expect(indexer.all(10_000)).toHaveLength(EXTERNAL_LIST_MAX + 20);
  }, 900_000);

  it('facts(): recentlyActive from a fresh lstat; undefined once the file is gone', async () => {
    const { w, indexer } = boot();
    const f = w.add(1, path.join(w.base, 'a'));
    await indexer.setScope('all');
    await indexer.scanNow();
    const nowSec = Math.floor(Date.now() / 1000);
    fs.utimesSync(f, nowSec, nowSec);
    expect(indexer.facts('claude', uuid(1))).toMatchObject({ recentlyActive: true, resumable: true, name: 'pedido 1' });
    fs.utimesSync(f, nowSec - 600, nowSec - 600);
    expect(indexer.facts('claude', uuid(1))?.recentlyActive).toBe(false);
    fs.rmSync(f);
    expect(indexer.facts('claude', uuid(1))).toBeUndefined();
  });

  it('maxRows keeps the most recent', async () => {
    const { w, repo, indexer } = boot({ maxRows: 3 });
    for (let i = 1; i <= 5; i++) w.add(i, path.join(w.base, 'a'));
    await indexer.setScope('all');
    await indexer.scanNow();
    expect(repo.list().map((r) => r.externalId)).toEqual([uuid(5), uuid(4), uuid(3)]);
  });

  it('with no home it never touches the file system', async () => {
    const store = Store.open(':memory:');
    const scanner = new ExternalSessions({ homeDir: undefined, ignoredRoots: [], resumable: () => ({ claude: true, codex: true }), log: vi.fn() });
    const indexer = new ExternalIndexer({ repo: new ExternalIndexRepo(store), scanner, scope: kvScope(store), homeDir: undefined, log: vi.fn(), audit: vi.fn() });
    const spies = (['lstat', 'readdir', 'open', 'stat'] as const).map((k) => vi.spyOn(fs.promises, k));
    await indexer.setScope('all');
    await indexer.scanNow();
    expect(await indexer.status()).toMatchObject({ total: 0 });
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});
