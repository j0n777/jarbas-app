import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { AuditLog, EventLog, ProjectsRepo, RulesRepo, SessionManager, SessionRepo, Store } from '@jarbas/core';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import type { SessionInfo, StoredEvent } from '@jarbas/protocol';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookRegistry } from '../src/hook-registry';
import { type RunningServer, type ServerOptions, startServer } from '../src/server';
import { connect, type TestClient } from './helpers/client';

const TOKEN = 'a'.repeat(43);
const READ_TOKEN = 'b'.repeat(43);
let server: RunningServer;
let manager: SessionManager;
let audit: AuditLog;
const clients: TestClient[] = [];
const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-srv-proj-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-srv-data-'));
afterAll(() => {
  fs.rmSync(projectRoot, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});
const spec = { kind: 'pty' as const, preset: 'shell', projectRoot, title: 'T' };

beforeEach(async () => {
  const store = Store.open(':memory:');
  const events = new EventLog(store);
  audit = new AuditLog(store);
  manager = new SessionManager({
    nodeId: 'local', sessions: new SessionRepo(store), events, audit, rules: new RulesRepo(store),
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
  });
  server = await startServer(serverOpts({ events }));
});

/** Options for a server over the current manager; each call gets fresh repos unless given. */
function serverOpts(overrides: Partial<ServerOptions> = {}): ServerOptions {
  const store = Store.open(':memory:');
  return {
    manager, events: new EventLog(store), controlToken: TOKEN, readToken: READ_TOKEN, hooks: new HookRegistry(),
    projects: new ProjectsRepo(store), rules: new RulesRepo(store), dataDir, nodeId: 'local', startedAt: Date.now(),
    ...overrides,
  };
}

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await server.close();
});

const open = async (opts?: { origin?: string; protocol?: string }, token = TOKEN) => {
  const c = await connect(server.port, token, opts);
  clients.push(c);
  return c;
};

describe('jarbasd server security', () => {
  it('rejects connections without the right token', async () => {
    await expect(open({}, 'wrong')).rejects.toThrow('HTTP 401');
    await expect(open({}, '')).rejects.toThrow('HTTP 401');
  });

  it('rejects browser-originated connections', async () => {
    await expect(open({ origin: 'https://evil.example' })).rejects.toThrow('HTTP 403');
  });

  it('rejects incompatible protocol versions', async () => {
    await expect(open({ protocol: '999' })).rejects.toThrow('HTTP 426');
  });

  it('accepts a v5 client (v9 is backward compatible) and greets it as v9; v4 is refused', async () => {
    await expect(open({ protocol: '4' })).rejects.toThrow('HTTP 426');
    const v5 = await open({ protocol: '5' });
    expect(await v5.waitFor((m) => m.type === 'hello')).toMatchObject({ protocolVersion: 9 });
    expect(await v5.request({ type: 'health' })).toMatchObject({ protocolVersion: 9 });
    for (const v of ['6', '7', '8', '9']) {
      const c = await open({ protocol: v });
      expect(await c.request({ type: 'health' })).toMatchObject({ protocolVersion: 9 });
    }
  });

  it('is not reachable on non-loopback interfaces', async () => {
    const external = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (!external) return;
    await expect(
      new Promise<void>((resolve, reject) => {
        const s = net.connect({ host: external.address, port: server.port }, () => { s.destroy(); resolve(); });
        s.once('error', reject);
        // Some networks silently drop the SYN; no answer within the timeout also means unreachable.
        s.setTimeout(3000, () => { s.destroy(); reject(new Error('timed out: unreachable')); });
      }),
    ).rejects.toThrow();
  });

  it('survives malformed input', async () => {
    const c = await open();
    c.sendRaw('{not json');
    c.sendRaw(JSON.stringify({ type: 'spawn_session', reqId: 'bad', spec: { kind: 'pty', preset: '../x' } }));
    await c.waitFor((m) => m.type === 'error_response' && m.reqId === 'bad');
    const health = (await c.request({ type: 'health' })) as { protocolVersion: number };
    expect(health.protocolVersion).toBe(9);
  });
});

describe('jarbasd server protocol', () => {
  it('greets with hello', async () => {
    const c = await open();
    const hello = await c.waitFor((m) => m.type === 'hello');
    expect(hello).toMatchObject({ nodeId: 'local', protocolVersion: 9, capability: 'control' });
  });

  it('spawns, streams events and replays them', async () => {
    const c = await open();
    const info = (await c.request({ type: 'spawn_session', spec })) as SessionInfo;
    expect(info.status).toBe('running');
    await c.request({ type: 'send_input', sessionId: info.id, text: 'oi' });
    await c.waitFor((m) => m.type === 'event' && m.stored.event.type === 'output' && m.stored.event.text === 'echo: oi');
    await c.waitFor((m) => m.type === 'session_update' && m.session.id === info.id);
    const { events: replay, hasMore } = (await c.request({ type: 'replay', sinceSeq: 0 })) as { events: StoredEvent[]; hasMore: boolean };
    expect(hasMore).toBe(false);
    expect(replay.some((e) => e.event.type === 'output' && e.event.text === 'echo: oi')).toBe(true);
    const list = (await c.request({ type: 'list_sessions' })) as SessionInfo[];
    expect(list.map((s) => s.id)).toContain(info.id);
  });

  it('returns errors for invalid operations', async () => {
    const c = await open();
    await expect(c.request({ type: 'send_input', sessionId: 'nope', text: 'x' })).rejects.toThrow(/not active/);
    await expect(
      c.request({ type: 'respond_permission', sessionId: 'nope', requestId: 'x', decision: { behavior: 'allow' } }),
    ).rejects.toThrow(/no pending/);
  });

  it('requires absolute paths for rules and project removal', async () => {
    const c = await open();
    for (const rel of ['proj', './proj', '../x']) {
      await expect(c.request({ type: 'get_rules', projectRoot: rel })).rejects.toThrow(/absolute/);
      await expect(c.request({ type: 'set_rules', projectRoot: rel, allowCommands: ['ls'] })).rejects.toThrow(/absolute/);
      await expect(c.request({ type: 'remove_project', root: rel })).rejects.toThrow(/absolute/);
    }
    await c.request({ type: 'register_project', root: projectRoot, name: 'P' });
    await c.request({ type: 'set_rules', projectRoot, allowCommands: ['ls'] });
    expect(await c.request({ type: 'get_rules', projectRoot })).toMatchObject({ allowCommands: ['ls'] });
    await c.request({ type: 'remove_project', root: projectRoot });
  });

  it('set_rules refuses an unregistered project with a fixed reason; get_rules still shows what a session there learned', async () => {
    const rules = new RulesRepo(Store.open(':memory:'));
    await server.close();
    server = await startServer(serverOpts({ rules }));
    const c = await open();
    expect(await c.request({ type: 'get_rules', projectRoot })).toEqual({ allowCommands: [], learned: [] });
    await expect(c.request({ type: 'set_rules', projectRoot, allowCommands: ['ls'] })).rejects.toThrow('projeto não registrado');
    expect(rules.get(projectRoot).allowCommands).toEqual([]);
    expect(audit.list().map((a) => a.action)).not.toContain('set_rules');
  });

  it('set_rules keeps the learned rules and audits a count, never the commands', async () => {
    const rules = new RulesRepo(Store.open(':memory:'));
    const learned = rules.addLearned(projectRoot, { kind: 'command_exact', value: 'pnpm test', origin: 'card' });
    await server.close();
    server = await startServer(serverOpts({ rules }));
    const c = await open();
    await c.request({ type: 'register_project', root: projectRoot, name: 'P' });
    await c.request({ type: 'set_rules', projectRoot, allowCommands: ['zzMARCADORzz --flag'] });
    expect(await c.request({ type: 'get_rules', projectRoot })).toEqual({ allowCommands: ['zzMARCADORzz --flag'], learned: [learned] });
    const entries = audit.list();
    const setRules = entries.filter((e) => e.action === 'set_rules');
    expect(setRules).toHaveLength(1);
    expect(JSON.parse(String(setRules[0]?.detail))).toEqual({ count: 1 });
    expect(JSON.stringify(entries)).not.toContain('zzMARCADORzz');
  });
});

describe('jarbasd server hardening', () => {
  it('refuses short tokens', async () => {
    await expect(startServer(serverOpts({ controlToken: 'short' }))).rejects.toThrow(/token too short/);
    await expect(startServer(serverOpts({ readToken: 'short' }))).rejects.toThrow(/token too short/);
  });

  it('refuses identical control and read tokens', async () => {
    await expect(startServer(serverOpts({ readToken: TOKEN }))).rejects.toThrow(/must differ/);
  });

  it('rejects the read token for any non-read message and accepts it for reads', async () => {
    const r = await open({}, READ_TOKEN);
    expect(await r.waitFor((m) => m.type === 'hello')).toMatchObject({ capability: 'read' });
    await expect(r.request({ type: 'spawn_session', spec })).rejects.toThrow('forbidden');
    await expect(r.request({ type: 'send_input', sessionId: 'x', text: 'y' })).rejects.toThrow('forbidden');
    expect(await r.request({ type: 'list_sessions' })).toEqual([]);
    expect(manager.list()).toEqual([]);
  });

  it('terminates slow clients on backpressure and keeps serving others', async () => {
    let slowTerminated = false;
    let terminated: () => void = () => {};
    const wasTerminated = new Promise<void>((resolve) => { terminated = resolve; });
    const small = await startServer({
      ...serverOpts(),
      // Threshold far above one message (20 KB), so only a client that stops reading can exceed it.
      maxBufferedBytes: 256 * 1024, log: (m) => { if (m === 'terminating slow client') { slowTerminated = true; terminated(); } },
    });
    const slow = await connect(small.port, TOKEN);
    const fast = await connect(small.port, TOKEN);
    let fastClosed = false;
    fast.raw.once('close', () => { fastClosed = true; });
    try {
      await slow.waitFor((m) => m.type === 'hello');
      const closed = new Promise<void>((resolve) => slow.raw.once('close', () => resolve()));
      (slow.raw as unknown as { _socket: { pause(): void } })._socket.pause();
      const info = (await fast.request({ type: 'spawn_session', spec })) as SessionInfo;
      const input = 'x'.repeat(20_000);
      // Each input is broadcast twice (user + echo); keep going until the paused client overflows.
      for (let i = 0; i < 2000 && !slowTerminated; i++) await fast.request({ type: 'send_input', sessionId: info.id, text: input });
      await wasTerminated;
      (slow.raw as unknown as { _socket: { resume(): void } })._socket.resume();
      await closed;
      const health = (await fast.request({ type: 'health' })) as { protocolVersion: number };
      expect(health.protocolVersion).toBe(9);
      expect(fastClosed).toBe(false);
      expect(fast.raw.readyState).toBe(fast.raw.OPEN);
    } finally {
      fast.close();
      slow.close();
      await small.close();
    }
  }, 30_000);

  it('terminates clients that stop answering heartbeats', async () => {
    let terminated: () => void = () => {};
    const wasTerminated = new Promise<void>((resolve) => { terminated = resolve; });
    const hb = await startServer({
      ...serverOpts(),
      heartbeatMs: 50, log: (m) => { if (m === 'terminating unresponsive client') terminated(); },
    });
    const c = await connect(hb.port, TOKEN);
    try {
      await c.waitFor((m) => m.type === 'hello');
      const closed = new Promise<void>((resolve) => c.raw.once('close', () => resolve()));
      // A paused socket never reads the ping, so it never sends a pong.
      (c.raw as unknown as { _socket: { pause(): void } })._socket.pause();
      await wasTerminated;
      (c.raw as unknown as { _socket: { resume(): void } })._socket.resume();
      await closed;
    } finally {
      c.close();
      await hb.close();
    }
  }, 10_000);

  it('does not subscribe to the manager when listen fails', async () => {
    const counts = () => {
      const m = manager as unknown as { eventListeners: Set<unknown>; updateListeners: Set<unknown> };
      return [m.eventListeners.size, m.updateListeners.size];
    };
    const before = counts();
    const spy = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server) {
      process.nextTick(() => this.emit('error', new Error('listen failed (simulated)')));
      return this;
    });
    try {
      await expect(
        startServer(serverOpts()),
      ).rejects.toThrow(/listen failed/);
    } finally {
      spy.mockRestore();
    }
    expect(counts()).toEqual(before);
  });
});

describe('jarbasd server shutdown', () => {
  it('close() does not wait for an in-flight hook body', async () => {
    const hooks = new HookRegistry();
    hooks.issue('sess-1');
    const s = await startServer(serverOpts({ hooks }));
    const sock = net.connect({ host: '127.0.0.1', port: s.port });
    await new Promise<void>((resolve) => sock.once('connect', () => resolve()));
    sock.on('error', () => {});
    sock.write(
      [
        'POST /v1/hooks/stop HTTP/1.1',
        `Host: 127.0.0.1:${s.port}`,
        'Content-Type: application/json',
        'Content-Length: 1000',
        'x-jarbas-session: sess-1',
        `x-jarbas-nonce: ${'0'.repeat(32)}`,
        `x-jarbas-auth: ${'0'.repeat(64)}`,
        '',
        '{"partial":',
      ].join('\r\n'),
    );
    await new Promise((r) => setTimeout(r, 100)); // the route is now waiting for the rest of the body
    const t0 = Date.now();
    await s.close();
    expect(Date.now() - t0).toBeLessThan(2000); // the body timeout is 10 s
    sock.destroy();
  }, 15_000);
});

describe('jarbasd server reopen_session', () => {
  it('reopens a lost isolated session in its own worktree (checked by the daemon), answers only the id and where it opened; a read client is refused', async () => {
    const store = Store.open(':memory:');
    const events = new EventLog(store);
    const wtPath = path.join(dataDir, 'worktrees', 'p-abc123', 'reopen01');
    fs.mkdirSync(wtPath, { recursive: true });
    const build = (resumable: boolean) =>
      new SessionManager({
        nodeId: 'local', sessions: new SessionRepo(store), events, audit: new AuditLog(store), rules: new RulesRepo(store),
        factories: { pty: new FakeAdapterFactory({ echo: true, resumable }) }, protectedPaths: [dataDir],
        worktrees: { create: async () => ({ path: wtPath, branch: 'jarbas/t-reopen01' }), remove: async () => undefined, verify: async () => 'ok' },
      });
    const first = build(false);
    const lost = await first.spawn({ ...spec, isolate: true, initialPrompt: 'segredo do prompt' }, { actor: 'user' });
    await first.shutdown();
    const m = build(false);
    await m.rehydrate();
    expect(m.lostOnRestart(lost.id)).toBe(true);
    const srv = await startServer(serverOpts({ manager: m, events }));
    const c = await connect(srv.port, TOKEN);
    const r = await connect(srv.port, READ_TOKEN);
    try {
      await expect(r.request({ type: 'reopen_session', sessionId: lost.id })).rejects.toThrow('forbidden');
      const res = (await c.request({ type: 'reopen_session', sessionId: lost.id })) as Record<string, unknown>;
      expect(Object.keys(res).sort()).toEqual(['id', 'worktree']);
      expect(res.worktree).toBe('reused');
      expect(m.get(res.id as string)?.worktree).toEqual({ path: wtPath, branch: 'jarbas/t-reopen01' });
      expect(JSON.stringify(res)).not.toContain('segredo');
      await expect(c.request({ type: 'reopen_session', sessionId: lost.id })).rejects.toThrow(/não precisa ser reaberta/);
    } finally {
      c.close();
      r.close();
      await srv.close();
    }
  });
});

describe('jarbasd server remove_worktree', () => {
  it('answers with the session id only (never the initial prompt or the rest of the session)', async () => {
    const store = Store.open(':memory:');
    const events = new EventLog(store);
    const wtPath = path.join(dataDir, 'worktrees', 'p-abc123', 'abcd1234');
    fs.mkdirSync(wtPath, { recursive: true });
    const m = new SessionManager({
      nodeId: 'local', sessions: new SessionRepo(store), events, audit: new AuditLog(store), rules: new RulesRepo(store),
      factories: { pty: new FakeAdapterFactory({ echo: true }) },
      worktrees: { create: async () => ({ path: wtPath, branch: 'jarbas/t-abcd1234' }), remove: async () => undefined },
    });
    const srv = await startServer(serverOpts({ manager: m, events }));
    const c = await connect(srv.port, TOKEN);
    try {
      const info = (await c.request({ type: 'spawn_session', spec: { ...spec, isolate: true, initialPrompt: 'segredo do prompt' } })) as SessionInfo;
      expect(info.worktree).toBeDefined();
      await c.request({ type: 'stop_session', sessionId: info.id });
      const res = (await c.request({ type: 'remove_worktree', sessionId: info.id })) as Record<string, unknown>;
      expect(res).toEqual({ id: info.id });
      expect(JSON.stringify(res)).not.toContain('segredo');
    } finally {
      c.close();
      await srv.close();
    }
  });
});
