import type { AddressInfo } from 'node:net';
import type { ServerMessage } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';
import { JarbasClient } from '../src/client';

const ev = (seq: number) => ({ seq, sessionId: 's1', ts: 1, event: { type: 'output' as const, stream: 'stdout' as const, text: `e${seq}` } });
const push = (seq: number) => ({ type: 'event' as const, stored: ev(seq) });

interface Fake {
  port: number;
  wss: WebSocketServer;
  events: ReturnType<typeof ev>[];
  headers: Array<Record<string, string | string[] | undefined>>;
  sockets: Set<WebSocket>;
  /** Request types received, in order. */
  received: string[];
  replayPageSize: number;
  /** If set, requests of this type are never answered. */
  silent?: string;
  /** Misbehaving replay answers. */
  replayMode?: 'invalid' | 'noprogress';
  connTimes: number[];
  /** If set, replay answers are withheld until released. */
  holdReplay?: boolean;
  held: Array<() => void>;
  dropAll(): void;
  stop(): Promise<void>;
}

async function fake(port = 0): Promise<Fake> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port });
  await new Promise((r) => wss.once('listening', r));
  const f: Fake = {
    port: (wss.address() as AddressInfo).port,
    wss,
    events: [],
    headers: [],
    sockets: new Set(),
    received: [],
    connTimes: [],
    replayPageSize: 2,
    held: [],
    dropAll() {
      for (const s of f.sockets) s.terminate();
    },
    stop: () =>
      new Promise((r) => {
        f.dropAll();
        wss.close(() => r());
      }),
  };
  wss.on('connection', (ws, req) => {
    f.sockets.add(ws);
    f.headers.push(req.headers);
    f.connTimes.push(Date.now());
    ws.on('close', () => f.sockets.delete(ws));
    ws.send(JSON.stringify({ type: 'hello', nodeId: 'n', protocolVersion: 4, capability: 'control' }));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      f.received.push(m.type);
      const answer = (result: unknown) => ws.send(JSON.stringify({ type: 'response', reqId: m.reqId, result }));
      if (f.silent === m.type) return;
      if (m.type === 'health') return answer({ uptimeMs: 1, activeSessions: 0, lastSeq: f.events.at(-1)?.seq ?? 0, protocolVersion: 4 });
      if (m.type === 'replay') {
        const go = () => {
          if (f.replayMode === 'invalid') return answer({ events: 'x' });
          if (f.replayMode === 'noprogress') return answer({ events: [], hasMore: true });
          const rest = f.events.filter((e) => e.seq > m.sinceSeq);
          const page = rest.slice(0, f.replayPageSize);
          if (ws.readyState === ws.OPEN) answer({ events: page, hasMore: rest.length > page.length });
        };
        if (f.holdReplay) f.held.push(go);
        else go();
        return;
      }
      answer({ echo: m.type });
    });
  });
  return f;
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Captured before any test fakes timers: polls on the real clock. */
const realSetTimeout = globalThis.setTimeout;
async function realUntil(cond: () => boolean, ms = 5000) {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > ms) throw new Error('realUntil timed out');
    await new Promise((r) => realSetTimeout(r, 2));
  }
}
async function until(cond: () => boolean, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('until timed out');
    await tick(10);
  }
}

const servers: Fake[] = [];
const clients: JarbasClient[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
});

async function setup(
  opts: { reconnect?: boolean; requestTimeoutMs?: number; replayLimits?: { bufferEvents?: number; pages?: number }; sinceSeq?: number } = {},
) {
  const server = await fake();
  servers.push(server);
  const pushes: ServerMessage[] = [];
  const states: string[] = [];
  let reconnected = 0;
  let seqResets = 0;
  const client = new JarbasClient({
    port: server.port,
    token: 'sekrit-token',
    onPush: (m) => pushes.push(m),
    onState: (s) => states.push(s),
    requestTimeoutMs: opts.requestTimeoutMs,
    reconnect: opts.reconnect,
    replayLimits: opts.replayLimits,
    onReconnected: () => reconnected++,
    reconnectDelayMs: { initial: 20, max: 80 },
    ...(opts.sinceSeq !== undefined ? { sinceSeq: opts.sinceSeq, onSeqReset: () => seqResets++ } : {}),
  });
  clients.push(client);
  const seqs = () => pushes.filter((p) => p.type === 'event').map((p) => (p as { stored: { seq: number } }).stored.seq);
  const opens = () => states.filter((s) => s === 'open').length;
  return { server, client, pushes, states, seqs, opens, reconnected: () => reconnected, seqResets: () => seqResets };
}

describe('JarbasClient', () => {
  it('connects with the bearer header, delivers pushes and answers requests', async () => {
    const { server, client, pushes, states } = await setup();
    await client.connect();
    expect(states).toEqual(['connecting', 'open']);
    expect(server.headers[0]?.authorization).toBe('Bearer sekrit-token');
    expect(server.headers[0]?.['x-jarbas-protocol']).toBe('9');
    expect(await client.request({ type: 'list_sessions' })).toEqual({ echo: 'list_sessions' });
    await until(() => pushes.some((p) => p.type === 'hello'));
  });

  it('never exposes the token', async () => {
    const { client } = await setup();
    await client.connect();
    expect(JSON.stringify(client)).not.toContain('sekrit-token');
    expect(Object.values(client).some((v) => v === 'sekrit-token')).toBe(false);
    expect(String(client)).not.toContain('sekrit-token');
  });

  it('rejects connect with a clear error when the server is down', async () => {
    const server = await fake();
    const port = server.port;
    await server.stop();
    const client = new JarbasClient({ port, token: 't', onPush() {}, onState() {} });
    clients.push(client);
    await expect(client.connect()).rejects.toThrow(/connect failed/);
  });

  it('times out a request and stays usable', async () => {
    const { server, client } = await setup({ requestTimeoutMs: 100 });
    server.silent = 'health';
    await client.connect();
    await expect(client.request({ type: 'health' })).rejects.toThrow(/timed out/);
    expect(await client.request({ type: 'list_sessions' })).toEqual({ echo: 'list_sessions' });
  });

  it('a per-call timeout overrides the default', async () => {
    const { server, client } = await setup({ requestTimeoutMs: 60_000 });
    server.silent = 'health';
    await client.connect();
    await expect(client.request({ type: 'health' }, 80)).rejects.toThrow(/timed out/);
  });

  it('rejects an error_response with its message', async () => {
    const { server, client } = await setup();
    await client.connect();
    server.silent = 'list_sessions';
    const p = client.request({ type: 'list_sessions' });
    await until(() => server.received.includes('list_sessions'));
    for (const s of server.sockets) s.send(JSON.stringify({ type: 'error_response', reqId: 'c1', error: 'nope' }));
    await expect(p).rejects.toThrow('nope');
  });

  it('drops invalid messages and counts them', async () => {
    const { server, client, pushes } = await setup();
    await client.connect();
    await until(() => pushes.length === 1); // hello
    for (const s of server.sockets) {
      s.send('not json');
      s.send(JSON.stringify({ type: 'event', stored: { seq: 'x' } }));
      s.send(JSON.stringify({ type: 'wat' }));
      s.send(JSON.stringify(push(1)));
    }
    await until(() => pushes.length === 2);
    expect(client.invalidCount()).toBe(3);
    expect(client.lastSeq()).toBe(1);
  });

  it('tracks lastSeq and drops duplicate live pushes', async () => {
    const { server, client, seqs } = await setup();
    await client.connect();
    for (const s of server.sockets) for (const n of [1, 2, 2, 3, 1]) s.send(JSON.stringify(push(n)));
    await until(() => client.lastSeq() === 3);
    await tick(30);
    expect(seqs()).toEqual([1, 2, 3]);
  });

  it('without reconnect, a drop closes, rejects pending and does not reconnect', async () => {
    const { server, client, states } = await setup();
    await client.connect();
    server.silent = 'health';
    const rejected = expect(client.request({ type: 'health' })).rejects.toThrow(/conexão perdida/);
    await until(() => server.received.includes('health'));
    server.dropAll();
    await rejected;
    await until(() => states.at(-1) === 'closed');
    await tick(150);
    expect(server.headers.length).toBe(1);
    await expect(client.request({ type: 'health' })).rejects.toThrow(/conexão perdida/);
  });

  it('reconnects, replays from the last seq in pages, in order and without duplicates', async () => {
    const { server, client, seqs, states, opens } = await setup({ reconnect: true });
    await client.connect();
    server.events.push(ev(1), ev(2));
    for (const s of server.sockets) {
      s.send(JSON.stringify(push(1)));
      s.send(JSON.stringify(push(2)));
    }
    await until(() => client.lastSeq() === 2);
    server.dropAll();
    await until(() => states.at(-1) !== 'open');
    // missed while disconnected: 3..7 (5 events, page size 2 -> 3 pages)
    for (let i = 3; i <= 7; i++) server.events.push(ev(i));
    await until(() => opens() === 2);
    expect(seqs()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(client.lastSeq()).toBe(7);
    expect(states).toContain('closed');
    expect(server.received.filter((t) => t === 'replay').length).toBe(3);
  });

  it('merges live pushes that arrive during replay without duplicates or disorder', async () => {
    const { server, client, seqs, opens } = await setup({ reconnect: true });
    await client.connect();
    server.events.push(ev(1), ev(2));
    for (const s of server.sockets) for (const n of [1, 2]) s.send(JSON.stringify(push(n)));
    await until(() => client.lastSeq() === 2);
    server.holdReplay = true;
    server.dropAll();
    for (let i = 3; i <= 6; i++) server.events.push(ev(i));
    await until(() => server.held.length === 1); // first replay page requested on the new socket
    // live pushes during replay: 6 before 5, 5 also comes in the replay, 7 is new
    server.events.push(ev(7));
    for (const s of server.sockets) for (const n of [6, 5, 7]) s.send(JSON.stringify(push(n)));
    await tick(50);
    expect(seqs()).toEqual([1, 2]); // live events are buffered while replaying
    while (opens() < 2) {
      server.held.shift()?.();
      await tick(20);
    }
    expect(seqs()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('does not resend in-flight requests after a reconnect', async () => {
    const { server, client, opens } = await setup({ reconnect: true });
    await client.connect();
    server.silent = 'list_sessions';
    const rejected = expect(client.request({ type: 'list_sessions' })).rejects.toThrow(/conexão perdida/);
    await until(() => server.received.includes('list_sessions'));
    server.dropAll();
    await rejected;
    server.silent = undefined;
    await until(() => opens() === 2);
    await tick(50);
    expect(server.received.filter((t) => t === 'list_sessions').length).toBe(1);
  });

  it('keeps retrying with backoff while the server is down and stops after close()', async () => {
    const { server, client, states } = await setup({ reconnect: true });
    await client.connect();
    const port = server.port;
    await server.stop();
    servers.length = 0;
    await until(() => states.filter((s) => s === 'connecting').length >= 4);
    client.close();
    const n = states.length;
    await tick(200);
    expect(states.length).toBe(n);
    const back = await fake(port);
    servers.push(back);
    await tick(150);
    expect(back.headers.length).toBe(0);
  });

  async function seeded(opts: Parameters<typeof setup>[0]) {
    const r = await setup(opts);
    await r.client.connect();
    r.server.events.push(ev(1));
    for (const s of r.server.sockets) s.send(JSON.stringify(push(1)));
    await until(() => r.client.lastSeq() === 1);
    return r;
  }
  /**
   * Drives the reconnect loop on a fake clock (setTimeout/clearTimeout/Date) while socket I/O stays real, and returns the
   * fake-time gaps between consecutive reconnects. Time is advanced only once the client is idle on exactly one timer (the
   * reconnect backoff, or with `replayTimesOut` the held replay's request timeout), so each gap is exactly the scheduled
   * delay — independent of how loaded the machine is.
   */
  async function reconnectGaps(r: Awaited<ReturnType<typeof seeded>>, replayTimesOut = false): Promise<number[]> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const closes = () => r.states.filter((s) => s === 'closed').length;
    r.server.dropAll();
    for (let n = 1; r.server.connTimes.length < 6; n++) {
      await realUntil(() => closes() >= n); // dropped: only the backoff timer is pending
      expect(vi.getTimerCount()).toBe(1);
      const conns = r.server.connTimes.length;
      vi.advanceTimersToNextTimer();
      await realUntil(() => r.server.connTimes.length > conns);
      if (replayTimesOut) {
        await realUntil(() => r.server.held.length >= n); // replay sent and withheld: only its request timer is pending
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersToNextTimer();
      }
    }
    const times = r.server.connTimes.slice(1);
    return times.slice(1).map((t, i) => t - (times[i] as number));
  }

  // reconnectDelayMs { initial: 20, max: 80 }: waits 20, 40, 80, 80, 80 -> gaps between reconnects 40, 80, 80, 80.
  it('keeps growing the backoff when replay returns an invalid page', async () => {
    const r = await seeded({ reconnect: true });
    r.server.replayMode = 'invalid';
    expect(await reconnectGaps(r)).toEqual([40, 80, 80, 80]);
    expect(r.client.invalidCount()).toBeGreaterThan(0);
  });

  it('keeps growing the backoff when replay makes no progress', async () => {
    const r = await seeded({ reconnect: true });
    r.server.replayMode = 'noprogress';
    expect(await reconnectGaps(r)).toEqual([40, 80, 80, 80]);
  });

  it('keeps growing the backoff when replay times out', async () => {
    const r = await seeded({ reconnect: true, requestTimeoutMs: 40 });
    r.server.holdReplay = true;
    // each gap = the 40 ms replay timeout + the backoff wait
    expect(await reconnectGaps(r, true)).toEqual([80, 120, 120, 120]);
  });

  it('caps replay pages on a reconnect too: the rest is skipped, without another reconnect', async () => {
    const { server, client, seqs, opens } = await seeded({ reconnect: true, replayLimits: { pages: 2 } });
    for (let i = 2; i <= 9; i++) server.events.push(ev(i)); // 8 events, 2 per page: 4 pages needed, 2 allowed
    server.dropAll();
    await until(() => opens() === 2);
    expect(seqs()).toEqual([1, 2, 3, 4, 5]);
    expect(client.lastSeq()).toBe(9);
    expect(server.connTimes.length).toBe(2);
  });

  it('accepts the gap when a catch-up hits the page cap: skips to the daemon\'s seq, reports it and stays connected', async () => {
    const server = await fake();
    servers.push(server);
    for (let i = 1; i <= 20; i++) server.events.push(ev(i)); // 10 pages of 2
    const pushes: number[] = [];
    const gaps: Array<{ afterSeq: number; untilSeq: number }> = [];
    const states: string[] = [];
    const client = new JarbasClient({
      port: server.port,
      token: 't',
      sinceSeq: 1,
      replayLimits: { pages: 2 },
      onPush: (m) => m.type === 'event' && pushes.push(m.stored.seq),
      onState: (s) => states.push(s),
      onReplayGap: (g) => gaps.push(g),
    });
    clients.push(client);
    await client.connect();
    expect(pushes).toEqual([2, 3, 4, 5]);
    expect(gaps).toEqual([{ afterSeq: 5, untilSeq: 20 }]);
    expect(client.lastSeq()).toBe(20);
    for (const s of server.sockets) s.send(JSON.stringify(push(21)));
    await until(() => pushes.includes(21));
    expect(states).toEqual(['connecting', 'open']);
    expect(server.connTimes.length).toBe(1);
  });

  it('abandons replay when live buffer overflows, then recovers without duplicates', async () => {
    const { server, client, seqs, opens, reconnected } = await seeded({ reconnect: true, replayLimits: { bufferEvents: 3 } });
    server.holdReplay = true;
    server.dropAll();
    for (let i = 2; i <= 4; i++) server.events.push(ev(i));
    await until(() => server.held.length === 1);
    for (const s of server.sockets) for (const n of [5, 6, 7, 8]) s.send(JSON.stringify(push(n)));
    for (let i = 5; i <= 8; i++) server.events.push(ev(i));
    server.holdReplay = false;
    server.held.length = 0;
    await until(() => opens() === 2);
    expect(seqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(client.lastSeq()).toBe(8);
    expect(reconnected()).toBe(1);
  });

  it('counts stale events', async () => {
    const { server, client } = await setup();
    await client.connect();
    for (const s of server.sockets) for (const n of [2, 1, 2]) s.send(JSON.stringify(push(n)));
    await until(() => client.staleCount() === 2);
  });

  it('rejects a second connect() while a socket exists', async () => {
    const { client } = await setup();
    await client.connect();
    await expect(client.connect()).rejects.toThrow(/já conectado/);
  });

  it('close() during connect rejects connect(); double close() is harmless', async () => {
    const { client, states } = await setup();
    const p = client.connect();
    const rejected = expect(p).rejects.toThrow(/connect failed/);
    client.close();
    await rejected;
    client.close();
    expect(states.filter((s) => s === 'closed').length).toBe(1);
  });

  describe('sinceSeq (a new client continuing where a previous one stopped)', () => {
    it('replays everything after sinceSeq before connect() resolves, without the health baseline skipping it', async () => {
      const server = await fake();
      servers.push(server);
      for (let i = 1; i <= 7; i++) server.events.push(ev(i));
      const { client, seqs, states, seqResets } = await setupOn(server, { sinceSeq: 3 });
      await client.connect();
      expect(seqs()).toEqual([4, 5, 6, 7]);
      expect(client.lastSeq()).toBe(7);
      expect(states.at(-1)).toBe('open');
      expect(seqResets()).toBe(0);
      // later live pushes: deduplicated as usual
      for (const s of server.sockets) for (const n of [7, 8]) s.send(JSON.stringify(push(n)));
      await until(() => client.lastSeq() === 8);
      expect(seqs()).toEqual([4, 5, 6, 7, 8]);
    });

    it('merges live pushes that arrive while catching up (no gap, no duplicate)', async () => {
      const server = await fake();
      servers.push(server);
      for (let i = 1; i <= 4; i++) server.events.push(ev(i));
      server.holdReplay = true;
      const { client, seqs } = await setupOn(server, { sinceSeq: 2 });
      const connected = client.connect();
      await until(() => server.held.length === 1);
      server.events.push(ev(5));
      for (const s of server.sockets) for (const n of [5, 4]) s.send(JSON.stringify(push(n)));
      server.holdReplay = false;
      while (server.held.length > 0) server.held.shift()?.();
      await connected;
      expect(seqs()).toEqual([3, 4, 5]);
    });

    it('a daemon whose sequence is below sinceSeq (event DB reset): starts at its seq and reports the reset', async () => {
      const server = await fake();
      servers.push(server);
      server.events.push(ev(1), ev(2));
      const { client, seqs, seqResets } = await setupOn(server, { sinceSeq: 50 });
      await client.connect();
      expect(seqResets()).toBe(1);
      expect(client.lastSeq()).toBe(2);
      expect(server.received).not.toContain('replay');
      for (const s of server.sockets) s.send(JSON.stringify(push(3)));
      await until(() => client.lastSeq() === 3);
      expect(seqs()).toEqual([3]);
    });

    it('rejects connect() (no background reconnect) when the catch-up fails', async () => {
      const server = await fake();
      servers.push(server);
      server.events.push(ev(1), ev(2));
      server.replayMode = 'invalid';
      const { client } = await setupOn(server, { sinceSeq: 1, reconnect: true });
      await expect(client.connect()).rejects.toThrow(/connect failed/);
      const n = server.connTimes.length;
      await tick(150);
      expect(server.connTimes.length).toBe(n);
    });
  });
});

/** Like setup(), on an existing fake server. */
async function setupOn(server: Fake, opts: { sinceSeq?: number; reconnect?: boolean }) {
  const pushes: ServerMessage[] = [];
  const states: string[] = [];
  let seqResets = 0;
  const client = new JarbasClient({
    port: server.port,
    token: 't',
    onPush: (m) => pushes.push(m),
    onState: (s) => states.push(s),
    reconnect: opts.reconnect ?? true,
    reconnectDelayMs: { initial: 20, max: 80 },
    ...(opts.sinceSeq !== undefined ? { sinceSeq: opts.sinceSeq } : {}),
    onSeqReset: () => seqResets++,
  });
  clients.push(client);
  const seqs = () => pushes.filter((p) => p.type === 'event').map((p) => (p as { stored: { seq: number } }).stored.seq);
  return { client, pushes, states, seqs, seqResets: () => seqResets };
}
