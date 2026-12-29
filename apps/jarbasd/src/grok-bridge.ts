import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { isPrivateIpLiteral } from '@jarbas/brain';
import { redact, safeCut, stripControl } from '@jarbas/core';

/*
 * Grok Bot bridge: ONE message to a routine through its Webhook trigger (https://docs.grok.com/grok-bot/routine-triggers),
 * and an optional loopback listener for the answer. The webhook returns no answer and has no native callback: the body
 * carries a per-request `callback_url` that the routine's instruction may tell the Bot to POST its result to, through the
 * user's own tunnel. The routine URL and key are the user's; the key is read from memory at each send and never kept,
 * logged or put in an error. Answers are untrusted external text, held in memory only.
 */

export type GrokCode =
  | 'not_configured'
  | 'disabled'
  | 'no_key'
  | 'invalid_url'
  | 'invalid_input'
  | 'network'
  | 'timeout'
  | 'key_rejected'
  | 'routine_disabled'
  | 'rate_limited'
  | 'rejected'
  | 'busy';

/** Fixed PT-BR reasons: never a URL, a key, a response body or a message text. */
export const GROK_REASON: Readonly<Record<GrokCode, string>> = {
  not_configured: 'o Grok Bot não está configurado',
  disabled: 'a ponte com o Grok Bot está desligada',
  no_key: 'falta a chave da rotina do Grok Bot',
  invalid_url: 'o endereço da rotina do Grok Bot não é válido',
  invalid_input: 'o texto para o Grok Bot está vazio ou é longo demais',
  network: 'não consegui falar com o Grok Bot; confira no chat do Bot se a execução começou antes de mandar de novo',
  timeout: 'o Grok Bot não confirmou a tempo; confira no chat do Bot se a execução começou antes de mandar de novo',
  key_rejected: 'o Grok Bot recusou a chave da rotina',
  routine_disabled: 'a rotina do Grok Bot está desligada',
  rate_limited: 'o limite de execuções do Grok Bot foi atingido; tente mais tarde',
  rejected: 'o Grok Bot recusou o pedido e nenhuma execução começou',
  busy: 'a porta do retorno do Grok Bot já está em uso ou não pôde ser aberta',
};

export class GrokError extends Error {
  constructor(readonly code: GrokCode) {
    super(GROK_REASON[code]);
    this.name = 'GrokError';
  }
}

export const GROK_TEXT_MAX = 4000;
export const GROK_REPLY_MAX = 8000;
const URL_MAX = 500;
const SEND_TIMEOUT_MS = 20_000;
const ENTRY_TTL_MS = 24 * 60 * 60_000;
const ENTRIES_MAX = 50;
const BODY_MAX_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const CALLBACK_PATH = /^\/grok\/callback\/([0-9a-f]{32})\/([0-9a-f]{32})$/;

export type GrokUrlCheck = { ok: true; url: string; host: string } | { ok: false };

function publicHttps(raw: string): URL | undefined {
  if (typeof raw !== 'string' || raw.length > URL_MAX) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '') return undefined;
  const name = u.hostname.replace(/\.+$/, '');
  if (name === '' || name === 'localhost' || name.endsWith('.localhost') || isPrivateIpLiteral(name)) return undefined;
  return u;
}

/** https to a public host, no credentials. A NAME that resolves to a private address is not covered (no DNS pinning). */
export function validateWebhookUrl(url: string): GrokUrlCheck {
  const u = publicHttps(url);
  if (!u) return { ok: false };
  u.hash = '';
  return { ok: true, url: u.href, host: u.host };
}

/** Same rules as the webhook, plus no query and no fragment; the result has no trailing slash. */
export function validateCallbackBase(url: string): GrokUrlCheck {
  const u = publicHttps(url);
  if (!u || /[?#]/.test(url)) return { ok: false };
  return { ok: true, url: u.origin + u.pathname.replace(/\/+$/, ''), host: u.host };
}

export interface GrokConfig {
  enabled: boolean;
  webhookUrl?: string;
  callbackPort?: number;
  callbackBase?: string;
}

export type GrokFetch = (
  url: string,
  init: { method: 'POST'; redirect: 'manual'; signal: AbortSignal; headers: Record<string, string>; body: string },
) => Promise<Response>;

export interface GrokBridgeOptions {
  /** Read on every call. */
  config(): GrokConfig;
  /** The routine key, from memory. */
  key(): string | undefined;
  /** Tests: a fake. Default: the global fetch (looked up at each call). */
  fetch?: GrokFetch;
  now?: () => number;
  /** 128 bits as 32 lowercase hex characters (request ids and callback tokens). */
  randomId?: () => string;
  onReply?(e: { requestId: string; chars: number }): void;
}

export interface GrokStatus {
  configured: boolean;
  enabled: boolean;
  /** Host only: the path may identify the routine. */
  host?: string;
  hasKey: boolean;
  callback: { listening: boolean; port?: number; hasPublicBase: boolean };
}

export interface GrokReply {
  requestId: string;
  sentAt: number;
  status: 'waiting' | 'answered' | 'expired';
  chars?: number;
}

export interface GrokBridge {
  status(): GrokStatus;
  /** `callback` tells whether a callback_url went in the body. Throws GrokError. */
  send(text: string, o?: { signal?: AbortSignal }): Promise<{ requestId: string; callback: boolean }>;
  /** Listens on 127.0.0.1:<callbackPort>; false when no valid port is configured. Throws GrokError('busy'). */
  startCallback(): Promise<boolean>;
  stopCallback(): Promise<void>;
  /** Metadata only, oldest first. */
  replies(): GrokReply[];
  /** The answer text: untrusted external text, the caller wraps it. */
  read(requestId: string): string | undefined;
  dispose(): Promise<void>;
}

interface Entry {
  sentAt: number;
  token: Buffer;
  /** The POST was accepted (before that the entry only lets a very fast answer in). */
  sent: boolean;
  text?: string;
}

const validPort = (p: number | undefined): p is number => p !== undefined && Number.isInteger(p) && p >= 1024 && p <= 65535;

export function createGrokBridge(o: GrokBridgeOptions): GrokBridge {
  const now = o.now ?? Date.now;
  const randomId = o.randomId ?? (() => randomBytes(16).toString('hex'));
  const entries = new Map<string, Entry>();
  let server: http.Server | undefined;
  let disposed = false;
  /** Serialises start/stop. */
  let queue: Promise<unknown> = Promise.resolve();

  const expired = (e: Entry): boolean => now() - e.sentAt >= ENTRY_TTL_MS;
  /** Expired entries stay listed, but their answer is dropped. */
  const sweep = (e: Entry): Entry => {
    if (expired(e)) delete e.text;
    return e;
  };

  const listeningPort = (): number | undefined => {
    const a = server?.listening ? server.address() : null;
    return a !== null && typeof a === 'object' ? a.port : undefined;
  };

  const reply = (res: http.ServerResponse, status: number): void => {
    res.writeHead(status, { 'Content-Length': '0', Connection: 'close' });
    res.end();
  };

  /** The entry this path may still answer, or undefined (unknown, wrong token, used, expired: all alike). */
  const open = (requestId: string, token: string): Entry | undefined => {
    const e = entries.get(requestId);
    const given = Buffer.from(token);
    const want = e?.token ?? Buffer.alloc(given.length);
    const same = want.length === given.length && timingSafeEqual(want, given);
    return e && same && e.text === undefined && !expired(e) ? e : undefined;
  };

  const handle = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    req.on('error', () => {});
    const m = req.method === 'POST' ? CALLBACK_PATH.exec(req.url ?? '') : null;
    if (!m || !open(m[1]!, m[2]!)) {
      req.resume();
      reply(res, 404);
      return;
    }
    const [, requestId, token] = m as unknown as [string, string, string];
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json' && type !== 'text/plain') {
      req.resume();
      reply(res, 415);
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let over = false;
    const tooBig = (): void => {
      over = true;
      chunks.length = 0;
      reply(res, 413);
    };
    if (Number(req.headers['content-length']) > BODY_MAX_BYTES) tooBig();
    req.on('data', (b: Buffer) => {
      if (over) return; // drained and dropped; requestTimeout bounds it
      bytes += b.length;
      if (bytes > BODY_MAX_BYTES) tooBig();
      else chunks.push(b);
    });
    req.on('end', () => {
      if (over) return;
      let raw: unknown = Buffer.concat(chunks).toString('utf8');
      if (type === 'application/json') {
        try {
          raw = (JSON.parse(raw as string) as { text?: unknown } | null)?.text;
        } catch {
          raw = undefined;
        }
      }
      const text = typeof raw === 'string' ? safeCut(redact(stripControl(raw)).trim(), GROK_REPLY_MAX) : '';
      if (text === '') return reply(res, 400);
      const entry = open(requestId, token); // again: another request may have used the token meanwhile
      if (!entry) return reply(res, 404);
      entry.text = text;
      reply(res, 200);
      try {
        o.onReply?.({ requestId, chars: text.length });
      } catch {
        // a listener's failure is not the Bot's problem
      }
    });
  };

  const close = async (): Promise<void> => {
    const s = server;
    server = undefined;
    if (!s) return;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections();
    });
  };

  const start = async (): Promise<boolean> => {
    const port = o.config().callbackPort;
    if (disposed || !validPort(port)) {
      await close();
      return false;
    }
    if (listeningPort() === port) return true;
    await close();
    const s = http.createServer(handle);
    s.requestTimeout = REQUEST_TIMEOUT_MS;
    s.headersTimeout = REQUEST_TIMEOUT_MS;
    s.maxConnections = 16;
    await new Promise<void>((resolve, reject) => {
      s.once('error', () => reject(new GrokError('busy')));
      s.listen(port, '127.0.0.1', () => resolve());
    });
    s.on('error', () => {});
    server = s;
    return true;
  };

  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  /** The public base to advertise: only when this process really listens on the configured port. */
  const publicBase = (c: GrokConfig): string | undefined => {
    if (!validPort(c.callbackPort) || listeningPort() !== c.callbackPort || c.callbackBase === undefined) return undefined;
    const base = validateCallbackBase(c.callbackBase);
    return base.ok ? base.url : undefined;
  };

  return {
    status: () => {
      const c = o.config();
      const hook = c.webhookUrl === undefined ? undefined : validateWebhookUrl(c.webhookUrl);
      const port = listeningPort() ?? (validPort(c.callbackPort) ? c.callbackPort : undefined);
      return {
        configured: hook?.ok === true,
        enabled: c.enabled,
        ...(hook?.ok ? { host: hook.host } : {}),
        hasKey: Boolean(o.key()),
        callback: {
          listening: listeningPort() !== undefined,
          ...(port !== undefined ? { port } : {}),
          hasPublicBase: c.callbackBase !== undefined && validateCallbackBase(c.callbackBase).ok,
        },
      };
    },

    send: async (text, opts = {}) => {
      const c = o.config();
      if (disposed || !c.enabled) throw new GrokError('disabled');
      if (!c.webhookUrl) throw new GrokError('not_configured');
      const hook = validateWebhookUrl(c.webhookUrl);
      if (!hook.ok) throw new GrokError('invalid_url');
      const key = o.key();
      if (!key) throw new GrokError('no_key');
      const message = typeof text === 'string' ? stripControl(text).trim() : '';
      if (message === '' || message.length > GROK_TEXT_MAX) throw new GrokError('invalid_input');
      if (opts.signal?.aborted) throw new GrokError('network');

      const requestId = randomId();
      const token = randomId();
      const base = publicBase(c);
      const entry: Entry = { sentAt: now(), token: Buffer.from(token), sent: false };
      if (base !== undefined) entries.set(requestId, entry); // before the POST: the answer may beat the 200

      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), SEND_TIMEOUT_MS);
      let failure: GrokCode | undefined;
      try {
        const fetcher: GrokFetch = o.fetch ?? ((url, init) => fetch(url, init));
        const res = await fetcher(hook.url, {
          method: 'POST',
          redirect: 'manual',
          signal: opts.signal ? AbortSignal.any([timeout.signal, opts.signal]) : timeout.signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'User-Agent': 'jarbas' },
          body: JSON.stringify({
            request_id: requestId,
            message,
            source: 'jarbas',
            ...(base !== undefined ? { callback_url: `${base}/grok/callback/${requestId}/${token}` } : {}),
          }),
        });
        void res.body?.cancel().catch(() => {}); // nothing in the response is used
        if (res.status === 401 || res.status === 403) failure = 'key_rejected';
        else if (res.status === 400) failure = 'routine_disabled';
        else if (res.status === 429) failure = 'rate_limited';
        else if (res.status !== 200) failure = 'rejected';
      } catch {
        // the cause is dropped on purpose: fetch errors can quote the URL or a header
        failure = timeout.signal.aborted ? 'timeout' : 'network';
      } finally {
        clearTimeout(timer);
      }
      if (failure !== undefined) {
        if (entry.text === undefined) entries.delete(requestId);
        throw new GrokError(failure);
      }
      entry.sent = true;
      entries.delete(requestId); // re-inserted last: insertion order is the drop order
      entries.set(requestId, entry);
      const sent = [...entries].filter(([, e]) => e.sent);
      for (const [id] of sent.slice(0, Math.max(0, sent.length - ENTRIES_MAX))) entries.delete(id);
      return { requestId, callback: base !== undefined };
    },

    startCallback: () => serial(start),
    stopCallback: () => serial(close),

    replies: () =>
      [...entries]
        .filter(([, e]) => e.sent || e.text !== undefined)
        .map(([requestId, e]): GrokReply => {
          sweep(e);
          const status = expired(e) ? 'expired' : e.text !== undefined ? 'answered' : 'waiting';
          return { requestId, sentAt: e.sentAt, status, ...(e.text !== undefined ? { chars: e.text.length } : {}) };
        }),

    read: (requestId) => {
      const e = entries.get(requestId);
      return e ? sweep(e).text : undefined;
    },

    dispose: () => {
      disposed = true;
      entries.clear();
      return serial(close);
    },
  };
}
