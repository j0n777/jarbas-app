import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createGrokBridge,
  GROK_REASON,
  GROK_REPLY_MAX,
  GROK_TEXT_MAX,
  GrokError,
  validateCallbackBase,
  validateWebhookUrl,
  type GrokBridge,
  type GrokConfig,
  type GrokFetch,
} from '../src/grok-bridge';

const KEY = 'SENTINEL-KEY-7f3a9c';
const MESSAGE = 'SENTINEL-MESSAGE-51bd';
const HOOK = 'https://hooks.example.com/routines/SENTINEL-PATH';
const BASE = 'https://tunnel.example.com';

const bridges: GrokBridge[] = [];
const servers: net.Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(bridges.splice(0).map((b) => b.dispose()));
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as net.AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

interface Call {
  url: string;
  init: Parameters<GrokFetch>[1];
  body: { request_id: string; message: string; source: string; callback_url?: string };
}

function setup(over: Partial<GrokConfig> = {}, fetcher?: GrokFetch) {
  const config: GrokConfig = { enabled: true, webhookUrl: HOOK, ...over };
  const calls: Call[] = [];
  const events: { requestId: string; chars: number }[] = [];
  const state = { key: KEY as string | undefined, status: 200, clock: 1_000 };
  const bridge = createGrokBridge({
    config: () => config,
    key: () => state.key,
    now: () => state.clock,
    onReply: (e) => events.push(e),
    fetch:
      fetcher ??
      (async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) as Call['body'] });
        return new Response(state.status === 200 ? '{"success":true,"runUuid":"x"}' : 'SENTINEL-BODY', { status: state.status });
      }),
  });
  bridges.push(bridge);
  return { bridge, config, calls, events, state };
}

/** A bridge with a live listener and one sent message; `url` is the loopback address its callback_url maps to. */
async function listening() {
  const port = await freePort();
  const s = setup({ callbackPort: port, callbackBase: BASE });
  expect(await s.bridge.startCallback()).toBe(true);
  const sent = await s.bridge.send(MESSAGE);
  const path = new URL(s.calls[0]!.body.callback_url!).pathname;
  const url = `http://127.0.0.1:${port}${path}`;
  return { ...s, port, sent, path, url };
}

const post = (url: string, body: string, type = 'application/json') => fetch(url, { method: 'POST', headers: { 'Content-Type': type }, body });

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GrokError);
    const err = e as GrokError;
    expect(err.message).toBe(GROK_REASON[err.code]);
    expect(err.cause).toBeUndefined();
    return err.code;
  }
  throw new Error('expected a failure');
};

describe('URL validation', () => {
  it.each([
    'http://hooks.example.com/x',
    'https://user:pw@hooks.example.com/x',
    'https://localhost/x',
    'https://localhost./x',
    'https://a.localhost/x',
    'https://127.0.0.1/x',
    'https://2130706433/x',
    'https://10.1.2.3/x',
    'https://192.168.0.10/x',
    'https://172.16.0.1/x',
    'https://169.254.169.254/x',
    'https://0.0.0.0/x',
    'https://[::1]/x',
    'https://[::]/x',
    'https://[fe80::1]/x',
    'https://[fd00::1]/x',
    'https://[::ffff:127.0.0.1]/x',
    'ftp://hooks.example.com/x',
    'not a url',
    `https://hooks.example.com/${'a'.repeat(500)}`,
  ])('refuses %s', (url) => {
    expect(validateWebhookUrl(url)).toEqual({ ok: false });
    expect(validateCallbackBase(url)).toEqual({ ok: false });
  });

  it('accepts a public https host', () => {
    expect(validateWebhookUrl('https://hooks.example.com:8443/a?b=1#c')).toEqual({
      ok: true,
      url: 'https://hooks.example.com:8443/a?b=1',
      host: 'hooks.example.com:8443',
    });
    expect(validateCallbackBase('https://tunnel.example.com/jarbas/')).toEqual({
      ok: true,
      url: 'https://tunnel.example.com/jarbas',
      host: 'tunnel.example.com',
    });
  });

  it('refuses a query or fragment in the callback base only', () => {
    for (const url of [`${BASE}?a=1`, `${BASE}#f`, `${BASE}?`]) expect(validateCallbackBase(url), url).toEqual({ ok: false });
  });
});

describe('send', () => {
  it('makes exactly the documented request', async () => {
    const s = setup();
    const r = await s.bridge.send(`  linha 1\r\nlinha \x1b[31m2\x07  `);
    expect(r.requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(r.callback).toBe(false);
    expect(s.calls).toHaveLength(1);
    const { url, init, body } = s.calls[0]!;
    expect(url).toBe(HOOK);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, 'User-Agent': 'jarbas' });
    expect(body).toEqual({ request_id: r.requestId, message: 'linha 1\nlinha 2', source: 'jarbas' });
  });

  it('sends callback_url only with port, public base and a listener', async () => {
    const port = await freePort();
    for (const over of [{ callbackPort: port }, { callbackBase: BASE }, { callbackPort: port, callbackBase: 'http://x.example.com' }]) {
      const s = setup(over);
      await s.bridge.startCallback();
      expect((await s.bridge.send('oi')).callback).toBe(false);
      expect(s.calls[0]!.body).not.toHaveProperty('callback_url');
      await s.bridge.stopCallback();
    }
    const s = setup({ callbackPort: port, callbackBase: `${BASE}/j/` });
    expect((await s.bridge.send('oi')).callback).toBe(false); // not listening yet
    await s.bridge.startCallback();
    const r = await s.bridge.send('oi');
    expect(r.callback).toBe(true);
    expect(s.calls[1]!.body.callback_url).toMatch(new RegExp(`^${BASE}/j/grok/callback/${r.requestId}/[0-9a-f]{32}$`));
    expect(s.calls[1]!.body.callback_url!.split('/').pop()).not.toBe(r.requestId);
  });

  it('refuses bad configuration and text without any request', async () => {
    const s = setup();
    s.config.enabled = false;
    expect(await code(s.bridge.send('oi'))).toBe('disabled');
    s.config.enabled = true;
    delete s.config.webhookUrl;
    expect(await code(s.bridge.send('oi'))).toBe('not_configured');
    s.config.webhookUrl = 'https://127.0.0.1/x';
    expect(await code(s.bridge.send('oi'))).toBe('invalid_url');
    s.config.webhookUrl = HOOK;
    s.state.key = undefined;
    expect(await code(s.bridge.send('oi'))).toBe('no_key');
    s.state.key = KEY;
    expect(await code(s.bridge.send(' \x07\n '))).toBe('invalid_input');
    expect(await code(s.bridge.send('a'.repeat(GROK_TEXT_MAX + 1)))).toBe('invalid_input');
    expect(s.calls).toHaveLength(0);
    await s.bridge.send('a'.repeat(GROK_TEXT_MAX));
    expect(s.calls).toHaveLength(1);
  });

  it.each([
    [401, 'key_rejected'],
    [403, 'key_rejected'],
    [400, 'routine_disabled'],
    [429, 'rate_limited'],
    [201, 'rejected'],
    [204, 'rejected'],
    [302, 'rejected'],
    [404, 'rejected'],
    [500, 'rejected'],
  ])('maps HTTP %i to %s and records nothing', async (status, expected) => {
    const s = setup({}, async () => new Response(status === 204 ? null : 'SENTINEL-BODY', { status }));
    expect(await code(s.bridge.send(MESSAGE))).toBe(expected);
    expect(s.bridge.replies()).toEqual([]);
  });

  it('does not follow a redirect with the real fetch', async () => {
    const hits: string[] = [];
    const fake = http.createServer((req, res) => {
      hits.push(req.url!);
      res.writeHead(307, { Location: '/elsewhere' }).end();
    });
    servers.push(fake);
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    const { port } = fake.address() as net.AddressInfo;
    // the https routine URL is rewritten to the local fake; method, headers, body and redirect mode are the bridge's own
    const s = setup({}, (_url, init) => fetch(`http://127.0.0.1:${port}/hook`, init));
    expect(await code(s.bridge.send('oi'))).toBe('rejected');
    expect(hits).toEqual(['/hook']);
  });

  const hanging: GrokFetch = (_url, init) =>
    new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error(`aborted ${KEY}`))));

  it('times out after 20 s', async () => {
    vi.useFakeTimers();
    const s = setup({}, hanging);
    let done = false;
    const p = code(s.bridge.send('oi')).finally(() => (done = true));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toBe('timeout');
  });

  it('stops when the caller aborts', async () => {
    const s = setup({}, hanging);
    const ac = new AbortController();
    const p = code(s.bridge.send('oi', { signal: ac.signal }));
    ac.abort();
    expect(await p).toBe('network');
    expect(await code(s.bridge.send('oi', { signal: ac.signal }))).toBe('network');
    expect(s.bridge.replies()).toEqual([]);
  });

  it('keeps key, message and routine path out of errors, status and replies', async () => {
    const s = setup({}, async () => {
      throw new TypeError(`fetch failed for ${HOOK} Bearer ${KEY} ${MESSAGE}`);
    });
    expect(await code(s.bridge.send(MESSAGE))).toBe('network');
    const ok = setup();
    await ok.bridge.send(MESSAGE);
    const out = JSON.stringify([ok.bridge.status(), ok.bridge.replies(), GROK_REASON]);
    expect(out).not.toContain('SENTINEL');
    expect(ok.bridge.status()).toEqual({
      configured: true,
      enabled: true,
      host: 'hooks.example.com',
      hasKey: true,
      callback: { listening: false, hasPublicBase: false },
    });
  });

  it('keeps at most 50 entries, dropping the oldest', async () => {
    const s = setup();
    const ids: string[] = [];
    for (let i = 0; i < 52; i++) ids.push((await s.bridge.send('oi')).requestId);
    expect(s.bridge.replies().map((r) => r.requestId)).toEqual(ids.slice(2));
  });
});

describe('callback', () => {
  it('stores a sanitised answer once and reports only id and size', async () => {
    const l = await listening();
    expect(l.bridge.status().callback).toEqual({ listening: true, port: l.port, hasPublicBase: true });
    expect(l.bridge.replies()).toEqual([{ requestId: l.sent.requestId, sentAt: 1_000, status: 'waiting' }]);
    const res = await post(l.url, JSON.stringify({ text: 'feito\r\nok\x1b[2J password=hunter2secret' }));
    expect(res.status).toBe(200);
    const text = l.bridge.read(l.sent.requestId)!;
    expect(text).toContain('feito\nok');
    expect(text).not.toContain('hunter2secret');
    expect(text).not.toContain('\x1b');
    expect(l.events).toEqual([{ requestId: l.sent.requestId, chars: text.length }]);
    expect(l.bridge.replies()).toEqual([{ requestId: l.sent.requestId, sentAt: 1_000, status: 'answered', chars: text.length }]);
    expect(JSON.stringify(l.bridge.replies())).not.toContain('feito');

    const replay = await post(l.url, JSON.stringify({ text: 'outra' }));
    expect(replay.status).toBe(404);
    expect(await replay.text()).toBe('');
    expect(l.bridge.read(l.sent.requestId)).toBe(text);
    expect(l.events).toHaveLength(1);
  });

  it('accepts text/plain and cuts a long answer', async () => {
    const l = await listening();
    expect((await post(l.url, 'x'.repeat(GROK_REPLY_MAX + 100), 'text/plain; charset=utf-8')).status).toBe(200);
    expect(l.bridge.read(l.sent.requestId)).toHaveLength(GROK_REPLY_MAX);
  });

  it('answers 404 with an empty body to a wrong token, id, method or path', async () => {
    const l = await listening();
    const origin = `http://127.0.0.1:${l.port}`;
    const [, , , id, token] = l.path.split('/') as [string, string, string, string, string];
    const other = 'f'.repeat(32);
    const tries = [
      post(`${origin}/grok/callback/${id}/${other}`, '{"text":"x"}'),
      post(`${origin}/grok/callback/${other}/${token}`, '{"text":"x"}'),
      post(`${origin}/grok/callback/${id}/short`, '{"text":"x"}'),
      post(`${l.url}/`, '{"text":"x"}'),
      post(`${l.url}?a=1`, '{"text":"x"}'),
      post(`${origin}/`, '{"text":"x"}'),
      fetch(l.url),
      fetch(l.url, { method: 'PUT', body: 'x' }),
    ];
    for (const res of await Promise.all(tries)) {
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('');
    }
    expect(l.bridge.read(l.sent.requestId)).toBeUndefined();
  });

  it('refuses a bad type or body without using the token up', async () => {
    const l = await listening();
    expect((await post(l.url, 'x', 'application/octet-stream')).status).toBe(415);
    for (const body of ['not json', 'null', '{"text":5}', '{"text":"  "}']) expect((await post(l.url, body)).status, body).toBe(400);
    expect((await post(l.url, '{"text":"ok"}')).status).toBe(200);
  });

  it('answers 413 above 64 KB, declared or chunked', async () => {
    const l = await listening();
    expect((await post(l.url, 'x'.repeat(65 * 1024), 'text/plain')).status).toBe(413);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(l.url, { method: 'POST', headers: { 'Content-Type': 'text/plain' } }, (res) => resolve(res.statusCode!));
      req.on('error', reject);
      for (let i = 0; i < 5; i++) req.write('y'.repeat(16 * 1024));
      req.end();
    });
    expect(status).toBe(413);
    expect(l.bridge.read(l.sent.requestId)).toBeUndefined();
    expect(l.events).toEqual([]);
  });

  it('takes an answer that arrives before the POST returns, keeping it even if the POST then fails', async () => {
    const port = await freePort();
    let status = 200;
    const s = setup({ callbackPort: port, callbackBase: BASE }, async (_url, init) => {
      const { callback_url } = JSON.parse(init.body) as { callback_url: string };
      await post(`http://127.0.0.1:${port}${new URL(callback_url).pathname}`, '{"text":"rápido"}');
      return new Response('', { status });
    });
    await s.bridge.startCallback();
    const r = await s.bridge.send('oi');
    expect(s.bridge.read(r.requestId)).toBe('rápido');
    status = 500;
    expect(await code(s.bridge.send('oi'))).toBe('rejected');
    expect(s.bridge.replies().map((x) => x.status)).toEqual(['answered', 'answered']);
  });

  it('expires after 24 h', async () => {
    const l = await listening();
    const second = await l.bridge.send('oi');
    expect((await post(l.url, '{"text":"ok"}')).status).toBe(200);
    l.state.clock += 24 * 60 * 60_000;
    expect(l.bridge.read(l.sent.requestId)).toBeUndefined();
    expect(l.bridge.replies().map((r) => r.status)).toEqual(['expired', 'expired']);
    const late = new URL(l.calls[1]!.body.callback_url!).pathname;
    expect((await post(`http://127.0.0.1:${l.port}${late}`, '{"text":"tarde"}')).status).toBe(404);
    expect(l.bridge.read(second.requestId)).toBeUndefined();
  });

  it('does not start without a valid port and says busy when it is taken', async () => {
    for (const callbackPort of [undefined, 0, 80, 70_000, 1.5]) {
      const s = setup(callbackPort === undefined ? {} : { callbackPort });
      expect(await s.bridge.startCallback()).toBe(false);
      expect(s.bridge.status().callback.listening).toBe(false);
    }
    const holder = net.createServer();
    servers.push(holder);
    await new Promise<void>((r) => holder.listen(0, '127.0.0.1', r));
    const s = setup({ callbackPort: (holder.address() as net.AddressInfo).port, callbackBase: BASE });
    expect(await code(s.bridge.startCallback())).toBe('busy');
    expect((await s.bridge.send('oi')).callback).toBe(false);
  });

  it('dispose closes the port and forgets the answers', async () => {
    const l = await listening();
    await l.bridge.dispose();
    await expect(post(l.url, '{"text":"x"}')).rejects.toThrow();
    expect(l.bridge.replies()).toEqual([]);
    expect(await code(l.bridge.send('oi'))).toBe('disabled');
    expect(await l.bridge.startCallback()).toBe(false);
    const s = net.createServer();
    await new Promise<void>((r, reject) => s.once('error', reject).listen(l.port, '127.0.0.1', r));
    await new Promise((r) => s.close(r));
  });
});
