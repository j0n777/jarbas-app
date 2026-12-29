import os from 'node:os';
import path from 'node:path';
import { AuditLog, ConversationRepo, EventLog, MemoryRepo, ProjectsRepo, RulesRepo, SessionManager, SessionRepo, SoulRepo, Store } from '@jarbas/core';
import type { ServerMessage } from '@jarbas/protocol';
import { expect, it } from 'vitest';
import { HookRegistry } from '../src/hook-registry';
import { startServer } from '../src/server';
import { connect } from './helpers/client';

const TOKEN = 'a'.repeat(43);

it('expires an overdue memory proposal on a timer, pushing it without anything touching it', async () => {
  const store = Store.open(':memory:');
  let now = Date.now();
  const memories = new MemoryRepo(store, { now: () => now });
  const audit = new AuditLog(store);
  const events = new EventLog(store);
  const manager = new SessionManager({ nodeId: 'local', sessions: new SessionRepo(store), events, audit, rules: new RulesRepo(store), factories: {} });
  const server = await startServer({
    manager, events, controlToken: TOKEN, readToken: 'b'.repeat(43), hooks: new HookRegistry(), projects: new ProjectsRepo(store),
    rules: new RulesRepo(store), dataDir: path.join(os.tmpdir(), 'jarbas-sweep'), nodeId: 'local', startedAt: now, memorySweepMs: 20,
    memory: { conversations: new ConversationRepo(store), memories, soul: new SoulRepo(store), audit },
  });
  const c = await connect(server.port, TOKEN);
  try {
    await c.waitFor((m) => m.type === 'hello');
    const p = memories.propose({ operations: [{ tipo: 'adicionar', categoria: 'regra', texto: 'Regra do usuário.' }], reason: 'm', conversationId: null });
    now += 8 * 24 * 60 * 60 * 1000;
    const msg = (await c.waitFor((m) => m.type === 'memory_proposal_resolved', 3000)) as Extract<ServerMessage, { type: 'memory_proposal_resolved' }>;
    expect(msg).toMatchObject({ id: p.id });
  } finally {
    c.close();
    await server.close();
  }
});
