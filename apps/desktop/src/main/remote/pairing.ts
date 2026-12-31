import { timingSafeEqual } from 'node:crypto';
import { REMOTE_PAIR_TTL_MS } from '@jarbas/protocol';
import { RemoteError } from './types';

export const PAIR_TRIES = 5;

export interface PairedCredential {
  credentialId: string;
  publicKey: string;
  counter: number;
}
export type PairStatus = 'waiting' | 'approved' | 'refused' | 'expired';

interface Phone {
  /** The pairing cookie of the phone that claimed the code. */
  ticket: string;
  name: string;
  challenge: string;
  credential?: PairedCredential;
  check?: string;
  status: PairStatus;
  expiresAt: number;
}

/**
 * One pairing at a time, started by a click on the PC: a one-time code (in the QR), then the phone's passkey, then the
 * user's "Permitir" next to a check number shown on both screens.
 */
export class Pairing {
  #code: { value: string; expiresAt: number; tries: number } | undefined;
  #phone: Phone | undefined;

  constructor(
    private readonly now: () => number,
    private readonly random: (n: number) => Buffer,
    private readonly onChange: () => void,
  ) {}

  start(): { code: string; expiresAt: number } {
    const code = this.random(16).toString('base64url');
    const expiresAt = this.now() + REMOTE_PAIR_TTL_MS;
    this.#code = { value: code, expiresAt, tries: 0 };
    this.#phone = undefined;
    this.onChange();
    return { code, expiresAt };
  }

  cancel(): void {
    this.#code = undefined;
    this.#phone = undefined;
    this.onChange();
  }

  /** The code works once: a right one is gone at once, five wrong ones kill it. */
  claim(code: string, name: string, challenge: string): string {
    const c = this.#code;
    if (!c || this.now() >= c.expiresAt) throw new RemoteError('expired');
    if (c.tries >= PAIR_TRIES) throw new RemoteError('locked');
    const a = Buffer.from(code);
    const b = Buffer.from(c.value);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      c.tries++;
      throw new RemoteError(c.tries >= PAIR_TRIES ? 'locked' : 'not_paired');
    }
    this.#code = undefined;
    const ticket = this.random(32).toString('base64url');
    this.#phone = { ticket, name, challenge, status: 'waiting', expiresAt: this.now() + REMOTE_PAIR_TTL_MS };
    this.onChange();
    return ticket;
  }

  #mine(ticket: string | undefined): Phone {
    const p = this.#phone;
    if (!p || !ticket || p.ticket !== ticket || this.now() >= p.expiresAt) throw new RemoteError('expired');
    return p;
  }

  /** The challenge of this phone's registration, once. */
  takeChallenge(ticket: string | undefined): string {
    const p = this.#mine(ticket);
    const challenge = p.challenge;
    if (!challenge) throw new RemoteError('expired');
    p.challenge = '';
    return challenge;
  }

  registered(ticket: string | undefined, credential: PairedCredential): string {
    const p = this.#mine(ticket);
    p.credential = credential;
    // uniform enough for a number only compared by eye
    p.check = String(this.random(4).readUInt32BE(0) % 1_000_000).padStart(6, '0');
    this.onChange();
    return p.check;
  }

  status(ticket: string | undefined): { status: PairStatus; check?: string } {
    const p = this.#phone;
    if (!p || !ticket || p.ticket !== ticket || (p.status === 'waiting' && this.now() >= p.expiresAt)) return { status: 'expired' };
    return { status: p.status, ...(p.check !== undefined ? { check: p.check } : {}) };
  }

  /** The user's click: the credential to store when it was "Permitir" for the phone on screen. */
  decide(allow: boolean, check: string): { name: string; credential: PairedCredential } | undefined {
    const p = this.#phone;
    if (!p || p.status !== 'waiting' || !p.credential || p.check !== check || this.now() >= p.expiresAt) return undefined;
    p.status = allow ? 'approved' : 'refused';
    this.onChange();
    return allow ? { name: p.name, credential: p.credential } : undefined;
  }

  /** What the PC dialog shows. */
  view(): { step: 'confirm'; name: string; check: string; expiresAt: number } | { step: 'qr'; expiresAt: number } | undefined {
    const t = this.now();
    if (this.#code && t < this.#code.expiresAt && this.#code.tries < PAIR_TRIES) return { step: 'qr', expiresAt: this.#code.expiresAt };
    const p = this.#phone;
    if (p && p.status === 'waiting' && p.check !== undefined && t < p.expiresAt) return { step: 'confirm', name: p.name, check: p.check, expiresAt: p.expiresAt };
    return undefined;
  }
}
