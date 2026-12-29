import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { AuditActor } from '@jarbas/core';
import { PAIR_DISABLED, PAIR_LOCKED, type PairConfirmed, type PairStarted } from '@jarbas/protocol';

export { PAIR_DISABLED, PAIR_LOCKED };

export const PAIR_TTL_MS = 2 * 60_000;
export const PAIR_MAX_FAILURES = 5;
/** First lock; each later lock doubles it (5, 10, 20 min). */
export const PAIR_LOCK_MS = 5 * 60_000;
/** The lock that disables pairing until the daemon restarts. */
export const PAIR_LOCKS_BEFORE_DISABLE = 4;
/** Minimum time between two new codes. */
export const PAIR_COOLDOWN_MS = 30_000;
export const PAIR_MAX_CODES_PER_HOUR = 10;
const HOUR_MS = 60 * 60_000;
/** At most one `pair_rate_limited` audit row per minute (a flood must not flood the audit log). */
const RATE_AUDIT_EVERY_MS = 60_000;
/** The same answer for a wrong code, an expired one, a replaced one and no pending code at all. */
export const PAIR_INVALID = 'código inválido ou expirado';
export const PAIR_RATE_LIMITED = 'muitos pedidos de pareamento; tente mais tarde';
export const PAIR_NOTIFY_FAILED = 'não foi possível mostrar a notificação de pareamento';
/** Identifies the pairing toast so it can be withdrawn from the notification history. */
export const PAIR_TAG = 'jarbas-pair';
export const PAIR_GROUP = 'jarbas';
/** Shown (OS notification) whenever a client is paired: the only signal of a read → control escalation. */
export const PAIRED_ALERT = 'Um cliente foi pareado com o Jarbas agora. Se não foi você, feche o Jarbas e reinicie.';
export const PAIRED_TAG = 'jarbas-paired';
/** The alert stays in the notification history for a day. */
const PAIRED_ALERT_MS = 24 * 60 * 60_000;
/** Paired credentials kept at once; the oldest is forgotten first. */
const MAX_PAIRED_TOKENS = 32;

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/**
 * Control credentials issued by pairing (in addition to the daemon's own control token). Only their SHA-256
 * digests are kept, in memory: they die with the process and are never written anywhere. They cannot be revoked
 * individually: they stay valid until the daemon restarts (or until 32 newer ones push them out).
 */
export class ControlTokens {
  #digests: Buffer[] = [];

  /** Issues a fresh 256-bit control token. */
  issue(): string {
    const token = randomBytes(32).toString('base64url');
    this.#digests.push(sha256(token));
    if (this.#digests.length > MAX_PAIRED_TOKENS) this.#digests.shift();
    return token;
  }

  /** Whether an `Authorization` header carries one of the issued tokens (constant-time over every digest). */
  matches(header: string | undefined): boolean {
    if (!header?.startsWith('Bearer ')) return false;
    const given = sha256(header.slice('Bearer '.length));
    let found = false;
    for (const d of this.#digests) found = timingSafeEqual(given, d) || found;
    return found;
  }
}

export interface PairNotification {
  title: string;
  body: string;
  tag: string;
  group: string;
  expiresInMs: number;
}

export interface PairingOptions {
  /** Shows the code to the person at this machine (an OS notification); the code never goes on the wire. */
  notify(n: PairNotification): Promise<void>;
  /** Best effort: removes the pairing notification from the OS history once the code is used or locked. */
  withdraw?(id: { tag: string; group: string }): Promise<void>;
  tokens: ControlTokens;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  now?: () => number;
  /** Default: `crypto.randomInt(0, 1_000_000)`. */
  randomCode?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

interface Pending {
  digest: Buffer;
  expiresAt: number;
  /** The notification being shown: concurrent requests wait on the same one. */
  shown: Promise<void>;
}

/**
 * Pairs a new client (e.g. the desktop app started while the daemon already runs) without ever exposing the control
 * token: `request()` shows a 6-digit code in an OS notification (only someone at this machine sees it), and
 * `confirm(code)` exchanges it for a new control credential.
 *
 * - Single flight: while a code is valid, requests return its `expiresAt` without a new notification. New codes
 *   need 30 s since the previous one and at most 10 per hour (else `PAIR_RATE_LIMITED`).
 * - A code expires after 2 minutes and is single-use; a new code replaces the previous one.
 * - Wrong attempts are counted across codes: 5 lock pairing (5 min, then 10, 20); the 4th lock disables pairing
 *   until the daemon restarts. A read-token holder can thus block pairing (accepted DoS, see spec §8.1).
 * - Failures all answer the same message; only the lockout/disable is reported as such.
 */
export class Pairing {
  private pending: Pending | undefined;
  private failures = 0;
  private locks = 0;
  private lockedUntil = 0;
  private disabled = false;
  private issued: number[] = [];
  private lastRateAudit = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;

  constructor(private readonly opts: PairingOptions) {
    this.now = opts.now ?? Date.now;
  }

  async request(): Promise<PairStarted> {
    this.checkUsable();
    const now = this.now();
    const current = this.pending;
    if (current && now <= current.expiresAt) {
      await this.waitShown(current);
      return { expiresAt: current.expiresAt };
    }
    this.issued = this.issued.filter((t) => now - t < HOUR_MS);
    const last = this.issued.at(-1);
    if ((last !== undefined && now - last < PAIR_COOLDOWN_MS) || this.issued.length >= PAIR_MAX_CODES_PER_HOUR) {
      if (now - this.lastRateAudit >= RATE_AUDIT_EVERY_MS) {
        this.lastRateAudit = now;
        this.opts.audit('user', 'pair_rate_limited', { codesLastHour: this.issued.length });
      }
      throw new Error(PAIR_RATE_LIMITED);
    }
    const code = String(this.opts.randomCode?.() ?? randomInt(0, 1_000_000)).padStart(6, '0');
    const expiresAt = now + PAIR_TTL_MS;
    this.issued.push(now);
    const shown = this.opts.notify({
      title: 'Jarbas',
      body:
        `Código de pareamento do Jarbas: ${code.slice(0, 3)} ${code.slice(3)}. ` +
        'Digite SOMENTE na janela de pareamento do app Jarbas — nunca num terminal ou chat. Se você não pediu, ignore.',
      tag: PAIR_TAG,
      group: PAIR_GROUP,
      expiresInMs: PAIR_TTL_MS,
    });
    shown.catch(() => {}); // observed by waitShown
    const pending: Pending = { digest: sha256(code), expiresAt, shown };
    this.pending = pending;
    this.opts.audit('user', 'pair_request', { expiresAt });
    await this.waitShown(pending);
    return { expiresAt };
  }

  confirm(code: string): PairConfirmed {
    this.checkUsable();
    const pending = this.pending;
    // always hash and compare, whatever the state, so every failure costs the same
    const match = timingSafeEqual(sha256(code), pending?.digest ?? sha256('no pending code'));
    if (pending && match && this.now() <= pending.expiresAt) {
      this.pending = undefined;
      this.failures = 0;
      const controlToken = this.opts.tokens.issue();
      // names the credential without revealing it
      this.opts.audit('user', 'pair_success', { tokenId: sha256(controlToken).toString('hex').slice(0, 8) });
      this.withdraw();
      this.alert();
      return { controlToken };
    }
    this.failures++;
    if (this.failures < PAIR_MAX_FAILURES) {
      this.opts.audit('user', 'pair_failed', { failures: this.failures });
      throw new Error(PAIR_INVALID);
    }
    this.opts.audit('user', 'pair_failed', { failures: this.failures });
    this.failures = 0;
    this.pending = undefined;
    this.withdraw();
    this.locks++;
    if (this.locks >= PAIR_LOCKS_BEFORE_DISABLE) {
      this.disabled = true;
      this.opts.audit('system', 'pair_disabled', { locks: this.locks });
      throw new Error(PAIR_DISABLED);
    }
    const durationMs = PAIR_LOCK_MS * 2 ** (this.locks - 1);
    this.lockedUntil = this.now() + durationMs;
    this.opts.audit('system', 'pair_locked', { until: this.lockedUntil, durationMs });
    throw new Error(PAIR_LOCKED);
  }

  private checkUsable(): void {
    if (this.disabled) throw new Error(PAIR_DISABLED);
    if (this.now() < this.lockedUntil) throw new Error(PAIR_LOCKED);
  }

  private async waitShown(pending: Pending): Promise<void> {
    try {
      await pending.shown;
    } catch (err) {
      if (this.pending === pending) {
        this.pending = undefined;
        this.opts.log?.('pairing notification failed', { error: err instanceof Error ? err.message : String(err) });
      }
      throw new Error(PAIR_NOTIFY_FAILED);
    }
  }

  /** Best effort: tells the person at this machine that a client was just paired (detection, not prevention). */
  private alert(): void {
    let shown: Promise<void>;
    try {
      shown = this.opts.notify({ title: 'Jarbas', body: PAIRED_ALERT, tag: PAIRED_TAG, group: PAIR_GROUP, expiresInMs: PAIRED_ALERT_MS });
    } catch (err) {
      shown = Promise.reject(err);
    }
    shown.catch((err: unknown) =>
      this.opts.log?.('could not show the paired-client alert', { error: err instanceof Error ? err.message : String(err) }),
    );
  }

  private withdraw(): void {
    const w = this.opts.withdraw;
    if (!w) return;
    w({ tag: PAIR_TAG, group: PAIR_GROUP }).catch((err: unknown) =>
      this.opts.log?.('could not withdraw the pairing notification', { error: err instanceof Error ? err.message : String(err) }),
    );
  }
}
