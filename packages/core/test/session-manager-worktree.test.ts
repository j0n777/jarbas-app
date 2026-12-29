import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionWorktree } from '@jarbas/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { AuditLog, EventLog, RulesRepo, SessionManager, SessionRepo, SpawnRefusedError, Store, WorktreeRefusedError, type WorktreeProvider } from '../src/index';
import { FakeAdapterFactory } from '../src/testing/index';

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-smw-')));
const DATA = path.join(ROOT, 'data');
const PROJECT = path.join(ROOT, 'proj');
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));
fs.mkdirSync(path.join(DATA, 'worktrees'), { recursive: true });
fs.mkdirSync(PROJECT);
fs.writeFileSync(path.join(DATA, 'jarbas.db'), 'x');

function setup(provider?: WorktreeProvider) {
  let n = 0;
  const store = Store.open(':memory:');
  const sessions = new SessionRepo(store);
  const audit = new AuditLog(store, () => 1);
  const factory = new FakeAdapterFactory();
  const manager = new SessionManager({
    nodeId: 'local', sessions, events: new EventLog(store, () => 1), audit, rules: new RulesRepo(store),
    factories: { pty: factory, claude: factory }, protectedPaths: [DATA], now: () => 1, newId: () => `s${++n}`,
    ...(provider ? { worktrees: provider } : {}),
  });
  return { manager, sessions, audit, factory, store };
}
const makeWorktree = (id: string): SessionWorktree => {
  const p = path.join(DATA, 'worktrees', 'proj-abc123', id);
  fs.mkdirSync(p, { recursive: true });
  return { path: p, branch: `jarbas/t-${id}` };
};
const provider = (over: Partial<WorktreeProvider> = {}): WorktreeProvider & { removed: SessionWorktree[] } => {
  const removed: SessionWorktree[] = [];
  return { removed, create: async ({ sessionId }) => makeWorktree(sessionId), remove: async ({ worktree }) => void removed.push(worktree), ...over };
};
const spec = { kind: 'pty' as const, preset: 'claude', projectRoot: PROJECT, title: 'iso', isolate: true as const };
const pre = (tool: string, input: Record<string, unknown>) => ({ tool_name: tool, tool_input: input, hook_event_name: 'PreToolUse' as const, session_id: 'c1', tool_use_id: 'tu1' });

describe('isolated branch: the permission gate follows the worktree', () => {
  it('a Read/Edit inside the worktree is allowed by rule even though it sits under the protected data dir; the project folder and the rest of the data dir ask', async () => {
    const { manager } = setup(provider());
    const info = await manager.spawn(spec, { actor: 'user' });
    const wt = info.worktree!.path;
    expect((await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(wt, 'a.ts') }))).decision).toBe('allow');
    expect((await manager.hookPreToolUse(info.id, pre('Edit', { file_path: path.join(wt, 'src', 'a.ts') }))).decision).toBe('allow');
    // the original project is outside this session's folder; the data dir around the worktree stays protected
    expect((await manager.hookPreToolUse(info.id, pre('Edit', { file_path: path.join(PROJECT, 'a.ts') }))).decision).toBe('ask');
    expect((await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(DATA, 'jarbas.db') }))).decision).toBe('ask');
    expect((await manager.hookPreToolUse(info.id, pre('Edit', { file_path: path.join(DATA, 'worktrees', 'proj-abc123', 'outro', 'a.ts') }))).decision).toBe('ask');
  });

  it('a session without a worktree keeps the plain project scope', async () => {
    const { manager } = setup(provider());
    const info = await manager.spawn({ ...spec, isolate: undefined }, { actor: 'user' });
    expect(info.worktree).toBeUndefined();
    expect((await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(PROJECT, 'a.ts') }))).decision).toBe('allow');
  });
});

describe('isolated branch: spawn and removal rules', () => {
  it('audits the branch on spawn_session and never stores the isolate flag', async () => {
    const { manager, audit, sessions } = setup(provider());
    const info = await manager.spawn(spec, { actor: 'brain' });
    const row = audit.list().find((a) => a.action === 'spawn_session')!;
    expect(JSON.parse(row.detail)).toMatchObject({ sessionId: info.id, worktree: info.worktree!.branch });
    expect(sessions.get(info.id)).not.toHaveProperty('isolate');
  });

  it('a provider refusal becomes a SpawnRefusedError("worktree_refused"), is audited and leaves no session', async () => {
    const { manager, audit, sessions, factory } = setup(provider({ create: async () => { throw new WorktreeRefusedError('esta pasta não é um repositório git'); } }));
    const err = (await manager.spawn(spec, { actor: 'user' }).catch((e) => e)) as SpawnRefusedError;
    expect(err).toBeInstanceOf(SpawnRefusedError);
    expect(err.code).toBe('worktree_refused');
    expect(sessions.list()).toEqual([]);
    expect(factory.created).toEqual([]);
    expect(JSON.parse(audit.list().find((a) => a.action === 'spawn_refused')!.detail)).toMatchObject({ reason: 'worktree_refused' });
  });

  it('a missing program is refused before any worktree is created', async () => {
    const created: string[] = [];
    const { manager, factory } = setup(provider({ create: async ({ sessionId }) => (created.push(sessionId), makeWorktree(sessionId)) }));
    factory.missing.add('claude');
    await expect(manager.spawn(spec, { actor: 'user' })).rejects.toThrow(/não está instalado/);
    expect(created).toEqual([]);
  });

  it('removeWorktree: only for a stopped session that has a worktree; a refusal keeps it and is audited', async () => {
    const p = provider();
    const { manager, sessions, audit } = setup(p);
    const info = await manager.spawn(spec, { actor: 'user' });
    await expect(manager.removeWorktree(info.id, 'user')).rejects.toThrow(/pare a sessão/);
    await manager.stop(info.id, 'test', 'user');
    p.remove = async () => { throw new WorktreeRefusedError('há 2 arquivo(s) com mudança não salva'); };
    await expect(manager.removeWorktree(info.id, 'user')).rejects.toThrow(/mudança não salva/);
    expect(sessions.get(info.id)?.worktree).toBeDefined();
    expect(audit.list().some((a) => a.action === 'remove_worktree_refused')).toBe(true);
    p.remove = async ({ worktree }) => void p.removed.push(worktree);
    const after = await manager.removeWorktree(info.id, 'user');
    expect(after.worktree).toBeUndefined();
    expect(p.removed).toEqual([info.worktree]);
    expect(JSON.parse(audit.list().find((a) => a.action === 'remove_worktree')!.detail)).toEqual({ sessionId: info.id, branch: info.worktree!.branch });
    await expect(manager.removeWorktree('nope', 'user')).rejects.toThrow(/not found/);
  });

  it('rehydrate stops an isolated session whose folder vanished instead of resuming it in the project', async () => {
    const { manager, sessions } = setup(provider());
    const info = await manager.spawn(spec, { actor: 'user' });
    fs.rmSync(info.worktree!.path, { recursive: true, force: true });
    await manager.rehydrate();
    expect(sessions.get(info.id)?.status).toBe('stopped');
  });
});

/** An isolated pty session that was open when the daemon went down and could not be resumed (its terminal died with it). */
async function lostIsolated(prov: WorktreeProvider, over: { isolate?: boolean } = {}) {
  const store = Store.open(':memory:');
  let n = 0;
  const build = () => {
    const factory = new FakeAdapterFactory({ resumable: false });
    const manager = new SessionManager({
      nodeId: 'local', sessions: new SessionRepo(store), events: new EventLog(store, () => 1), audit: new AuditLog(store, () => 1), rules: new RulesRepo(store),
      factories: { pty: factory, claude: factory }, protectedPaths: [DATA], now: () => 1, newId: () => `r${++n}`, worktrees: prov,
    });
    return { manager, factory, store };
  };
  const first = build();
  const info = await first.manager.spawn({ ...spec, ...(over.isolate === false ? { isolate: undefined } : {}) }, { actor: 'user' });
  await first.manager.shutdown();
  const second = build();
  await second.manager.rehydrate();
  expect(second.manager.lostOnRestart(info.id)).toBe(true);
  return { ...second, info, audit: new AuditLog(store, () => 1) };
}

describe('Reabrir: a session lost on restart comes back in its own worktree when the daemon can vouch for it', () => {
  it('reuses the worktree (no new one is created), hands it to the new session and takes it off the old row', async () => {
    const created: string[] = [];
    const p = provider({ create: async ({ sessionId }) => (created.push(sessionId), makeWorktree(sessionId)), verify: async () => 'ok' });
    const { manager, info, audit } = await lostIsolated(p);
    created.length = 0;
    const r = await manager.reopen(info.id, 'user');
    expect(r.worktree).toBe('reused');
    expect(created).toEqual([]);
    expect(r.session.worktree).toEqual(info.worktree);
    expect(r.session.projectRoot).toBe(PROJECT);
    expect(r.session.id).not.toBe(info.id);
    expect(manager.get(info.id)?.worktree).toBeUndefined();
    expect(JSON.parse(audit.list().filter((a) => a.action === 'reopen_session').at(-1)!.detail)).toMatchObject({ sessionId: info.id, newSessionId: r.session.id, worktree: 'reused' });
  });

  it('asks the provider about exactly the stored worktree of that project (the page\'s word is not an input)', async () => {
    const seen: unknown[] = [];
    const p = provider({ verify: async (req) => (seen.push(req), 'ok') });
    const { manager, info } = await lostIsolated(p);
    await manager.reopen(info.id, 'user');
    expect(seen).toEqual([{ projectRoot: PROJECT, worktree: info.worktree }]);
  });

  it('a worktree that is gone: reopens in the project folder and says so; the old row keeps its record', async () => {
    const p = provider({ verify: async () => 'gone' });
    const { manager, info } = await lostIsolated(p);
    const r = await manager.reopen(info.id, 'user');
    expect(r.worktree).toBe('gone');
    expect(r.session.worktree).toBeUndefined();
    expect(r.session.projectRoot).toBe(PROJECT);
    expect(manager.get(info.id)?.worktree).toEqual(info.worktree);
  });

  it('a folder that is not a valid worktree of the project (or a provider that cannot check, or that throws) is never reused', async () => {
    for (const prov of [provider({ verify: async () => 'invalid' }), provider(), provider({ verify: async () => { throw new Error('boom'); } })]) {
      const { manager, info } = await lostIsolated(prov);
      const r = await manager.reopen(info.id, 'user');
      expect(r.worktree).toBe('invalid');
      expect(r.session.worktree).toBeUndefined();
    }
  });

  it('a session without a worktree reopens as before (in the project, worktree "none")', async () => {
    const { manager, info } = await lostIsolated(provider({ verify: async () => 'ok' }), { isolate: false });
    const r = await manager.reopen(info.id, 'user');
    expect(r.worktree).toBe('none');
    expect(r.session.worktree).toBeUndefined();
  });

  it('only a session lost on restart can be reopened', async () => {
    const { manager } = setup(provider({ verify: async () => 'ok' }));
    const info = await manager.spawn(spec, { actor: 'user' });
    await expect(manager.reopen(info.id, 'user')).rejects.toThrow(/não precisa ser reaberta/);
    await expect(manager.reopen('nope', 'user')).rejects.toThrow(/not found/);
  });

  it('the same session cannot be reopened twice', async () => {
    const { manager, info } = await lostIsolated(provider({ verify: async () => 'ok' }));
    await manager.reopen(info.id, 'user');
    await expect(manager.reopen(info.id, 'user')).rejects.toThrow(/não precisa ser reaberta/);
    expect(manager.lostOnRestart(info.id)).toBe(false);
  });
});

describe('isolated branch: hardening', () => {
  it('the gate does not enumerate siblings: 450 entries under the data dir keep a decision fast', async () => {
    const { manager } = setup(provider());
    const info = await manager.spawn(spec, { actor: 'user' });
    for (let i = 0; i < 450; i++) fs.mkdirSync(path.join(DATA, 'worktrees', `proj-x${i}`), { recursive: true });
    const wt = info.worktree!.path;
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(wt, 'a.ts') }));
    const per = (Date.now() - t0) / 5;
    expect(per).toBeLessThan(250);
    expect((await manager.hookPreToolUse(info.id, pre('Read', { file_path: path.join(wt, 'a.ts') }))).decision).toBe('allow');
  });

  it('a corrupted worktree column stops the session on rehydrate instead of resuming it in the project', async () => {
    const { manager, sessions, store } = setup(provider());
    const info = await manager.spawn(spec, { actor: 'user' });
    store.db.prepare('UPDATE sessions SET worktree = ? WHERE id = ?').run('{bad', info.id);
    await manager.rehydrate();
    expect(sessions.get(info.id)?.status).toBe('stopped');
    expect(sessions.hasInvalidWorktree(info.id)).toBe(true);
  });

  it('a NULL worktree column is a normal session (not treated as invalid)', async () => {
    const { manager, sessions } = setup(provider());
    const info = await manager.spawn({ ...spec, isolate: undefined }, { actor: 'user' });
    expect(sessions.hasInvalidWorktree(info.id)).toBe(false);
  });

  it('a tampered row pointing at the worktrees base or outside it falls back to the normal scope', async () => {
    for (const bad of [path.join(DATA, 'worktrees'), path.join(DATA, 'other'), PROJECT]) {
      const { manager, store } = setup(provider());
      const info = await manager.spawn(spec, { actor: 'user' });
      store.db.prepare('UPDATE sessions SET worktree = ? WHERE id = ?').run(JSON.stringify({ path: bad, branch: info.worktree!.branch }), info.id);
      // under the normal scope the data dir is protected: a file inside the tampered folder is NOT auto-allowed
      const target = bad === PROJECT ? path.join(DATA, 'jarbas.db') : path.join(bad, 'a.ts');
      expect((await manager.hookPreToolUse(info.id, pre('Read', { file_path: target }))).decision, bad).toBe('ask');
    }
  });
});
