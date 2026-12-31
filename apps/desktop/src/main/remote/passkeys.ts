import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { z } from 'zod';
import type { Device } from './store';
import { RemoteError } from './types';
import type { PairedCredential } from './pairing';

/*
 * WebAuthn through @simplewebauthn/server: rpID is the published host, user verification is required at registration and
 * at every assertion. The library checks challenge, origin, rpID, flags, signature and counter.
 */
const CHALLENGE_MS = 60_000;
/** The shape is checked by the library; here only that it is an object with a text id. */
export const Credential = z.looseObject({ id: z.string().min(1).max(1400), response: z.looseObject({ clientDataJSON: z.string().max(4000) }) });
export type Credential = z.infer<typeof Credential>;

export function challengeOf(c: Credential): string {
  try {
    const data = JSON.parse(Buffer.from(c.response.clientDataJSON, 'base64url').toString('utf8')) as { challenge?: unknown };
    if (typeof data.challenge === 'string') return data.challenge;
  } catch {
    /* refused below */
  }
  throw new RemoteError('bad_request');
}

export async function registrationOptions(host: string, name: string, challenge: Buffer, userId: Buffer) {
  return generateRegistrationOptions({
    rpName: 'Jarbas',
    rpID: host,
    userName: name,
    userID: new Uint8Array(userId),
    challenge: new Uint8Array(challenge),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
}

export async function verifyRegistration(host: string, response: Credential, expectedChallenge: string): Promise<PairedCredential> {
  try {
    const v = await verifyRegistrationResponse({ response: response as never, expectedChallenge, expectedOrigin: `https://${host}`, expectedRPID: host, requireUserVerification: true });
    if (v.verified) {
      const c = v.registrationInfo.credential;
      return { credentialId: c.id, publicKey: Buffer.from(c.publicKey).toString('base64url'), counter: c.counter };
    }
  } catch {
    /* refused below */
  }
  throw new RemoteError('bad_request');
}

export async function assertionOptions(host: string, challenge: Buffer, credentialId?: string) {
  return generateAuthenticationOptions({
    rpID: host,
    challenge: new Uint8Array(challenge),
    userVerification: 'required',
    timeout: CHALLENGE_MS,
    ...(credentialId !== undefined ? { allowCredentials: [{ id: credentialId }] } : {}),
  });
}

/** The new counter of a good assertion by this device, or undefined. */
export async function verifyAssertion(host: string, response: Credential, expectedChallenge: string, device: Device): Promise<number | undefined> {
  if (response.id !== device.credentialId) return undefined;
  try {
    const v = await verifyAuthenticationResponse({
      response: response as never,
      expectedChallenge,
      expectedOrigin: `https://${host}`,
      expectedRPID: host,
      requireUserVerification: true,
      credential: { id: device.credentialId, publicKey: new Uint8Array(Buffer.from(device.publicKey, 'base64url')), counter: device.counter },
    });
    return v.verified ? v.authenticationInfo.newCounter : undefined;
  } catch {
    return undefined;
  }
}

export interface Challenge {
  /** What it may be used for: 'login', or one card of one device. */
  scope: string;
  expiresAt: number;
}

/** Single-use challenges made here, each good for 60 s and for one scope. */
export class Challenges {
  readonly #all = new Map<string, Challenge>();
  constructor(private readonly now: () => number) {}

  add(challenge: string, scope: string): void {
    const t = this.now();
    for (const [k, v] of this.#all) if (v.expiresAt <= t) this.#all.delete(k);
    // unauthenticated logins can ask for many: the oldest go
    while (this.#all.size >= 200) this.#all.delete(this.#all.keys().next().value!);
    this.#all.set(challenge, { scope, expiresAt: t + CHALLENGE_MS });
  }

  /** Consumes it, whatever the outcome. */
  take(challenge: string, scope: string): boolean {
    const c = this.#all.get(challenge);
    this.#all.delete(challenge);
    return c !== undefined && c.scope === scope && this.now() < c.expiresAt;
  }
}
