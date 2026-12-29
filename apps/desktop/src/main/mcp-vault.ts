import fs from 'node:fs';
import path from 'node:path';

type Log = (msg: string, extra?: Record<string, unknown>) => void;

/** The OS vault (Electron `safeStorage`: Windows DPAPI, macOS Keychain). Injected so tests never touch the real one. */
export interface VaultCrypto {
  isAvailable(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(cipher: Buffer): string;
}

export const VAULT_UNAVAILABLE = 'o cofre de segredos do sistema não está disponível; o segredo não foi guardado';

/**
 * The secret values of the user's MCP connections, encrypted at rest with the OS vault (`<userData>/mcp-secrets.json` holds
 * ciphertext only, keyed by server and variable name). No plaintext fallback: without the vault nothing is stored. Values are
 * decrypted only to be pushed to the daemon (in memory there) at each connect.
 */
export class McpSecretVault {
  #data: Record<string, Record<string, string>> = {};

  constructor(
    private readonly file: string,
    private readonly crypto: VaultCrypto,
    private readonly log: Log,
  ) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) this.#data = parsed as Record<string, Record<string, string>>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log('mcp vault: could not read the file; starting empty', { code: (err as NodeJS.ErrnoException).code ?? 'parse' });
    }
  }

  available(): boolean {
    try {
      return this.crypto.isAvailable();
    } catch {
      return false;
    }
  }

  /** An empty value deletes the entry. Throws VAULT_UNAVAILABLE when nothing can be encrypted. */
  set(id: string, name: string, value: string): void {
    if (value === '') {
      if (this.#data[id]) delete this.#data[id][name];
    } else {
      if (!this.available()) throw new Error(VAULT_UNAVAILABLE);
      (this.#data[id] ??= {})[name] = this.crypto.encrypt(value).toString('base64');
    }
    this.#save();
  }

  removeServer(id: string): void {
    if (!(id in this.#data)) return;
    delete this.#data[id];
    this.#save();
  }

  /** Every stored secret, decrypted; one that cannot be decrypted (another user or machine) is skipped. */
  entries(): { id: string; name: string; value: string }[] {
    if (!this.available()) return [];
    const out: { id: string; name: string; value: string }[] = [];
    for (const [id, names] of Object.entries(this.#data)) {
      for (const [name, b64] of Object.entries(names)) {
        try {
          out.push({ id, name, value: this.crypto.decrypt(Buffer.from(b64, 'base64')) });
        } catch {
          this.log('mcp vault: an entry could not be decrypted; skipped', { server: id });
        }
      }
    }
    return out;
  }

  #save(): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.rmSync(tmp, { force: true });
      fs.writeFileSync(tmp, JSON.stringify(this.#data), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      this.log('mcp vault: could not save', { code: (err as NodeJS.ErrnoException).code });
      throw new Error('não foi possível guardar o segredo');
    }
  }
}
