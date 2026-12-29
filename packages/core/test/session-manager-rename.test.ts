import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AuditLog, EventLog, RulesRepo, SessionManager, SessionRepo, Store } from '../src/index';
import { FakeAdapterFactory } from '../src/testing/index';

const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-rename-'));
afterAll(() => fs.rmSync(PROJECT, { recursive: true, force: true }));

function setup() {
  let n = 0;
  const store = Store.open(':memory:');
  const sessions = new SessionRepo(store);
  const audit = new AuditLog(store, () => 1000);
  const manager = new SessionManager({ nodeId: 'local', sessions, events: new EventLog(store, () => 1000), audit, rules: new RulesRepo(store), factories: { pty: new FakeAdapterFactory() }, now: () => 1000, newId: () => `s${++n}` });
  const updates: string[] = [];
  manager.onSessionUpdate((i) => updates.push(i.title));
  return { manager, sessions, audit, updates };
}

describe('SessionManager.rename', () => {
  it('renames, pushes the update and audits only the id and the length', async () => {
    const { manager, sessions, audit, updates } = setup();
    await manager.spawn({ kind: 'pty', preset: 'shell', projectRoot: PROJECT, title: 'velho' }, { actor: 'user' });
    const info = manager.rename('s1', '  E-book ‮ final  ', 'user');
    expect(info.title).toBe('E-book final');
    expect(sessions.get('s1')?.title).toBe('E-book final');
    expect(updates.at(-1)).toBe('E-book final');
    const row = audit.list().find((e) => e.action === 'rename_session')!;
    expect(JSON.parse(row.detail)).toEqual({ sessionId: 's1', chars: 12 });
    expect(row.detail).not.toContain('E-book');
  });
  it('refuses empty, overlong, unknown and brain sessions', async () => {
    const { manager } = setup();
    await manager.spawn({ kind: 'pty', preset: 'shell', projectRoot: PROJECT, title: 'a' }, { actor: 'user' });
    expect(() => manager.rename('s1', '   ', 'user')).toThrow('nome inválido');
    expect(() => manager.rename('s1', 'x'.repeat(61), 'user')).toThrow('nome inválido');
    expect(() => manager.rename('nope', 'ok', 'user')).toThrow('sessão não encontrada');
    await manager.spawn({ kind: 'pty', preset: 'shell', projectRoot: PROJECT, title: 'cérebro' }, { actor: 'user', role: 'brain' });
    expect(() => manager.rename('s2', 'ok', 'brain')).toThrow('própria sessão');
  });
});
