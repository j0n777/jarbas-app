import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { RemoteState } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST, ORIGIN, Passkey, Pc, Phone, REMOTE_TOKEN, http, permissionCard, session, tick } from './remote-kit';

const made: Pc[] = [];
const pc = async (on = true, ...args: ConstructorParameters<typeof Pc>) => {
  const p = new Pc(...args);
  made.push(p);
  return on ? p.on() : p;
};
afterEach(async () => {
  for (const p of made.splice(0)) await p.done();
});

const minutes = (n: number) => n * 60_000;

/** Opens the event stream; `events` fills as they arrive. */
function stream(phone: Phone) {
  const events: any[] = [];
  let ended = false;
  let status = 0;
  const req = request({ host: '127.0.0.1', port: phone.pc.gateway.port, path: '/api/events', headers: { host: HOST, cookie: phone.cookie }, agent: false }, (res) => {
    status = res.statusCode!;
    res.on('data', (c: Buffer) => {
      for (const m of c.toString().matchAll(/event: state\ndata: (.*)\n\n/g)) events.push(JSON.parse(m[1]!));
    });
    res.on('close', () => (ended = true));
  });
  req.on('error', () => (ended = true));
  req.end();
  return { events, ended: () => ended, status: () => status, close: () => req.destroy() };
}

describe('turning it on', () => {
  it('is off by default: nothing listens and nothing runs', async () => {
    const p = await pc(false);
    await p.gateway.init();
    expect(p.gateway.port).toBeUndefined();
    expect(p.gateway.view().status).toBe('off');
    expect(p.tailscale.calls).toEqual([]);
    expect(p.daemon.opts).toEqual([]);
  });

  it('runs exactly the shown command, on the loopback address only', async () => {
    const p = await pc();
    const port = p.gateway.port!;
    expect(p.tailscale.changes).toEqual([`serve --bg --https=443 http://127.0.0.1:${port}`]);
    expect(p.gateway.view()).toMatchObject({ status: 'on', url: ORIGIN });
    const other = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
    if (other) {
      const reached = await new Promise<boolean>((resolve) => {
        const s = net.connect({ host: other, port, timeout: 1000 }, () => (s.destroy(), resolve(true)));
        s.on('error', () => resolve(false));
        s.on('timeout', () => (s.destroy(), resolve(false)));
      });
      expect(reached).toBe(false);
    }
  });

  it('takes the next port when the first is busy', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const busy = (blocker.address() as net.AddressInfo).port;
    const p = await pc(true, { ports: [busy, 0] });
    expect(p.gateway.port).not.toBe(busy);
    expect(p.gateway.view().status).toBe('on');
    blocker.close();
  });

  it.each([
    ['somebody else on 443', { TCP: { '443': { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } }],
    ['a raw TCP forward', { TCP: { '443': { TCPForward: '127.0.0.1:22' } } }],
    ['a second path beside a loopback one', { TCP: { '443': { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { '/x': { Text: 'hi' } } } } }],
    ['a foreground serve', { Foreground: { abc: { TCP: { '443': { HTTPS: true } } } } }],
    ['Funnel on 443', { AllowFunnel: { [`${HOST}:443`]: true } }],
    ['an answer nobody can read', 'not json'],
  ])('never overwrites an existing Serve entry: %s', async (_name, config) => {
    const p = await pc(false);
    p.tailscale.serveConfig = config;
    await p.on();
    expect(p.tailscale.changes).toEqual([]);
    expect(p.gateway.view().status).toBe('off');
    expect(p.gateway.view().error).toContain('já está em uso');
    expect(p.gateway.port).toBeUndefined();
  });

  it.each([
    ['missing', { tailscaleExe: () => undefined }, 'Running', 'missing'],
    ['stopped', {}, 'Stopped', 'stopped'],
    ['logged out', {}, 'NeedsLogin', 'logged_out'],
  ])('stays off when Tailscale is %s', async (_n, over, backend, state) => {
    const p = await pc(false, over);
    p.tailscale.backend = backend;
    await p.on();
    expect(p.gateway.view()).toMatchObject({ status: 'off', tailscale: { state } });
    expect(p.tailscale.changes).toEqual([]);
  });

  it('turning it off stops the server, closes the daemon credential and undoes only its own entry, on a click', async () => {
    const p = await pc();
    const port = p.gateway.port!;
    await p.gateway.handle({ type: 'remote_disable' });
    expect(p.accessClosed).toBe(1);
    await expect(http(port, 'GET', '/healthz', { host: `127.0.0.1:${port}` })).rejects.toThrow();
    expect(p.gateway.view().undo).toBe('tailscale serve --https=443 off');
    expect(p.tailscale.changes).toHaveLength(1);
    await p.gateway.handle({ type: 'remote_unserve' });
    expect(p.tailscale.changes.at(-1)).toBe('serve --https=443 off');
    expect(p.gateway.view().undo).toBeUndefined();
  });

  it('does not undo an entry that is no longer its own', async () => {
    const p = await pc();
    await p.gateway.handle({ type: 'remote_disable' });
    p.tailscale.serveConfig = { TCP: { '443': { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } };
    await p.gateway.handle({ type: 'remote_unserve' });
    expect(p.tailscale.changes).toHaveLength(1);
  });

  it('comes back on after a restart, without touching Tailscale Serve', async () => {
    const p = await pc();
    await p.gateway.close();
    const again = new Pc({ dataFile: p.deps.dataFile, staticDir: p.staticDir });
    made.push(again);
    await again.gateway.init();
    expect(again.gateway.view().status).toBe('on');
    expect(again.tailscale.changes).toEqual([]);
  });
});

describe('the gate', () => {
  it('answers only the published Host; loopback gets /healthz alone', async () => {
    const p = await pc();
    const port = p.gateway.port!;
    for (const host of ['evil.example', `127.0.0.1:${port}`, 'localhost', `${HOST}:444`, `${HOST}.evil.example`]) {
      expect((await http(port, 'GET', '/api/me', { host })).status, host).toBe(421);
      expect((await http(port, 'GET', '/', { host })).status, host).toBe(421);
    }
    expect((await http(port, 'GET', '/healthz', { host: `127.0.0.1:${port}` })).text).toBe('ok');
    expect((await http(port, 'GET', '/api/me', { host: HOST })).json).toEqual({ error: 'not_paired' });
    expect((await http(port, 'GET', '/api/me', { host: HOST, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await http(port, 'PUT', '/api/say', { host: HOST })).status).toBe(405);
  });

  it('changes state only for its own Origin, JSON and a small body', async () => {
    const p = await pc();
    const phone = await p.loggedIn();
    const say = (headers: Record<string, string>) =>
      http(p.gateway.port!, 'POST', '/api/say', { host: HOST, cookie: phone.cookie, 'content-type': 'application/json', ...headers }, JSON.stringify({ text: 'oi' }));
    expect((await say({})).status, 'no Origin').toBe(403);
    for (const origin of ['https://evil.example', 'null', `http://${HOST}`, `${ORIGIN}.evil.example`]) expect((await say({ origin })).status, origin).toBe(403);
    expect((await say({ origin: ORIGIN, 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await say({ origin: ORIGIN, 'content-type': 'text/plain' })).status).toBe(415);
    expect(p.daemon.actions).toEqual([]);
    expect((await say({ origin: ORIGIN })).status).toBe(200);
    expect((await phone.post('/api/say', { text: 'x'.repeat(33_000) })).json).toEqual({ error: 'too_long' });
    expect((await phone.post('/api/say', { text: 'x'.repeat(4001) })).json).toEqual({ error: 'too_long' });
    expect((await phone.post('/api/say', { text: 'oi', origin: 'typed' })).json).toEqual({ error: 'bad_request' });
    expect((await phone.post('/api/say', '{')).json).toEqual({ error: 'bad_request' });
  });

  it('takes no Tailscale identity header as a login', async () => {
    const p = await pc();
    const phone = new Phone(p);
    expect((await phone.get('/api/state', { 'tailscale-user-login': 'dono@example.com' })).json).toEqual({ error: 'not_paired' });
  });

  it('sends the security headers on everything, and never caches the API', async () => {
    const p = await pc();
    const phone = new Phone(p);
    for (const r of [await phone.get('/'), await phone.get('/api/me'), await phone.get('/nada'), await phone.post('/api/say', { text: 'x' })]) {
      expect(r.headers['content-security-policy']).toBe("default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
      expect(r.headers['strict-transport-security']).toContain('max-age=');
    }
    expect((await phone.get('/api/me')).headers['cache-control']).toBe('no-store');
    expect((await phone.get('/api/nada')).headers['cache-control']).toBe('no-store');
  });

  it('serves only the files read at start: no path reaches the disk', async () => {
    const p = await pc();
    const phone = new Phone(p);
    expect((await phone.get('/')).text).toContain('<title>app</title>');
    expect((await phone.get('/assets/app-1.js')).headers['content-type']).toContain('javascript');
    writeFileSync(path.join(p.staticDir, 'depois.js'), 'x');
    for (const url of ['/depois.js', '/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/..\\secret.txt', '/assets/../../secret.txt', '/assets/..%5c..%5csecret.txt', '//secret.txt', '/remote.json', '/__proto__', '/toString']) {
      const r = await phone.get(url);
      expect(r.status, url).toBe(404);
      expect(r.text).not.toContain('TOP-SECRET');
    }
    expect((await phone.post('/api/__proto__')).status).toBe(404);
  });
});

describe('pairing', () => {
  it('needs the code, the passkey with user verification and "Permitir" for the number on screen', async () => {
    const p = await pc();
    const code = await p.code();
    expect(p.gateway.view().pairing).toMatchObject({ step: 'qr', qr: `data:test,${ORIGIN}/#p=${code}` });
    expect(Buffer.from(code, 'base64url')).toHaveLength(16);
    const phone = new Phone(p);
    const start = await phone.post('/api/pair/start', { code, name: 'Meu‮ celular' });
    expect(start.json.options).toMatchObject({ rp: { id: HOST }, authenticatorSelection: { userVerification: 'required', residentKey: 'required' } });
    expect(start.headers['set-cookie']![0]).toMatch(/^__Host-jarbas-pair=.+; Path=\/; Secure; HttpOnly; SameSite=Strict/);
    const finish = await phone.post('/api/pair/finish', { response: phone.key.register(start.json.options.challenge) });
    expect(finish.json.status).toBe('waiting');
    const shown = p.gateway.view().pairing;
    expect(shown).toMatchObject({ step: 'confirm', name: 'Meu celular', check: finish.json.check });
    // nothing is stored yet, and another number stores nothing
    expect((await phone.login()).json).toEqual({ error: 'not_paired' });
    await p.gateway.handle({ type: 'remote_pair_decide', allow: true, check: finish.json.check === '000000' ? '000001' : '000000' });
    expect(p.gateway.view().devices).toEqual([]);
    expect((await phone.get('/api/pair/status')).json.status).toBe('waiting');
    await p.allow();
    expect((await phone.get('/api/pair/status')).json.status).toBe('approved');
    expect(p.gateway.view().devices).toMatchObject([{ name: 'Meu celular', push: false }]);
    expect((await phone.login()).status).toBe(200);
    // on disk only through the vault
    expect(Buffer.from(readFileSync(p.deps.dataFile, 'utf8'), 'base64').toString()).not.toContain('Meu celular');
  });

  it('"Recusar" stores nothing', async () => {
    const p = await pc();
    const phone = new Phone(p);
    const r = await phone.register(await p.code());
    await p.gateway.handle({ type: 'remote_pair_decide', allow: false, check: r.json.check });
    expect((await phone.get('/api/pair/status')).json.status).toBe('refused');
    expect(p.gateway.view().devices).toEqual([]);
  });

  it('the status is only for the phone that claimed the code', async () => {
    const p = await pc();
    await new Phone(p).register(await p.code());
    expect((await new Phone(p).get('/api/pair/status')).json).toEqual({ status: 'expired' });
    expect((await new Phone(p).post('/api/pair/finish', { response: new Passkey().register('x') })).json).toEqual({ error: 'expired' });
  });

  it('a code works once, for two minutes, and five wrong tries lock it', async () => {
    const p = await pc();
    const phone = new Phone(p);
    expect((await phone.post('/api/pair/start', { code: 'x'.repeat(22), name: 'a' })).json).toEqual({ error: 'expired' });
    const code = await p.code();
    expect((await phone.post('/api/pair/start', { code, name: 'a' })).status).toBe(200);
    expect((await new Phone(p).post('/api/pair/start', { code, name: 'b' })).json).toEqual({ error: 'expired' });

    const old = await p.code();
    p.clock += 120_000;
    expect((await phone.post('/api/pair/start', { code: old, name: 'a' })).json).toEqual({ error: 'expired' });

    const locked = await p.code();
    for (let i = 0; i < 4; i++) expect((await phone.post('/api/pair/start', { code: 'x'.repeat(22), name: 'a' })).json).toEqual({ error: 'not_paired' });
    expect((await phone.post('/api/pair/start', { code: 'x'.repeat(22), name: 'a' })).json).toEqual({ error: 'locked' });
    expect((await phone.post('/api/pair/start', { code: locked, name: 'a' })).json).toEqual({ error: 'locked' });
  });

  it('refuses a passkey without user verification, from another origin or site', async () => {
    const p = await pc();
    for (const bad of [{ uv: false }, { origin: 'https://evil.example' }, { rpId: 'evil.example' }]) {
      const phone = new Phone(p);
      const start = await phone.post('/api/pair/start', { code: await p.code(), name: 'a' });
      const r = await phone.post('/api/pair/finish', { response: phone.key.register(start.json.options.challenge, bad) });
      expect(r.json, JSON.stringify(bad)).toEqual({ error: 'bad_request' });
      expect(p.gateway.view().pairing).toBeUndefined();
      // and the challenge is spent
      expect((await phone.post('/api/pair/finish', { response: phone.key.register(start.json.options.challenge) })).json).toEqual({ error: 'expired' });
    }
  });

  it('cancelled with the dialog, the code is dead', async () => {
    const p = await pc();
    const code = await p.code();
    await p.gateway.handle({ type: 'remote_pair_cancel' });
    expect((await new Phone(p).register(code)).json).toEqual({ error: 'expired' });
  });

  it('keeps at most ten phones', async () => {
    const p = await pc();
    for (let i = 0; i < 10; i++) {
      p.clock += minutes(1);
      await p.paired();
    }
    p.clock += minutes(1);
    await p.gateway.handle({ type: 'remote_pair_start' });
    expect(p.gateway.view().pairing).toBeUndefined();
    expect(p.gateway.view().devices).toHaveLength(10);
  });
});

describe('login and sessions', () => {
  it('sets a host-only, secure, strict cookie after a verified passkey', async () => {
    const p = await pc();
    const phone = await p.paired();
    const r = await phone.login();
    expect(r.headers['set-cookie']![0]).toMatch(/^__Host-jarbas=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$/);
    expect((await phone.get('/api/me')).json).toEqual({ device: 'Meu celular', pc: 'PC de teste' });
    await phone.post('/api/logout');
    expect((await phone.get('/api/me')).json).toEqual({ error: 'login' });
    expect((await phone.get('/api/state')).json).toEqual({ error: 'login' });
  });

  it('refuses a reused or old challenge, no user verification and another origin', async () => {
    const p = await pc();
    const phone = await p.paired();
    const challenge = (await phone.post('/api/login/start')).json.options.challenge;
    const assertion = phone.key.assert(challenge);
    expect((await phone.post('/api/login/finish', { assertion })).status).toBe(200);
    expect((await phone.post('/api/login/finish', { assertion })).json).toEqual({ error: 'expired' });
    expect((await phone.post('/api/login/finish', { assertion: phone.key.assert(challenge) })).json).toEqual({ error: 'expired' });
    const late = (await phone.post('/api/login/start')).json.options.challenge;
    p.clock += 60_000;
    expect((await phone.post('/api/login/finish', { assertion: phone.key.assert(late) })).json).toEqual({ error: 'expired' });
    for (const bad of [{ uv: false }, { origin: 'https://evil.example' }]) {
      const c = (await phone.post('/api/login/start')).json.options.challenge;
      expect((await phone.post('/api/login/finish', { assertion: phone.key.assert(c, bad) })).json).toEqual({ error: 'login' });
    }
  });

  it('refuses another key under the same credential id, and locks longer after each failure', async () => {
    const p = await pc();
    const phone = await p.paired();
    const thief = new Passkey();
    Object.defineProperty(thief, 'id', { value: phone.key.id });
    const attempt = async () => {
      const start = await phone.post('/api/login/start');
      return start.status !== 200 ? start : phone.post('/api/login/finish', { assertion: thief.assert(start.json.options.challenge) });
    };
    for (let i = 0; i < 5; i++) expect((await attempt()).json).toEqual({ error: 'login' });
    expect((await phone.login()).json).toEqual({ error: 'locked' });
    p.clock += 30_000;
    expect((await attempt()).json).toEqual({ error: 'login' });
    p.clock += 30_000;
    expect((await phone.login()).json).toEqual({ error: 'locked' });
    p.clock += 30_000;
    expect((await phone.login()).status).toBe(200);
  });

  it('ends after 30 minutes idle and after 12 hours at most', async () => {
    const p = await pc();
    const phone = await p.loggedIn();
    p.clock += minutes(29);
    expect((await phone.get('/api/state')).status).toBe(200);
    p.clock += minutes(30);
    expect((await phone.get('/api/state')).json).toEqual({ error: 'login' });
    await phone.login();
    for (let i = 0; i < 25; i++) {
      p.clock += minutes(29);
      await phone.get('/api/state');
    }
    expect((await phone.get('/api/state')).json).toEqual({ error: 'login' });
  });

  it('a removed phone loses its session and stream at once and cannot log in again', async () => {
    const p = await pc();
    const phone = await p.loggedIn();
    const s = stream(phone);
    await tick();
    expect(s.events).toHaveLength(1);
    await p.gateway.handle({ type: 'remote_device_remove', id: p.gateway.view().devices[0]!.id });
    await tick();
    expect(s.ended()).toBe(true);
    expect((await phone.get('/api/state')).json).toEqual({ error: 'not_paired' });
    expect((await phone.login()).json).toEqual({ error: 'not_paired' });
  });

  it('limits requests per phone and logins for everyone', async () => {
    const p = await pc();
    const phone = await p.loggedIn();
    let last = 200;
    for (let i = 0; i < 61 && last === 200; i++) last = (await phone.get('/api/state')).status;
    expect(last).toBe(429);
    const anon = new Phone(p);
    let code = '';
    for (let i = 0; i < 25 && code !== 'rate'; i++) code = (await anon.post('/api/login/start')).json.error ?? '';
    expect(code).toBe('rate');
  });
});

describe('state, events and actions', () => {
  it('shows the daemon lists without the private parts, and follows the pushes', async () => {
    const p = await pc(false);
    p.daemon.lists.list_sessions = [session({ title: 'T'.repeat(200) }), session({ id: 'sh', preset: 'shell', kind: 'pty' }), session({ id: 'h', preset: 'hermes', kind: 'pty' }), session({ id: 'b', role: 'brain' }), session({ id: 'd', status: 'done' })];
    p.daemon.lists.list_tasks = [{ id: 7, title: 'Tarefa', status: 'a_fazer', projectRoot: null, createdAt: 1, updatedAt: 2, archivedAt: null }];
    await p.on();
    await tick();
    const phone = await p.loggedIn();
    const s = stream(phone);
    await tick();
    const state = (await phone.get('/api/state')).json;
    expect(state.pc).toMatchObject({ name: 'PC de teste', daemon: true });
    expect(RemoteState.safeParse(state).error).toBeUndefined();
    expect(Object.fromEntries(state.sessions.map((x: any) => [x.id, x.canWrite]))).toEqual({ s1: true, sh: false, h: false, d: false });
    expect(JSON.stringify(state)).not.toMatch(/PROMPT-PRIVADO|work\\\\/);
    expect(p.daemon.opts.at(-1)).toMatchObject({ token: REMOTE_TOKEN, reconnect: false });

    p.daemon.lists.list_permission_cards = [permissionCard()];
    p.daemon.push({ type: 'permission_card', card: permissionCard() } as never);
    p.daemon.push({ type: 'brain_status', status: 'thinking' });
    await tick(500);
    expect(s.events.at(-1)).toMatchObject({ busy: true, cards: [{ id: 'c1', kind: 'permission', body: 'pnpm build', canApprove: true, truncated: false }] });
    expect(s.events.at(-1).sessions.find((x: any) => x.id === 's1').canWrite).toBe(false);
    s.close();
  });

  it('keeps the stream alive every 25 seconds', async () => {
    const p = await pc();
    const phone = await p.loggedIn();
    const spy = vi.spyOn(globalThis, 'setInterval');
    const s = stream(phone);
    await tick();
    expect(spy.mock.calls.some((c) => c[1] === 25_000)).toBe(true);
    spy.mockRestore();
    s.close();
  });

  it('passes each action as the closed message the daemon expects', async () => {
    const p = await pc(false);
    p.daemon.lists.list_sessions = [session()];
    await p.on();
    await tick();
    const phone = await p.loggedIn();
    p.daemon.lists.brain_say = { notice: 'no celular, a resposta é pelo botão do pedido' };
    expect((await phone.post('/api/say', { text: ' oi ' })).json).toEqual({ ok: true, notice: 'no celular, a resposta é pelo botão do pedido' });
    await phone.post('/api/stop');
    await phone.post('/api/session/stop', { id: 's1' });
    await phone.post('/api/session/send', { id: 's1', text: 'continue' });
    await phone.post('/api/task', { title: 'comprar café' });
    expect(p.daemon.actions).toEqual([
      { type: 'brain_say', text: 'oi' },
      { type: 'brain_stop' },
      { type: 'stop_session', sessionId: 's1' },
      { type: 'send_input', sessionId: 's1', text: 'continue' },
      { type: 'create_task', title: 'comprar café' },
    ]);
  });

  it('types one plain line into a live agent session only, and says why the daemon refused', async () => {
    const p = await pc(false);
    p.daemon.lists.list_sessions = [session(), session({ id: 'sh', preset: 'shell', kind: 'pty' })];
    await p.on();
    await tick();
    const phone = await p.loggedIn();
    for (const text of ['a\nb', 'a\u001b[A', 'a\u202eb']) expect((await phone.post('/api/session/send', { id: 's1', text })).json).toEqual({ error: 'bad_request' });
    expect((await phone.post('/api/session/send', { id: 'sh', text: 'dir' })).json).toEqual({ error: 'pc_only' });
    expect((await phone.post('/api/session/send', { id: 'zzz', text: 'oi' })).json).toEqual({ error: 'gone' });
    expect(p.daemon.actions).toEqual([]);
    p.daemon.fail = (r) => (r.type === 'send_input' ? 'essa sessão está esperando uma resposta: responda pelo cartão ou no PC' : undefined);
    expect((await phone.post('/api/session/send', { id: 's1', text: 'oi' })).json).toEqual({ error: 'pc_only', message: 'essa sessão está esperando uma resposta: responda pelo cartão ou no PC' });
    p.daemon.fail = (r) => (r.type === 'send_input' ? 'mande uma linha de texto simples (sem começar com ! / # &)' : undefined);
    expect((await phone.post('/api/session/send', { id: 's1', text: '!dir' })).json.error).toBe('bad_request');
  });

  it('says offline while the daemon is away, with no cards to answer', async () => {
    const p = await pc();
    const phone = await p.loggedIn();
    p.gateway.onDaemonDisconnected();
    expect((await phone.get('/api/state')).json.pc.daemon).toBe(false);
    expect((await phone.post('/api/say', { text: 'oi' })).json).toEqual({ error: 'offline' });
    p.gateway.onDaemonConnected();
    await tick();
    expect((await phone.get('/api/state')).json.pc.daemon).toBe(true);
    expect(p.daemon.opts.length).toBeGreaterThan(1);
  });
});

describe('approving', () => {
  const withCards = async (cards: unknown[], requests: unknown[] = []) => {
    const p = await pc(false);
    p.daemon.lists.list_permission_cards = cards;
    p.daemon.lists.list_brain_requests = requests;
    await p.on();
    await tick();
    return { p, phone: await p.loggedIn() };
  };
  const brain = { id: 'b1', action: 'stop_session', sessionId: 's1', summary: 'Parar a sessão um', createdAt: 1, expiresAt: 9_000_000_000_000, number: 2, phone: { mayApprove: true, body: 'Parar a sessão um', truncated: false } };

  it('releases once, only after a fresh passkey assertion for that card', async () => {
    const { p, phone } = await withCards([permissionCard()], [brain]);
    const start = await phone.post('/api/card/approve/start', { id: 'c1', kind: 'permission' });
    expect(start.json.options).toMatchObject({ userVerification: 'required', rpId: HOST, allowCredentials: [{ id: phone.key.id.toString('base64url') }] });
    expect(p.daemon.actions).toEqual([]);
    const body = { id: 'c1', kind: 'permission', assertion: phone.key.assert(start.json.options.challenge) };
    expect((await phone.post('/api/card/approve/finish', body)).status).toBe(200);
    expect((await phone.post('/api/card/approve/finish', body)).json).toEqual({ error: 'expired' });
    expect((await phone.approve('b1', 'brain')).status).toBe(200);
    expect(p.daemon.actions).toEqual([
      { type: 'answer_permission_card', requestId: 'c1', decision: 'once' },
      { type: 'brain_confirm', requestId: 'b1', approve: true },
    ]);
  });

  it('refuses an assertion made for another card, a login or an old or unverified one', async () => {
    const { p, phone } = await withCards([permissionCard(), permissionCard({ id: 'c2', number: 2 })]);
    const challengeFor = async (id: string) => (await phone.post('/api/card/approve/start', { id, kind: 'permission' })).json.options.challenge;
    const finish = (id: string, assertion: unknown) => phone.post('/api/card/approve/finish', { id, kind: 'permission', assertion });
    expect((await finish('c2', phone.key.assert(await challengeFor('c1')))).json).toEqual({ error: 'expired' });
    const login = (await phone.post('/api/login/start')).json.options.challenge;
    expect((await finish('c1', phone.key.assert(login))).json).toEqual({ error: 'expired' });
    expect((await finish('c1', phone.key.assert('bm90LW1pbmU'))).json).toEqual({ error: 'expired' });
    const late = await challengeFor('c1');
    p.clock += 60_000;
    expect((await finish('c1', phone.key.assert(late))).json).toEqual({ error: 'expired' });
    expect((await finish('c1', phone.key.assert(await challengeFor('c1'), { uv: false }))).json).toEqual({ error: 'login' });
    expect((await finish('c1', new Passkey().assert(await challengeFor('c1')))).json).toEqual({ error: 'login' });
    expect(p.daemon.actions).toEqual([]);
  });

  it('refuses a challenge of another phone', async () => {
    const { p, phone } = await withCards([permissionCard()]);
    p.clock += minutes(1);
    const other = await p.loggedIn();
    const challenge = (await other.post('/api/card/approve/start', { id: 'c1', kind: 'permission' })).json.options.challenge;
    expect((await phone.post('/api/card/approve/finish', { id: 'c1', kind: 'permission', assertion: phone.key.assert(challenge) })).json).toEqual({ error: 'expired' });
    expect(p.daemon.actions).toEqual([]);
  });

  it('refuses when the text changed after the phone saw it, or the card is gone', async () => {
    const { p, phone } = await withCards([permissionCard()]);
    const challenge = (await phone.post('/api/card/approve/start', { id: 'c1', kind: 'permission' })).json.options.challenge;
    const changed = permissionCard({ phone: { mayApprove: true, body: 'rm -rf .', truncated: false } });
    p.daemon.lists.list_permission_cards = [changed];
    p.daemon.push({ type: 'permission_card', card: changed } as never);
    await tick(400);
    expect((await phone.post('/api/card/approve/finish', { id: 'c1', kind: 'permission', assertion: phone.key.assert(challenge) })).json).toEqual({ error: 'expired' });
    p.daemon.lists.list_permission_cards = [];
    p.daemon.push({ type: 'permission_card_resolved', requestId: 'c1', outcome: 'deny' } as never);
    expect((await phone.approve('c1')).json).toEqual({ error: 'gone' });
    expect(p.daemon.actions).toEqual([]);
  });

  it.each([
    ['the daemon keeps it on the PC', { phone: { mayApprove: false, body: 'x', truncated: false } }],
    ['the daemon sent nothing about the phone', { phone: undefined }],
    ['a cut text', { phone: { mayApprove: true, body: 'x', truncated: true } }],
    ['invisible characters', { phone: { mayApprove: true, body: 'rm \u202etxt.exe', truncated: false } }],
  ])('cannot approve on the phone when %s, but can still refuse', async (_n, over) => {
    const { p, phone } = await withCards([permissionCard(over)]);
    expect((await phone.get('/api/state')).json.cards[0].canApprove).toBe(false);
    expect((await phone.post('/api/card/approve/start', { id: 'c1', kind: 'permission' })).json).toEqual({ error: 'pc_only' });
    expect((await phone.post('/api/card/deny', { id: 'c1', kind: 'permission' })).status).toBe(200);
    expect(p.daemon.actions).toEqual([{ type: 'answer_permission_card', requestId: 'c1', decision: 'deny' }]);
  });

  it('a card longer than the contract allows is not shown, so it cannot be approved either', async () => {
    const { p, phone } = await withCards([permissionCard({ phone: { mayApprove: true, body: 'x'.repeat(8001), truncated: false } })]);
    expect((await phone.get('/api/state')).json.cards).toEqual([]);
    expect((await phone.approve('c1')).json).toEqual({ error: 'gone' });
    expect(p.daemon.actions).toEqual([]);
  });

  it('passes on the daemon refusing it as PC only', async () => {
    const { p, phone } = await withCards([permissionCard()]);
    p.daemon.fail = (r) => (r.type === 'answer_permission_card' ? 'só no PC' : undefined);
    expect((await phone.approve('c1')).json).toEqual({ error: 'pc_only' });
  });

  it('the risk switch goes to the daemon and the cards are listed again', async () => {
    const { p, phone } = await withCards([permissionCard({ phone: { mayApprove: false, body: 'x', truncated: false } })]);
    p.daemon.lists.list_permission_cards = [permissionCard()];
    await p.gateway.handle({ type: 'remote_risk_set', on: true });
    await tick(400);
    expect(p.risk).toBe(true);
    expect(p.gateway.view().risk).toBe(true);
    expect((await phone.get('/api/state')).json.cards[0].canApprove).toBe(true);
  });
});

describe('web push', () => {
  const sub = (endpoint: string) => ({ endpoint, expirationTime: null, keys: { p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) } });
  const GOOD = 'https://fcm.googleapis.com/fcm/send/abc';

  it.each([
    'http://fcm.googleapis.com/x',
    'https://127.0.0.1/x',
    'https://localhost/x',
    'https://192.168.0.1/x',
    'https://[::1]/x',
    'https://evil.example/x',
    'https://fcm.googleapis.com.evil.example/x',
    'https://evilpush.apple.com/x',
    'https://fcm.googleapis.com@127.0.0.1/x',
    'https://127.0.0.1#@fcm.googleapis.com/x',
    'https://127.0.0.1\\@fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    'file:///c:/x',
  ])('refuses the endpoint %s', async (endpoint) => {
    const p = await pc();
    const phone = await p.loggedIn();
    expect((await phone.post('/api/push/subscribe', sub(endpoint))).json).toEqual({ error: 'bad_request' });
    expect(p.gateway.view().devices[0]!.push).toBe(false);
  });

  it('sends only the kind, at most once per 20 s, and forgets a dead subscription', async () => {
    const p = await pc(false);
    p.daemon.lists.list_sessions = [session()];
    await p.on();
    await tick();
    const phone = await p.loggedIn();
    expect((await phone.get('/api/push/key')).json).toEqual({ key: 'vapid-public' });
    for (const ok of ['https://web.push.apple.com/a', 'https://updates.push.services.mozilla.com/a', 'https://db5.notify.windows.com/w/?t=1', GOOD]) {
      expect((await phone.post('/api/push/subscribe', sub(ok))).status, ok).toBe(200);
    }
    p.daemon.push({ type: 'permission_card', card: permissionCard() } as never);
    p.daemon.push({ type: 'permission_card', card: permissionCard({ id: 'c2' }) } as never);
    await tick();
    expect(p.pushes.map((x) => x.payload)).toEqual(['{"kind":"card"}']);
    expect(p.pushes[0]!.target.endpoint).toBe(GOOD);
    p.clock += 20_000;
    p.daemon.push({ type: 'session_update', session: session({ status: 'done' }) } as never);
    await tick();
    expect(p.pushes.at(-1)!.payload).toBe('{"kind":"done"}');
    p.clock += 20_000;
    p.pushError = 410;
    await phone.post('/api/push/test');
    expect(p.gateway.view().devices[0]!.push).toBe(false);
  });

  it('unsubscribes', async () => {
    const p = await pc();
    const phone = await p.loggedIn();
    await phone.post('/api/push/subscribe', sub(GOOD));
    await phone.post('/api/push/unsubscribe');
    await phone.post('/api/push/test');
    expect(p.pushes).toEqual([]);
  });
});
