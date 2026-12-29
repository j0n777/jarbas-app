import type { SessionInfo } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES, EventLog, RulesRepo, SessionRepo, Store } from '../src/index';
import { normalizeRoot } from '../src/store/rules-repo';

const info = (id: string): SessionInfo => ({
  id, nodeId: 'local', kind: 'pty', preset: 'shell', projectRoot: '/proj', title: 'T',
  role: 'worker', status: 'starting', createdAt: 1, updatedAt: 1,
});

describe('EventLog', () => {
  it('assigns monotonic seq and replays since a seq', () => {
    const store = Store.open(':memory:');
    new SessionRepo(store).insert(info('s1'));
    const log = new EventLog(store, () => 7);
    const a = log.append('s1', { type: 'output', stream: 'stdout', text: 'a' });
    const b = log.append('s1', { type: 'status', status: 'running' });
    expect(b.seq).toBeGreaterThan(a.seq);
    expect(a.ts).toBe(7);
    expect(log.since(a.seq).map((e) => e.event.type)).toEqual(['status']);
    expect(log.since(0, 1)).toHaveLength(1);
    expect(log.lastSeq()).toBe(b.seq);
  });

  it('returns the last N events of a session in ascending order', () => {
    const store = Store.open(':memory:');
    new SessionRepo(store).insert(info('s1'));
    const log = new EventLog(store);
    for (let i = 0; i < 5; i++) log.append('s1', { type: 'output', stream: 'stdout', text: String(i) });
    const last = log.forSession('s1', 2).map((e) => (e.event.type === 'output' ? e.event.text : ''));
    expect(last).toEqual(['3', '4']);
  });

  it('lastTs is the time of the newest event of that session, undefined without events', () => {
    const store = Store.open(':memory:');
    const repo = new SessionRepo(store);
    repo.insert(info('s1'));
    repo.insert(info('s2'));
    let t = 10;
    const log = new EventLog(store, () => t);
    expect(log.lastTs('s1')).toBeUndefined();
    log.append('s1', { type: 'output', stream: 'stdout', text: 'a' });
    t = 50;
    log.append('s1', { type: 'output', stream: 'stdout', text: 'b' });
    t = 99;
    log.append('s2', { type: 'output', stream: 'stdout', text: 'c' });
    expect(log.lastTs('s1')).toBe(50);
    expect(log.lastTs('s2')).toBe(99);
  });

  it('reports lastSeq 0 when empty', () => {
    expect(new EventLog(Store.open(':memory:')).lastSeq()).toBe(0);
  });
});

describe('SessionRepo', () => {
  it('round-trips sessions and updates status', () => {
    const repo = new SessionRepo(Store.open(':memory:'));
    repo.insert({ ...info('s1'), initialPrompt: 'hello' });
    expect(repo.get('s1')?.initialPrompt).toBe('hello');
    const updated = repo.updateStatus('s1', 'running', 99);
    expect(updated.status).toBe('running');
    expect(updated.updatedAt).toBe(99);
    expect(repo.list()).toHaveLength(1);
    expect(repo.get('nope')).toBeUndefined();
  });

  it('stores resume state', () => {
    const repo = new SessionRepo(Store.open(':memory:'));
    repo.insert(info('s1'));
    expect(repo.getResumeState('s1')).toBeNull();
    repo.setResumeState('s1', 'abc');
    expect(repo.getResumeState('s1')).toBe('abc');
  });
});

describe('RulesRepo', () => {
  it('returns defaults and persists rules per project', () => {
    const rules = new RulesRepo(Store.open(':memory:'));
    expect(rules.get('/proj')).toEqual({ allowCommands: [], learned: [] });
    rules.set('/proj', { allowCommands: ['pnpm test'], learned: [] });
    expect(rules.get('/proj')).toEqual({ allowCommands: ['pnpm test'], learned: [] });
    expect(rules.get('/other')).toEqual({ allowCommands: [], learned: [] });
  });

  it('reads a row saved before learned rules existed as having none', () => {
    const store = Store.open(':memory:');
    store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(`rules:${normalizeRoot('/proj')}`, '{"allowCommands":["pnpm test"]}');
    expect(new RulesRepo(store).get('/proj')).toEqual({ allowCommands: ['pnpm test'], learned: [] });
  });

  it('addLearned/removeLearned round-trip, dedupe by kind and value, and cap at 200', () => {
    const rules = new RulesRepo(Store.open(':memory:'));
    const a = rules.addLearned('/proj', { kind: 'command_exact', value: 'pnpm test', origin: 'card' });
    expect(a.id).toMatch(/^[0-9a-f]{16}$/);
    expect(typeof a.createdAt).toBe('number');
    expect(rules.get('/proj').learned).toEqual([a]);
    expect(rules.addLearned('/proj', { kind: 'command_exact', value: 'pnpm test', origin: 'suggestion' })).toEqual(a);
    expect(rules.get('/proj').learned).toHaveLength(1);
    // the same text as another kind is another rule
    rules.addLearned('/proj', { kind: 'command_prefix', value: 'pnpm test', origin: 'card' });
    for (let i = 0; i < 198; i++) rules.addLearned('/proj', { kind: 'command_exact', value: `pnpm run s${i}`, origin: 'card' });
    expect(rules.get('/proj').learned).toHaveLength(200);
    expect(() => rules.addLearned('/proj', { kind: 'command_exact', value: 'one more', origin: 'card' })).toThrow();
    expect(rules.get('/proj').learned).toHaveLength(200);
    expect(rules.removeLearned('/proj', a.id)).toEqual(a);
    expect(rules.removeLearned('/proj', a.id)).toBeUndefined();
    expect(rules.get('/proj').learned).toHaveLength(199);
    expect(rules.get('/other').learned).toEqual([]);
  });

  it('set keeps what it is given and DEFAULT_RULES is never mutated by callers', () => {
    const rules = new RulesRepo(Store.open(':memory:'));
    rules.get('/proj').learned.push({ id: '0'.repeat(16), kind: 'command_exact', value: 'x', createdAt: 1, origin: 'card' });
    rules.get('/proj').allowCommands.push('y');
    expect(rules.get('/proj')).toEqual({ allowCommands: [], learned: [] });
    expect(DEFAULT_RULES).toEqual({ allowCommands: [], learned: [] });
  });

  it('stored rules that are not valid are treated as no rules (never a crash) and reported by code only', () => {
    const store = Store.open(':memory:');
    const heard: string[] = [];
    const rules = new RulesRepo(store, (code) => heard.push(code));
    const put = (value: string) =>
      store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(`rules:${normalizeRoot('/proj')}`, value);
    for (const bad of ['not json{', 'null', '[]', '{}', '{"allowCommands":"pnpm test"}', '{"allowCommands":[1]}', '{"allowCommands":[""]}', `{"allowCommands":[${'"a",'.repeat(101)}"a"]}`]) {
      put(bad);
      expect(rules.get('/proj')).toEqual({ allowCommands: [], learned: [] });
    }
    expect(heard).toEqual(Array(8).fill('rules_invalid'));
    // a valid value still round-trips, and a repo without a listener does not crash either
    put('{"allowCommands":["pnpm test"],"extra":1}');
    expect(rules.get('/proj')).toEqual({ allowCommands: ['pnpm test'], learned: [] });
    put('oops');
    expect(new RulesRepo(store).get('/proj')).toEqual({ allowCommands: [], learned: [] });
    // a throwing listener never breaks the gate's read
    expect(new RulesRepo(store, () => { throw new Error('x'); }).get('/proj')).toEqual({ allowCommands: [], learned: [] });
  });
});

describe('EventLog bounded replay', () => {
  it('stops at the byte budget but always returns at least one event', () => {
    const store = Store.open(':memory:');
    new SessionRepo(store).insert(info('s1'));
    const log = new EventLog(store);
    for (let i = 0; i < 10; i++) log.append('s1', { type: 'output', stream: 'stdout', text: 'x'.repeat(1000) });
    const page = log.sinceBounded(0, 1000, 3500);
    expect(page.events.length).toBe(3);
    expect(page.hasMore).toBe(true);
    const tiny = log.sinceBounded(0, 1000, 10);
    expect(tiny.events.length).toBe(1);
    const all = log.sinceBounded(0, 1000, 10_000_000);
    expect(all.events.length).toBe(10);
    expect(all.hasMore).toBe(false);
  });

  it('measures the byte budget in UTF-8 bytes, not UTF-16 units', () => {
    const store = Store.open(':memory:');
    new SessionRepo(store).insert(info('s1'));
    const log = new EventLog(store);
    for (let i = 0; i < 5; i++) log.append('s1', { type: 'output', stream: 'stdout', text: '€'.repeat(1000) });
    // each payload is ~1050 UTF-16 units but ~3050 bytes
    expect(log.sinceBounded(0, 1000, 7000).events.length).toBe(2);
  });

  it('finds unresolved permission requests', () => {
    const store = Store.open(':memory:');
    new SessionRepo(store).insert(info('s1'));
    const log = new EventLog(store);
    const req = (id: string) => ({ type: 'permission_request' as const, request: { id, tool: 'Bash', input: {}, summary: '' } });
    log.append('s1', req('a'));
    log.append('s1', req('b'));
    log.append('s1', { type: 'permission_resolved', requestId: 'a', decision: { behavior: 'allow' }, decidedBy: 'user' });
    expect(log.unresolvedPermissionRequests('s1').map((r) => r.id)).toEqual(['b']);
  });
});
