import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionSpec } from '@jarbas/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { AuditLog, EventLog, ImportRefusedError, RulesRepo, SessionManager, SessionRepo, Store } from '../src/index';
import { FakeAdapterFactory, type FakeAdapterOptions } from '../src/testing/index';

const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-import-project-'));
afterAll(() => fs.rmSync(PROJECT, { recursive: true, force: true }));
const EXT = '0f3c1b2a-7d4e-4a5b-9c6d-1e2f3a4b5c6d';
const spec = (projectRoot = PROJECT): SessionSpec => ({ kind: 'pty', preset: 'claude', projectRoot, title: 'Corrige o login' });

function setup(factory: FakeAdapterOptions = {}, store = Store.open(':memory:')) {
  let n = 0;
  const sessions = new SessionRepo(store);
  const events = new EventLog(store, () => 1000);
  const audit = new AuditLog(store, () => 1000);
  const f = new FakeAdapterFactory(factory);
  const manager = new SessionManager({ nodeId: 'local', sessions, events, audit, rules: new RulesRepo(store), factories: { pty: f }, now: () => 1000, newId: () => `s${++n}` });
  return { store, sessions, events, audit, factory: f, manager };
}

describe('SessionManager.import (Plan 3S-2)', () => {
  it('creates the row with resume_state = externalId, attaches through resume() (never start()), audits imported: true, runs', async () => {
    const { manager, sessions, events, audit, factory } = setup({ silentState: true });
    const info = await manager.import(spec(), EXT, { actor: 'user' });
    expect(info).toMatchObject({ id: 's1', preset: 'claude', projectRoot: PROJECT, title: 'Corrige o login', role: 'worker', status: 'running' });
    expect(info.initialPrompt).toBeUndefined();
    const a = factory.last();
    expect(a.started).toBe(false);
    expect(a.resumedWith).toBe(EXT);
    // the persisted state is the external id (the adapter reported none); a later adapter state replaces it as in spawn
    expect(sessions.getResumeState('s1')).toBe(EXT);
    const spawn = audit.list().find((e) => e.action === 'spawn_session');
    expect(JSON.parse(spawn!.detail)).toMatchObject({ sessionId: 's1', preset: 'claude', imported: true });
    expect(events.sinceBounded(0, 100, 1e6).events.map((e) => e.event)).toEqual([
      { type: 'output', stream: 'system', text: 'sessão importada; continuando a conversa' },
      { type: 'status', status: 'running' },
    ]);
  });

  it('keeps the external origin (resume key, title, link) on the session across a restart, apart from resume_state', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-import-origin-'));
    try {
      const file = path.join(dir, 'jarbas.db');
      const origin = { provider: 'claude' as const, externalId: EXT, title: 'Corrigir login e logout' };
      const a = setup({}, Store.open(file));
      const info = await a.manager.import(spec(), EXT, { actor: 'user', externalOrigin: origin });
      expect(info.externalOrigin).toEqual(origin);
      // the adapter's own id replaces resume_state; the origin stays what was imported
      expect(a.sessions.getResumeState('s1')).toBe('fake-state-s1');
      await a.manager.shutdown();
      a.store.close();
      const b = new SessionRepo(Store.open(file));
      expect(b.get('s1')?.externalOrigin).toEqual(origin);
      expect(b.list()[0]?.externalOrigin).toEqual(origin);
      // a corrupt stored origin is dropped, never breaks the listing
      (b as unknown as { store: Store }).store.db.prepare("UPDATE sessions SET external_origin = '{\"provider\":\"x\"}' WHERE id = 's1'").run();
      expect(b.get('s1')?.externalOrigin).toBeUndefined();
      (b as unknown as { store: Store }).store.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spawn keeps a hand-off origin (claude.ai link) for the user, never for the brain', async () => {
    const { manager, sessions } = setup();
    const origin = { provider: 'claude-chat' as const, externalId: EXT, title: 'Conversa', url: `https://claude.ai/chat/${EXT}` };
    const u = await manager.spawn(spec(), { actor: 'user', externalOrigin: origin });
    expect(sessions.get(u.id)?.externalOrigin).toEqual(origin);
    const b = await manager.spawn(spec(), { actor: 'brain', externalOrigin: origin });
    expect(sessions.get(b.id)?.externalOrigin).toBeUndefined();
    const plain = await manager.spawn(spec(), { actor: 'user' });
    expect(sessions.get(plain.id)?.externalOrigin).toBeUndefined();
  });

  it('an adapter that reports its own state after resume overrides the persisted external id (as after a hook)', async () => {
    const { manager, sessions } = setup();
    await manager.import(spec(), EXT, { actor: 'user' });
    expect(sessions.getResumeState('s1')).toBe('fake-state-s1');
  });

  it('refuses before any row exists when the preset cannot resume (ImportRefusedError provider_unavailable)', async () => {
    const { manager, sessions, audit, factory } = setup({ resumable: false });
    const err = await manager.import(spec(), EXT, { actor: 'user' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImportRefusedError);
    expect((err as ImportRefusedError).code).toBe('provider_unavailable');
    expect(sessions.list()).toEqual([]);
    expect(audit.list().some((e) => e.action === 'spawn_session')).toBe(false);
    expect(factory.last().stoppedWith).toBe('not resumable');
  });

  it('refuses a missing or forbidden project root before any row exists; an id that looks like a flag too', async () => {
    const { manager, sessions, factory } = setup();
    await expect(manager.import(spec(path.join(PROJECT, 'nope')), EXT, { actor: 'user' })).rejects.toThrow('existing directory');
    await expect(manager.import(spec(path.parse(PROJECT).root), EXT, { actor: 'user' })).rejects.toThrow('filesystem root');
    await expect(manager.import(spec(), '--resume', { actor: 'user' })).rejects.toThrow('estado de retomada inválido');
    expect(sessions.list()).toEqual([]);
    expect(factory.created).toEqual([]);
  });

  it('refuses a project root inside or containing a protected path (the data dir)', async () => {
    const store = Store.open(':memory:');
    const sessions = new SessionRepo(store);
    const manager = new SessionManager({
      nodeId: 'local', sessions, events: new EventLog(store), audit: new AuditLog(store), rules: new RulesRepo(store),
      factories: { pty: new FakeAdapterFactory() }, protectedPaths: [path.join(PROJECT, 'data')],
    });
    await expect(manager.import(spec(), EXT, { actor: 'user' })).rejects.toThrow('Jarbas data directory');
    expect(sessions.list()).toEqual([]);
  });

  it('a failing resume contains the session (error) like a failing start', async () => {
    const { manager, factory } = setup();
    factory.nextOptions = { failResume: true };
    const info = await manager.import(spec(), EXT, { actor: 'user' });
    expect(info.status).toBe('error');
  });

  it('the imported session gets the autonomy level of its root like any spawn (absent lookup: perguntar → ask)', async () => {
    const { manager } = setup({ silentState: true });
    const info = await manager.import(spec(), EXT, { actor: 'user' });
    const r = await manager.hookPreToolUse(info.id, { hook_event_name: 'PreToolUse', session_id: EXT, tool_name: 'Bash', tool_input: { command: 'echo oi' }, tool_use_id: 'tu1' });
    expect(r.decision).toBe('ask');
  });

  it('rehydrate after a daemon restart resumes the imported session with the persisted state', async () => {
    const store = Store.open(':memory:');
    const first = setup({ silentState: true }, store);
    await first.manager.import(spec(), EXT, { actor: 'user' });
    await first.manager.shutdown();
    const second = setup({ silentState: true }, store);
    await second.manager.rehydrate();
    expect(second.factory.last().resumedWith).toBe(EXT);
    expect(second.manager.get('s1')?.status).toBe('running');
  });
});

describe('SessionManager.import by the brain (Item 0)', () => {
  it('delivers the request at launch (never typed), audited as via:launch, actor brain', async () => {
    const { manager, audit, factory } = setup({ silentState: true, deliversInitialPrompt: true });
    const info = await manager.import(spec(), EXT, { actor: 'brain', initialPrompt: 'troque o título da página' });
    expect(info.initialPrompt).toBe('troque o título da página');
    expect(factory.last().resumedWith).toBe(EXT);
    // the one-shot request travels with the resume itself, never typed afterwards
    expect(factory.last().resumedPrompt).toBe('troque o título da página');
    expect(factory.last().sent).toEqual([]);
    const spawn = audit.list().find((e) => e.action === 'spawn_session')!;
    expect(spawn.actor).toBe('brain');
    expect(JSON.parse(spawn.detail)).toMatchObject({ imported: true });
    const input = audit.list().find((e) => e.action === 'send_input')!;
    expect(JSON.parse(input.detail)).toMatchObject({ sessionId: 's1', via: 'launch' });
  });
  it('a user import still drops any initial prompt; a preset that does not take it as an argument refuses before any row', async () => {
    const a = setup({ silentState: true });
    expect((await a.manager.import({ ...spec(), initialPrompt: 'ignorado' }, EXT, { actor: 'user' })).initialPrompt).toBeUndefined();
    const b = setup({ silentState: true });
    const err = await b.manager.import(spec(), EXT, { actor: 'brain', initialPrompt: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImportRefusedError);
    expect(b.sessions.list()).toEqual([]);
  });
  it('the request is not replayed when the daemon restarts (rehydrate resumes without it)', async () => {
    const store = Store.open(':memory:');
    const first = setup({ silentState: true, deliversInitialPrompt: true }, store);
    await first.manager.import(spec(), EXT, { actor: 'brain', initialPrompt: 'troque o título' });
    await first.manager.shutdown();
    const second = setup({ silentState: true, deliversInitialPrompt: true }, store);
    await second.manager.rehydrate();
    expect(second.factory.last().resumedWith).toBe(EXT);
    expect(second.factory.last().resumedPrompt).toBeNull();
  });
});
