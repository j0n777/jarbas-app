import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { REMOTE_DEVICES_MAX } from '@jarbas/protocol';
import { z } from 'zod';
import type { Log } from '../layout-store';
import type { VaultCrypto } from '../mcp-vault';
import { renameOver } from '../rename-over';

const s = (max: number) => z.string().min(1).max(max);
export const Device = z
  .object({
    id: s(64),
    name: s(40),
    credentialId: s(1400),
    publicKey: s(2000),
    counter: z.number().int().nonnegative(),
    createdAt: z.number().int(),
    lastUsedAt: z.number().int(),
    push: z.object({ endpoint: s(1024), p256dh: s(200), auth: s(100) }).strict().optional(),
  })
  .strict();
export type Device = z.infer<typeof Device>;

const Data = z
  .object({
    enabled: z.boolean(),
    /** The port and name the Serve entry was made with. */
    port: z.number().int().optional(),
    host: s(253).optional(),
    vapid: z.object({ publicKey: s(200), privateKey: s(200) }).strict().optional(),
    devices: z.array(Device).max(REMOTE_DEVICES_MAX),
  })
  .strict();
export type RemoteData = z.infer<typeof Data>;

export const STORE_UNAVAILABLE = 'O cofre de segredos do sistema não está disponível; o acesso remoto não pode ser ligado.';

/** remote.json: the whole content encrypted with the OS vault. Unreadable or tampered with reads as "off, no phones". */
export class RemoteStore {
  data: RemoteData = { enabled: false, devices: [] };
  constructor(
    private readonly file: string,
    private readonly crypto: VaultCrypto,
    private readonly log: Log,
  ) {}

  available(): boolean {
    try {
      return this.crypto.isAvailable();
    } catch {
      return false;
    }
  }

  load(): void {
    try {
      const raw = readFileSync(this.file, 'utf8');
      this.data = Data.parse(JSON.parse(this.crypto.decrypt(Buffer.from(raw, 'base64'))));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log('remote: could not read the saved devices; starting off and empty', {});
    }
  }

  #saving: Promise<void> = Promise.resolve();

  /** Writes the current data; saves never overlap. */
  save(): Promise<void> {
    const next = this.#saving.then(async () => {
      if (!this.available()) throw new Error(STORE_UNAVAILABLE);
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, this.crypto.encrypt(JSON.stringify(this.data)).toString('base64'), { mode: 0o600 });
      await renameOver(tmp, this.file);
    });
    this.#saving = next.catch(() => undefined);
    return next;
  }
}
