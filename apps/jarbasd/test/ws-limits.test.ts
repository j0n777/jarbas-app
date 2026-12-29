import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLog, EventLog, ProjectsRepo, RulesRepo, SessionManager, SessionRepo, Store } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { HookRegistry } from '../src/hook-registry';
import { type RunningServer, type ServerOptions, startServer, WS_CLOSE_RATE_LIMIT } from '../src/server';
import { connect, type TestClient } from './helpers/client';

const TOKEN = 'a'.repeat(43);
const READ_TOKEN = 'b'.repeat(43);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-wslim-data-'));
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const running: RunningServer[] = [];
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of running.splice(0)) await s.close();
});

async function start(overrides: Partial<ServerOptions> = {}) {
  const store = Store.open(':memory:');
  const audit = new AuditLog(store);
  const events = new EventLog(store);
  const manager = new SessionManager({
    nodeId: 'local', sessions: new SessionRepo(store), events, audit, rules: new RulesRepo(store),
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
  });
  const server = await startServer({
    manager, events, controlToken: TOKEN, readToken: READ_TOKEN, hooks: new HookRegistry(),
    projects: new ProjectsRepo(store), rules: new RulesRepo(store), dataDir, nodeId: 'local', startedAt: Date.now(),
    ...overrides,
  });
  running.push(server);
  return { server, audit };
}
const open = async (server: RunningServer, token = TOKEN) => {
  const c = await connect(server.port, token);
  clients.push(c);
  return c;
};
const closedWith = (c: TestClient) =>
  new Promise<{ code: number; reason: string }>((resolve) => c.raw.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));

describe('jarbasd websocket limits', () => {
  it('refuses connection N+1 of a credential kind (429) and audits code + count only; the other kind is unaffected', async () => {
    const { server, audit } = await start({ maxConnectionsPerKind: 3 });
    for (let i = 0; i < 3; i++) await open(server);
    await expect(open(server)).rejects.toThrow('HTTP 429');
    const row = audit.list().find((a) => a.action === 'ws_limit');
    expect(JSON.parse(row?.detail ?? 'null')).toEqual({ code: 'connections', count: 3 });
    // read connections have their own budget
    const reader = await open(server, READ_TOKEN);
    expect(await reader.waitFor((m) => m.type === 'hello')).toMatchObject({ capability: 'read' });
  });

  it('frees a slot when a connection closes', async () => {
    const { server } = await start({ maxConnectionsPerKind: 1 });
    const first = await open(server);
    await expect(open(server)).rejects.toThrow('HTTP 429');
    const closed = closedWith(first);
    first.close();
    await closed;
    // the server notices the close a moment after the client does
    await vi.waitFor(async () => void (await open(server)), { timeout: 3000, interval: 20 });
  });

  it('closes a connection that exceeds its message budget (1008) and audits the count only', async () => {
    const { server, audit } = await start({ messageRate: { burst: 5, perSecond: 1 } });
    const c = await open(server);
    const closed = closedWith(c);
    for (let i = 0; i < 20; i++) c.sendRaw(JSON.stringify({ type: 'health', reqId: `r${i}`, secret: 'do-not-log' }));
    expect(await closed).toEqual({ code: WS_CLOSE_RATE_LIMIT, reason: 'rate_limit' });
    const rows = audit.list().filter((a) => a.action === 'ws_limit');
    expect(rows).toHaveLength(1); // a flood is audited once
    expect(JSON.parse(rows[0]?.detail ?? 'null')).toMatchObject({ code: 'rate' });
    expect(JSON.stringify(rows[0])).not.toContain('do-not-log');
    // the limit is per connection: a new one works
    const again = await open(server);
    expect(await again.request({ type: 'health' })).toBeDefined();
  });

  it('normal UI traffic never trips the default budget (typing burst, paste pieces, steady key repeat)', async () => {
    const { server } = await start();
    const c = await open(server);
    for (let i = 0; i < 300; i++) c.sendRaw(JSON.stringify({ type: 'health', reqId: `b${i}` })); // a 300-message burst
    await c.waitFor((m) => (m.type === 'response' || m.type === 'error_response') && m.reqId === 'b299');
    expect(c.raw.readyState).toBe(c.raw.OPEN);
    for (let i = 0; i < 40; i++) {
      await c.request({ type: 'health' }); // sequential round trips, as in steady typing
    }
    expect(c.raw.readyState).toBe(c.raw.OPEN);
  });
});
