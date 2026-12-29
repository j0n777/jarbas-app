import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HOOK_REQ_KEY_LABEL, HOOK_RESP_KEY_LABEL } from '@jarbas/protocol';

const hmac = (key: Buffer | string, data: string | Buffer) => createHmac('sha256', key).update(data).digest();
/** Recent nonces kept per session to refuse replays (oldest forgotten first). */
const MAX_NONCES = 1024;

interface SessionKeys {
  kReq: Buffer;
  kResp: Buffer;
  nonces: Set<string>;
}

/**
 * Per-session hook credentials (256-bit tokens). The token itself is never stored nor sent by the hook:
 * only the derived request/response keys are kept (see the wire protocol in @jarbas/protocol hooks.ts).
 * A credential only authorizes the hook routes of the session it was issued for, until revoked.
 */
export class HookRegistry {
  private readonly sessions = new Map<string, SessionKeys>();

  /** Issues a fresh token for the session, replacing any previous one. */
  issue(sessionId: string): string {
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(sessionId, { kReq: hmac(token, HOOK_REQ_KEY_LABEL), kResp: hmac(token, HOOK_RESP_KEY_LABEL), nonces: new Set() });
    return token;
  }

  /** Whether the session currently holds a hook credential (cheap pre-check before reading a body). */
  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** True if `token` is the session's current token (constant-time on the derived key). */
  verify(sessionId: string, token: string): boolean {
    const keys = this.sessions.get(sessionId);
    const given = hmac(token, HOOK_REQ_KEY_LABEL);
    const ok = timingSafeEqual(given, keys?.kReq ?? Buffer.alloc(given.length));
    return keys !== undefined && ok;
  }

  /**
   * Checks `auth` = hex HMAC(kReq, nonce + '\n' + body) in constant time and consumes the nonce.
   * A nonce is only remembered once the request authenticated, so forgeries cannot evict real ones.
   */
  verifyRequest(sessionId: string, nonce: string, body: Buffer, auth: string): boolean {
    const keys = this.sessions.get(sessionId);
    if (!keys || !/^[0-9a-f]{64}$/.test(auth)) return false;
    const want = hmac(keys.kReq, Buffer.concat([Buffer.from(`${nonce}\n`, 'utf8'), body]));
    if (!timingSafeEqual(want, Buffer.from(auth, 'hex'))) return false;
    if (keys.nonces.has(nonce)) return false;
    keys.nonces.add(nonce);
    if (keys.nonces.size > MAX_NONCES) {
      const oldest = keys.nonces.values().next().value;
      if (oldest !== undefined) keys.nonces.delete(oldest);
    }
    return true;
  }

  /** hex HMAC(kResp, nonce + '\n' + body), or undefined once the session was revoked. */
  signReply(sessionId: string, nonce: string, body: string): string | undefined {
    const keys = this.sessions.get(sessionId);
    return keys && hmac(keys.kResp, `${nonce}\n${body}`).toString('hex');
  }

  revoke(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

/** Where the hook routes are served; known only once the server listens. */
export interface HookEndpoint {
  url(): string;
}

export interface SettableHookEndpoint extends HookEndpoint {
  set(url: string): void;
}

/** `url()` is '' until `set()`; a hook reading '' fails safe ("ask"). */
export function createHookEndpoint(): SettableHookEndpoint {
  let current = '';
  return {
    url: () => current,
    set: (url) => {
      current = url;
    },
  };
}
