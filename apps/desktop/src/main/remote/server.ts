import type { IncomingMessage, ServerResponse } from 'node:http';
import { sanitize } from '@jarbas/client';
import { REMOTE_DEVICES_MAX, REMOTE_SESSION_TTL_MS, REMOTE_TEXT_MAX } from '@jarbas/protocol';
import { z } from 'zod';
import { cardHash } from './cards';
import { PAIR_COOKIE, SECURITY_HEADERS, SESSION_COOKIE, cookie, gate, readBody, readCookie, sendJson } from './http';
import { Lockout, Rate } from './limits';
import type { DaemonLink } from './link';
import type { Pairing } from './pairing';
import { Challenges, Credential, assertionOptions, challengeOf, registrationOptions, verifyAssertion, verifyRegistration } from './passkeys';
import { PushSubscriptionBody, type Pusher } from './push';
import type { Session, Sessions } from './sessions';
import type { StaticFile } from './static';
import type { Device, RemoteStore } from './store';
import { type GatewayDeps, RemoteError } from './types';

export const HEARTBEAT_MS = 25_000;
const STREAMS_PER_SESSION = 3;
const BUFFER_MAX = 1024 * 1024;

export interface ServerContext {
  deps: GatewayDeps;
  host: string;
  port: number;
  files: ReadonlyMap<string, StaticFile>;
  store: RemoteStore;
  sessions: Sessions;
  pairing: Pairing;
  link: DaemonLink;
  pusher: Pusher;
  /** The device list changed (a phone's last use, its push subscription). */
  changed(): void;
}

const Id = z.string().min(1).max(200);
const CardRef = { id: Id, kind: z.enum(['permission', 'brain']) };
const Empty = z.object({}).strict();
const Text = z.object({ text: z.string().max(100_000) }).strict();

interface Call {
  req: IncomingMessage;
  res: ServerResponse;
}
type Post = (body: unknown, call: Call) => Promise<{ body: unknown; headers?: Record<string, string | string[]> }>;

/** The HTTP handler of one run of the gateway: the gate, the static PWA, the JSON API and the event stream. */
export function createHandler(ctx: ServerContext): { handle(req: IncomingMessage, res: ServerResponse): void; publish(): void; close(): void } {
  const { deps, host, store, sessions, pairing, link } = ctx;
  const now = () => deps.now();
  // behind Tailscale Serve every request comes from 127.0.0.1: the unauthenticated limits are global
  const open = new Rate(20, 0.5, now);
  const perDevice = new Rate(60, 5, now);
  const lockout = new Lockout(now);
  const challenges = new Challenges(now);
  const streams = new Set<{ session: Session; res: ServerResponse; beat: ReturnType<typeof setInterval> }>();
  let publishing: ReturnType<typeof setTimeout> | undefined;

  const device = (id: string): Device | undefined => store.data.devices.find((d) => d.id === id);

  /** With no phone paired at all the app shows how to pair instead of a biometric prompt that cannot work. */
  const signedOut = (): 'login' | 'not_paired' => (store.data.devices.length === 0 ? 'not_paired' : 'login');

  function session(req: IncomingMessage): Session & { device: Device } {
    const s = sessions.use(readCookie(req, SESSION_COOKIE));
    const d = s && device(s.deviceId);
    if (!s || !d) throw new RemoteError(signedOut());
    perDevice.take(d.id);
    return Object.assign(s, { device: d });
  }

  const stateJson = () => JSON.stringify(link.model.state(deps.pcName, link.up, now()));

  function send(res: ServerResponse, chunk: string): void {
    if (res.writableLength > BUFFER_MAX) return void res.destroy();
    res.write(chunk);
  }

  function events(req: IncomingMessage, res: ServerResponse): void {
    const s = session(req);
    if (s.streams.size >= STREAMS_PER_SESSION) throw new RemoteError('rate');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const stream = {
      session: s,
      res,
      beat: setInterval(() => {
        // an idle or expired session ends its stream: watching is not activity
        if (sessions.alive(s)) send(res, ': hb\n\n');
      }, HEARTBEAT_MS),
    };
    const end = () => {
      clearInterval(stream.beat);
      streams.delete(stream);
      s.streams.delete(end);
      res.end();
    };
    s.streams.add(end);
    streams.add(stream);
    res.on('close', end);
    send(res, `event: state\ndata: ${stateJson()}\n\n`);
  }

  function publish(): void {
    if (publishing || streams.size === 0) return;
    publishing = setTimeout(() => {
      publishing = undefined;
      const data = `event: state\ndata: ${stateJson()}\n\n`;
      for (const s of [...streams]) if (sessions.alive(s.session)) send(s.res, data);
    }, 50);
  }

  function findCard(id: string, kind: 'permission' | 'brain') {
    if (!link.up) throw new RemoteError('offline');
    const c = link.model.cards(now()).find((x) => x.id === id && x.kind === kind);
    if (!c) throw new RemoteError('gone');
    return c;
  }

  function liveSession(id: string) {
    if (!link.up) throw new RemoteError('offline');
    const s = link.model.session(id);
    if (!s) throw new RemoteError('gone');
    return s;
  }

  function line(raw: string, max: number): string {
    const t = raw.trim();
    if (t === '') throw new RemoteError('bad_request');
    if (t.length > max) throw new RemoteError('too_long');
    return t;
  }

  /** A good assertion moves the device's counter. */
  async function assert(response: Credential, challenge: string, d: Device): Promise<boolean> {
    const counter = await verifyAssertion(host, response, challenge, d);
    // removed while verifying: nothing goes on
    if (counter === undefined || device(d.id) !== d) return false;
    d.counter = counter;
    d.lastUsedAt = now();
    await store.save();
    ctx.changed();
    return true;
  }

  const posts: Record<string, Post> = {
    '/api/pair/start': async (body) => {
      open.take('pair');
      const { code, name } = z.object({ code: z.string().max(100), name: z.string().max(200) }).strict().parse(body);
      const label = sanitize(name, 40).trim() || 'Celular';
      if (store.data.devices.length >= REMOTE_DEVICES_MAX) throw new RemoteError('locked');
      const challenge = deps.random(32);
      const ticket = pairing.claim(code, label, challenge.toString('base64url'));
      const options = await registrationOptions(host, label, challenge, deps.random(16));
      return { body: { options }, headers: { 'Set-Cookie': cookie(PAIR_COOKIE, ticket, 240) } };
    },
    '/api/pair/finish': async (body, { req }) => {
      open.take('pair');
      const { response } = z.object({ response: Credential }).strict().parse(body);
      const ticket = readCookie(req, PAIR_COOKIE);
      const credential = await verifyRegistration(host, response, pairing.takeChallenge(ticket));
      return { body: { status: 'waiting', check: pairing.registered(ticket, credential) } };
    },
    '/api/login/start': async (body) => {
      open.take('login');
      lockout.check();
      Empty.parse(body);
      const challenge = deps.random(32);
      challenges.add(challenge.toString('base64url'), 'login');
      return { body: { options: await assertionOptions(host, challenge) } };
    },
    '/api/login/finish': async (body) => {
      open.take('login');
      lockout.check();
      const { assertion } = z.object({ assertion: Credential }).strict().parse(body);
      const d = store.data.devices.find((x) => x.credentialId === assertion.id);
      const challenge = challengeOf(assertion);
      const fresh = challenges.take(challenge, 'login');
      if (!d) {
        lockout.fail();
        throw new RemoteError('not_paired');
      }
      if (!fresh || !(await assert(assertion, challenge, d))) {
        lockout.fail();
        throw new RemoteError(fresh ? 'login' : 'expired');
      }
      lockout.reset();
      const s = sessions.create(d.id);
      return { body: { ok: true }, headers: { 'Set-Cookie': cookie(SESSION_COOKIE, s.token, REMOTE_SESSION_TTL_MS / 1000) } };
    },
    '/api/logout': async (body, { req }) => {
      Empty.parse(body);
      const s = sessions.use(readCookie(req, SESSION_COOKIE));
      if (s) sessions.drop(s.token);
      return { body: { ok: true }, headers: { 'Set-Cookie': cookie(SESSION_COOKIE, '', 0) } };
    },
    '/api/say': async (body, { req }) => {
      session(req);
      const text = line(Text.parse(body).text, REMOTE_TEXT_MAX);
      // no origin: the daemon always takes a remote client's words as 'remote'
      const r = (await link.request({ type: 'brain_say', text })) as { notice?: unknown } | null;
      const notice = typeof r?.notice === 'string' ? sanitize(r.notice, 500) : undefined;
      // the daemon's answer that is not part of the conversation ("answer by the button") shows there too
      if (notice !== undefined) link.note(notice, now());
      return { body: { ok: true, ...(notice !== undefined ? { notice } : {}) } };
    },
    '/api/stop': async (body, { req }) => {
      session(req);
      Empty.parse(body);
      await link.request({ type: 'brain_stop' });
      return { body: { ok: true } };
    },
    '/api/session/stop': async (body, { req }) => {
      session(req);
      const { id } = z.object({ id: Id }).strict().parse(body);
      await link.request({ type: 'stop_session', sessionId: liveSession(id).id });
      return { body: { ok: true } };
    },
    '/api/session/send': async (body, { req }) => {
      session(req);
      const { id, text } = z.object({ id: Id, text: z.string().max(100_000) }).strict().parse(body);
      const t = line(text, REMOTE_TEXT_MAX);
      // one line of plain text: a control or invisible character is refused, never silently changed
      if (sanitize(t) !== t) throw new RemoteError('bad_request');
      const s = liveSession(id);
      if (!link.model.canWrite(s)) throw new RemoteError('pc_only');
      await link.request({ type: 'send_input', sessionId: s.id, text: t });
      return { body: { ok: true } };
    },
    '/api/task': async (body, { req }) => {
      session(req);
      const { title } = z.object({ title: z.string().max(100_000) }).strict().parse(body);
      await link.request({ type: 'create_task', title: sanitize(line(title, 300)) });
      return { body: { ok: true } };
    },
    '/api/card/deny': async (body, { req }) => {
      session(req);
      const { id, kind } = z.object(CardRef).strict().parse(body);
      findCard(id, kind);
      await link.request(kind === 'permission' ? { type: 'answer_permission_card', requestId: id, decision: 'deny' } : { type: 'brain_confirm', requestId: id, approve: false });
      return { body: { ok: true } };
    },
    '/api/card/approve/start': async (body, { req }) => {
      const s = session(req);
      const { id, kind } = z.object(CardRef).strict().parse(body);
      const c = findCard(id, kind);
      if (!c.canApprove) throw new RemoteError('pc_only');
      const challenge = deps.random(32);
      challenges.add(challenge.toString('base64url'), `card:${s.device.id}:${cardHash(c)}`);
      return { body: { options: await assertionOptions(host, challenge, s.device.credentialId) } };
    },
    '/api/card/approve/finish': async (body, { req }) => {
      const s = session(req);
      const { id, kind, assertion } = z.object({ ...CardRef, assertion: Credential }).strict().parse(body);
      const challenge = challengeOf(assertion);
      const c = findCard(id, kind);
      // the challenge was made for this device, this card and this text
      if (!challenges.take(challenge, `card:${s.device.id}:${cardHash(c)}`)) throw new RemoteError('expired');
      if (!(await assert(assertion, challenge, s.device))) throw new RemoteError('login');
      // the card, the switch and the text as they are now
      const after = findCard(id, kind);
      if (cardHash(after) !== cardHash(c)) throw new RemoteError('expired');
      if (!after.canApprove) throw new RemoteError('pc_only');
      await link.request(kind === 'permission' ? { type: 'answer_permission_card', requestId: id, decision: 'once' } : { type: 'brain_confirm', requestId: id, approve: true });
      return { body: { ok: true } };
    },
    '/api/push/subscribe': async (body, { req }) => {
      const s = session(req);
      const sub = PushSubscriptionBody.parse(body);
      s.device.push = { endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth };
      await store.save();
      ctx.changed();
      return { body: { ok: true } };
    },
    '/api/push/unsubscribe': async (body, { req }) => {
      const s = session(req);
      z.object({ endpoint: z.string().max(1024).optional() }).strict().parse(body);
      delete s.device.push;
      await store.save();
      ctx.changed();
      return { body: { ok: true } };
    },
    '/api/push/test': async (body, { req }) => {
      const s = session(req);
      Empty.parse(body);
      await ctx.pusher.send('test', s.device.id);
      return { body: { ok: true } };
    },
  };

  const gets: Record<string, (call: Call) => void> = {
    '/api/me': ({ req, res }) => {
      const s = sessions.use(readCookie(req, SESSION_COOKIE));
      const d = s && device(s.deviceId);
      if (!d) throw new RemoteError(signedOut());
      sendJson(res, 200, { device: d.name, pc: sanitize(deps.pcName, 80) });
    },
    '/api/pair/status': ({ req, res }) => sendJson(res, 200, pairing.status(readCookie(req, PAIR_COOKIE))),
    '/api/state': ({ req, res }) => {
      session(req);
      sendJson(res, 200, link.model.state(deps.pcName, link.up, now()));
    },
    '/api/events': ({ req, res }) => events(req, res),
    '/api/push/key': ({ req, res }) => {
      session(req);
      sendJson(res, 200, { key: store.data.vapid?.publicKey ?? '' });
    },
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    gate(req, host, ctx.port);
    const url = (req.url ?? '').split('?')[0]!;
    if (req.method === 'POST') {
      const post = Object.hasOwn(posts, url) ? posts[url] : undefined;
      if (!post) throw new RemoteError('gone');
      const out = await post(await readBody(req), { req, res });
      return sendJson(res, 200, out.body, out.headers);
    }
    if (url === '/healthz') return void res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('ok');
    const get = Object.hasOwn(gets, url) ? gets[url] : undefined;
    if (get) return get({ req, res });
    const file = ctx.files.get(url);
    if (!file) throw new RemoteError('gone');
    res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.body.length, 'Cache-Control': file.cache });
    res.end(req.method === 'HEAD' ? undefined : file.body);
  }

  return {
    handle(req, res) {
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      route(req, res).catch((err: unknown) => {
        const e = err instanceof RemoteError ? err : err instanceof z.ZodError ? new RemoteError('bad_request') : undefined;
        // the error's class only: never a text of the request
        if (!e) deps.log('remote: request failed', { error: err instanceof Error ? err.name : 'unknown' });
        sendJson(res, e?.status ?? 500, { error: e?.code ?? 'bad_request', ...(e?.detail !== undefined ? { message: e.detail } : {}) }, { Connection: 'close' });
      });
    },
    publish,
    close() {
      if (publishing) clearTimeout(publishing);
      for (const s of [...streams]) s.res.destroy();
    },
  };
}
