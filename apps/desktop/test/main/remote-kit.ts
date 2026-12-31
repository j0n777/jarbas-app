import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type IncomingHttpHeaders, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ClientRequest, JarbasClientOptions } from '@jarbas/client';
import type { ServerMessage } from '@jarbas/protocol';
import { RemoteGateway } from '../../src/main/remote/gateway';
import type { ExecResult, GatewayDeps, PushTarget } from '../../src/main/remote/types';

/* A fake PC around the real gateway: real HTTP on loopback, a software passkey, a fake daemon and a fake tailscale. */
export const HOST = 'pc.rede-teste.ts.net';
export const ORIGIN = `https://${HOST}`;
export const REMOTE_TOKEN = 'r'.repeat(43);

const b64 = (b: Buffer) => b.toString('base64url');
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest();

/** Just the CBOR a passkey registration needs: maps, byte strings, text and small integers. */
function cbor(v: unknown): Buffer {
  const head = (major: number, n: number) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]));
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  const entries = v instanceof Map ? [...v] : Object.entries(v as object);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

export class Passkey {
  readonly id = randomBytes(16);
  readonly #keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  counter = 0;

  #authData(flags: number, rpId: string, tail = Buffer.alloc(0)): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), counter, tail]);
  }

  register(challenge: string, o: { origin?: string; rpId?: string; uv?: boolean } = {}) {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin: o.origin ?? ORIGIN, crossOrigin: false }));
    const jwk = this.#keys.publicKey.export({ format: 'jwk' });
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]));
    const length = Buffer.from([0, this.id.length]);
    const authData = this.#authData(o.uv === false ? 0x41 : 0x45, o.rpId ?? HOST, Buffer.concat([Buffer.alloc(16), length, this.id, cose]));
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: 'public-key',
      clientExtensionResults: {},
      response: { clientDataJSON: b64(clientData), attestationObject: b64(cbor({ fmt: 'none', attStmt: {}, authData })), transports: ['internal'] },
    };
  }

  assert(challenge: string, o: { origin?: string; rpId?: string; uv?: boolean } = {}) {
    this.counter++;
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: o.origin ?? ORIGIN, crossOrigin: false }));
    const authData = this.#authData(o.uv === false ? 0x01 : 0x05, o.rpId ?? HOST);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.#keys.privateKey);
    return {
      id: b64(this.id),
      rawId: b64(this.id),
      type: 'public-key',
      clientExtensionResults: {},
      response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature) },
    };
  }
}

export class FakeDaemon {
  requests: ClientRequest[] = [];
  opts: JarbasClientOptions[] = [];
  lists: Record<string, unknown> = {
    list_sessions: [],
    list_tasks: [],
    list_permission_cards: [],
    list_brain_requests: [],
    list_messages: { messages: [], conversations: [], current: null, hasMore: false },
  };
  fail: ((req: ClientRequest) => string | undefined) | undefined;
  closed = 0;

  create = (opts: JarbasClientOptions) => {
    this.opts.push(opts);
    return {
      connect: async () => {},
      request: async (req: ClientRequest) => {
        this.requests.push(req);
        const error = this.fail?.(req);
        if (error !== undefined) throw new Error(error);
        return this.lists[req.type] ?? null;
      },
      close: () => void this.closed++,
    };
  };
  push(msg: ServerMessage): void {
    this.opts.at(-1)!.onPush(msg);
  }
  /** What the gateway asked beyond listing. */
  get actions(): ClientRequest[] {
    return this.requests.filter((r) => !r.type.startsWith('list_'));
  }
}

export class FakeTailscale {
  calls: string[][] = [];
  backend = 'Running';
  serveConfig: unknown = {};
  serveCode = 0;
  exec = async (_file: string, args: readonly string[]): Promise<ExecResult> => {
    this.calls.push([...args]);
    const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'status') return ok(JSON.stringify({ BackendState: this.backend, Self: { DNSName: `${HOST}.` }, CertDomains: [HOST] }));
    if (args[1] === 'status') return ok(typeof this.serveConfig === 'string' ? this.serveConfig : JSON.stringify(this.serveConfig));
    if (args.at(-1) === 'off') this.serveConfig = {};
    else if (this.serveCode === 0) this.serveConfig = { TCP: { '443': { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: args.at(-1) } } } } };
    return { code: this.serveCode, stdout: '', stderr: '' };
  };
  /** The commands that change something. */
  get changes(): string[] {
    return this.calls.filter((a) => !a.includes('status')).map((a) => a.join(' '));
  }
}

export interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: any;
}

export function http(port: number, method: string, url: string, headers: Record<string, string>, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path: url, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode!, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

export class Phone {
  readonly key = new Passkey();
  cookies = new Map<string, string>();
  constructor(readonly pc: Pc) {}

  get cookie(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async send(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const r = await http(
      this.pc.gateway.port!,
      method,
      url,
      {
        host: HOST,
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(method === 'POST' ? { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    );
    for (const c of r.headers['set-cookie'] ?? []) {
      const [pair] = c.split(';');
      const at = pair!.indexOf('=');
      const value = pair!.slice(at + 1);
      if (value) this.cookies.set(pair!.slice(0, at), value);
      else this.cookies.delete(pair!.slice(0, at));
    }
    return r;
  }
  get = (url: string, headers?: Record<string, string>) => this.send('GET', url, undefined, headers);
  post = (url: string, body: unknown = {}, headers?: Record<string, string>) => this.send('POST', url, body, headers);

  /** Claims the code and registers the passkey; the PC still has to allow it. */
  async register(code: string, name = 'Meu celular'): Promise<Reply> {
    const start = await this.post('/api/pair/start', { code, name });
    if (start.status !== 200) return start;
    return this.post('/api/pair/finish', { response: this.key.register(start.json.options.challenge) });
  }

  async login(): Promise<Reply> {
    const start = await this.post('/api/login/start');
    if (start.status !== 200) return start;
    return this.post('/api/login/finish', { assertion: this.key.assert(start.json.options.challenge) });
  }

  async approve(id: string, kind: 'permission' | 'brain' = 'permission'): Promise<Reply> {
    const start = await this.post('/api/card/approve/start', { id, kind });
    if (start.status !== 200) return start;
    return this.post('/api/card/approve/finish', { id, kind, assertion: this.key.assert(start.json.options.challenge) });
  }
}

export class Pc {
  readonly dir = mkdtempSync(path.join(os.tmpdir(), 'jarbas-remote-'));
  readonly staticDir = path.join(this.dir, 'mobile');
  readonly daemon = new FakeDaemon();
  readonly tailscale = new FakeTailscale();
  pushes: { target: PushTarget; payload: string }[] = [];
  pushError: number | undefined;
  clock = 1_800_000_000_000;
  risk = false;
  accessClosed = 0;
  logs: string[] = [];
  changes = 0;
  gateway: RemoteGateway;
  deps: GatewayDeps;

  constructor(over: Partial<GatewayDeps> = {}) {
    mkdirSync(path.join(this.staticDir, 'assets'), { recursive: true });
    writeFileSync(path.join(this.staticDir, 'index.html'), '<!doctype html><title>app</title>');
    writeFileSync(path.join(this.staticDir, 'assets', 'app-1.js'), 'export {}');
    writeFileSync(path.join(this.dir, 'secret.txt'), 'TOP-SECRET');
    this.deps = {
      dataFile: path.join(this.dir, 'remote.json'),
      staticDir: this.staticDir,
      // reversible and visibly not plaintext
      crypto: { isAvailable: () => true, encrypt: (t) => Buffer.from(t).map((b) => b ^ 0x5a) as Buffer, decrypt: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString() },
      access: {
        open: async () => ({ port: 1, token: REMOTE_TOKEN }),
        close: async () => void this.accessClosed++,
        risk: async () => this.risk,
        setRisk: async (on) => (this.risk = on),
      },
      createClient: this.daemon.create,
      tailscaleExe: () => 'tailscale.exe',
      exec: this.tailscale.exec,
      sendPush: async (target, payload) => {
        if (this.pushError !== undefined) throw Object.assign(new Error('push'), { statusCode: this.pushError });
        this.pushes.push({ target, payload });
      },
      generateVapid: () => ({ publicKey: 'vapid-public', privateKey: 'vapid-private' }),
      qr: async (text) => `data:test,${text}`,
      now: () => this.clock,
      random: (n) => randomBytes(n),
      pcName: 'PC de teste',
      log: (m, x) => void this.logs.push(`${m} ${JSON.stringify(x)}`),
      onChange: () => void this.changes++,
      ports: [0],
      ...over,
    };
    this.gateway = new RemoteGateway(this.deps);
  }

  async on(): Promise<this> {
    await this.gateway.handle({ type: 'remote_enable' });
    return this;
  }

  /** The click on "Parear um celular"; returns the code the QR carries. */
  async code(): Promise<string> {
    await this.gateway.handle({ type: 'remote_pair_start' });
    const p = this.gateway.view().pairing;
    if (p?.step !== 'qr') throw new Error('no QR');
    return p.qr.split('#p=')[1]!;
  }

  /** The click on "Permitir" for the phone on screen. */
  async allow(): Promise<void> {
    const p = this.gateway.view().pairing;
    if (p?.step !== 'confirm') throw new Error('nothing to allow');
    await this.gateway.handle({ type: 'remote_pair_decide', allow: true, check: p.check });
  }

  async paired(): Promise<Phone> {
    const phone = new Phone(this);
    await phone.register(await this.code());
    await this.allow();
    return phone;
  }

  async loggedIn(): Promise<Phone> {
    const phone = await this.paired();
    const r = await phone.login();
    if (r.status !== 200) throw new Error(`login ${r.status} ${r.text}`);
    return phone;
  }

  async done(): Promise<void> {
    await this.gateway.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export const tick = (ms = 250) => new Promise((r) => setTimeout(r, ms));

const base = { number: 1, sessionId: 's1', tool: 'Bash', summary: 'pnpm build', style: 'balanced' as const, createdAt: 1, expiresAt: 9_000_000_000_000 };
export const permissionCard = (over: Record<string, unknown> = {}) => ({ id: 'c1', ...base, phone: { mayApprove: true, body: 'pnpm build', truncated: false }, ...over });
export const session = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  nodeId: 'n',
  role: 'worker' as const,
  kind: 'claude' as const,
  preset: 'claude',
  projectRoot: 'C:\\work\\proj',
  title: 'Sessão um',
  initialPrompt: 'PROMPT-PRIVADO',
  status: 'running' as const,
  createdAt: 1,
  updatedAt: 2,
  ...over,
});
