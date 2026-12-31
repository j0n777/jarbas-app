import type { JarbasClientOptions } from '@jarbas/client';
import type { ClientLike } from '../bridge';
import type { Log } from '../layout-store';
import type { VaultCrypto } from '../mcp-vault';

/** The stable error codes of the phone API. */
export type ErrorCode = 'not_paired' | 'login' | 'locked' | 'expired' | 'pc_only' | 'too_long' | 'gone' | 'offline' | 'rate' | 'bad_request';
export const STATUS_OF: Readonly<Record<ErrorCode, number>> = { not_paired: 401, login: 401, locked: 423, expired: 410, pc_only: 403, too_long: 413, gone: 404, offline: 503, rate: 429, bad_request: 400 };
export class RemoteError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status: number = STATUS_OF[code],
    /** A sentence of the daemon's for the user (send_input refusals only). */
    readonly detail?: string,
  ) {
    super(code);
  }
}

/**
 * What the gateway may ask of main's own control client. The answers never carry the control token: the gateway only ever
 * holds the `remote` credential, which the daemon limits to a closed list.
 */
export interface RemoteAccess {
  open(): Promise<{ port: number; token: string }>;
  close(): Promise<void>;
  risk(): Promise<boolean>;
  setRisk(on: boolean): Promise<boolean>;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** execFile with fixed arguments, never a shell. */
export type Exec = (file: string, args: readonly string[], timeoutMs: number) => Promise<ExecResult>;

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}
export interface Vapid {
  publicKey: string;
  privateKey: string;
}
export type SendPush = (target: PushTarget, payload: string, vapid: Vapid) => Promise<void>;

export interface GatewayDeps {
  /** `<userData>/remote.json` (ciphertext only). */
  dataFile: string;
  /** The built PWA (out/mobile). */
  staticDir: string;
  crypto: VaultCrypto;
  access: RemoteAccess;
  createClient(opts: JarbasClientOptions): ClientLike;
  /** The tailscale program, when installed. */
  tailscaleExe(): string | undefined;
  exec: Exec;
  sendPush: SendPush;
  generateVapid(): Vapid;
  qr(text: string): Promise<string>;
  now(): number;
  random(bytes: number): Buffer;
  pcName: string;
  log: Log;
  /** The dialog's view changed. */
  onChange(): void;
  /** Tried in order (default 47615 and the next nine). */
  ports?: readonly number[];
}
