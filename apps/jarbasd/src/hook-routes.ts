import type http from 'node:http';
import type { SessionManager } from '@jarbas/core';
import {
  HOOK_AUTH_HEADER,
  HOOK_MAC_HEADER,
  HOOK_NONCE_HEADER,
  HOOK_SESSION_HEADER,
  type HookDecision,
  type HookPayload,
  HookRequest,
} from '@jarbas/protocol';
import type { HookRegistry } from './hook-registry';

/** Claude Code hook payloads are small; tool outputs are never forwarded (see jarbas-hook.mjs). */
export const MAX_HOOK_BODY = 256 * 1024;
/** Past this, an oversized body is no longer drained politely: the socket is destroyed. */
export const MAX_DRAIN_BYTES = 16 * 1024 * 1024;
export const BODY_TIMEOUT_MS = 10_000;
const MAX_REASON = 2000;

const ROUTES = {
  '/v1/hooks/pre-tool-use': 'PreToolUse',
  '/v1/hooks/permission-request': 'PermissionRequest',
  '/v1/hooks/post-tool-use': 'PostToolUse',
  '/v1/hooks/post-tool-use-failure': 'PostToolUseFailure',
  '/v1/hooks/post-tool-batch': 'PostToolBatch',
  '/v1/hooks/stop': 'Stop',
  '/v1/hooks/user-prompt-submit': 'UserPromptSubmit',
} as const satisfies Record<string, HookPayload['hook_event_name']>;
type HookEvent = (typeof ROUTES)[keyof typeof ROUTES];

type HookLogger = (msg: string, extra?: Record<string, unknown>) => void;

export interface HookRouteContext {
  manager: SessionManager;
  hooks: HookRegistry;
  /** `127.0.0.1:<port>`: anything else is refused (DNS rebinding). */
  expectedHost(): string;
  log: HookLogger;
  /** Default 10 s. */
  bodyTimeoutMs?: number;
}

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const NONCE = /^[0-9a-f]{32}$/;
const MAC = /^[0-9a-f]{64}$/;

/** `text` is the exact JSON sent; `mac` (when given) was computed over it. */
function reply(res: http.ServerResponse, status: number, body: unknown, opts: { close?: boolean; text?: string; mac?: string } = {}): void {
  if (res.headersSent) return;
  const text = opts.text ?? JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(opts.mac !== undefined ? { [HOOK_MAC_HEADER]: opts.mac } : {}),
    ...(opts.close ? { connection: 'close' } : {}),
  });
  res.end(text);
}

export type BodyResult = Buffer | 'too_large' | 'timeout';

/**
 * Reads the whole body; an oversized one is drained (discarded) before `too_large` is reported. Past
 * MAX_DRAIN_BYTES the request is destroyed and the promise rejects.
 */
export function readBody(req: http.IncomingMessage, limit: number, timeoutMs: number): Promise<BodyResult> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => resolve('timeout'), timeoutMs);
    timer.unref();
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_DRAIN_BYTES) {
        clearTimeout(timer);
        req.destroy();
        reject(new Error('body far over the limit'));
        return;
      }
      if (size > limit) chunks.length = 0;
      else chunks.push(chunk);
    });
    req.on('end', () => {
      clearTimeout(timer);
      resolve(size > limit ? 'too_large' : Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * `POST /v1/hooks/{pre-tool-use,permission-request,post-tool-use,post-tool-use-failure,post-tool-batch,stop,user-prompt-submit}`. Requests are
 * authenticated with the session's derived request key (`x-jarbas-auth` over nonce + body, see
 * @jarbas/protocol hooks.ts); the body is only read once `x-jarbas-session` names a session holding a hook
 * credential, and must name that same session. Successful replies carry `x-jarbas-mac` (response key over
 * nonce + reply), so a port squatter cannot forge a decision. Returns false for any other path.
 */
export function handleHookRequest(req: http.IncomingMessage, res: http.ServerResponse, ctx: HookRouteContext): boolean {
  const event = Object.hasOwn(ROUTES, req.url ?? '') ? ROUTES[req.url as keyof typeof ROUTES] : undefined;
  if (!event) return false;
  void serve(event, req, res, ctx).catch((err: unknown) => {
    ctx.log('hook request failed', { event, error: err instanceof Error ? err.message : String(err) });
    reply(res, 500, { error: 'internal error' }, { close: true });
  });
  return true;
}

async function serve(event: HookEvent, req: http.IncomingMessage, res: http.ServerResponse, ctx: HookRouteContext): Promise<void> {
  const reject = (status: number, why: string, drain = true) => {
    ctx.log('hook request rejected', { event, why }); // never log the token or the payload
    if (drain) req.resume(); // discard whatever is left of the body
    reply(res, status, { error: why }, { close: true });
  };
  if (req.method !== 'POST') return reject(405, 'method not allowed');
  // Browsers always send Origin; Claude Code's hook (node fetch) never does.
  if (req.headers.origin !== undefined) return reject(403, 'origin header present');
  if (req.headers.host !== ctx.expectedHost()) return reject(403, 'unexpected host');
  const headerSession = req.headers[HOOK_SESSION_HEADER];
  const nonce = req.headers[HOOK_NONCE_HEADER];
  const auth = req.headers[HOOK_AUTH_HEADER];
  if (
    typeof headerSession !== 'string' || !SAFE_SESSION_ID.test(headerSession) ||
    typeof nonce !== 'string' || !NONCE.test(nonce) ||
    typeof auth !== 'string' || !MAC.test(auth)
  ) {
    return reject(401, 'missing credentials');
  }
  // Nothing is read from the body unless the named session holds a hook credential.
  if (!ctx.hooks.has(headerSession)) return reject(401, 'unknown hook session');
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_DRAIN_BYTES) {
    reply(res, 413, { error: 'body too large' }, { close: true });
    req.destroy();
    return;
  }

  const body = await readBody(req, MAX_HOOK_BODY, ctx.bodyTimeoutMs ?? BODY_TIMEOUT_MS);
  if (body === 'timeout') {
    reject(408, 'body read timed out', false);
    res.once('finish', () => req.socket.destroy());
    return;
  }
  if (body === 'too_large') return reject(413, 'body too large');
  // Also covers revocation while the body was arriving, and replayed nonces.
  if (!ctx.hooks.verifyRequest(headerSession, nonce, body, auth)) return reject(401, 'bad signature');
  let raw: unknown;
  try {
    raw = JSON.parse(body.toString('utf8'));
  } catch {
    return reject(400, 'invalid json');
  }
  const parsed = HookRequest.safeParse(raw);
  if (!parsed.success) return reject(400, 'invalid hook request');
  const { sessionId, payload } = parsed.data;
  if (sessionId !== headerSession) return reject(400, 'session does not match credentials');
  if (payload.hook_event_name !== event) return reject(400, 'hook event does not match route');

  let result: unknown = { ok: true };
  if (payload.hook_event_name === 'Stop') ctx.manager.hookStop(sessionId, payload);
  else if (payload.hook_event_name === 'UserPromptSubmit') ctx.manager.hookUserPromptSubmit(sessionId, payload);
  else if (payload.hook_event_name === 'PostToolBatch') ctx.manager.hookPostToolBatch(sessionId, payload);
  else if (payload.hook_event_name === 'PostToolUse') ctx.manager.hookPostToolUse(sessionId, payload);
  else if (payload.hook_event_name === 'PostToolUseFailure') ctx.manager.hookPostToolUseFailure(sessionId, payload);
  else {
    // The answer may wait for a click (a permission card). If the hook process goes away meanwhile, the card is cancelled.
    const gone = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) gone.abort();
    };
    res.once('close', onClose);
    const r =
      payload.hook_event_name === 'PermissionRequest'
        ? await ctx.manager.hookPermissionRequest(sessionId, payload, gone.signal)
        : await ctx.manager.hookPreToolUse(sessionId, payload, gone.signal);
    res.off('close', onClose);
    result = { decision: r.decision, reason: r.reason.slice(0, MAX_REASON) } satisfies HookDecision;
  }
  const text = JSON.stringify(result);
  const mac = ctx.hooks.signReply(sessionId, nonce, text);
  if (mac === undefined) return reject(401, 'credential revoked');
  reply(res, 200, result, { text, mac });
}
