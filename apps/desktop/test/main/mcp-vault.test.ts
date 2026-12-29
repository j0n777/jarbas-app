import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bridge, type ClientLike } from '../../src/main/bridge';
import { McpSecretVault, type VaultCrypto, VAULT_UNAVAILABLE } from '../../src/main/mcp-vault';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-vault-'));
  dirs.push(d);
  return d;
};
const SECRET = 'sk-live-very-secret-9';

/** A reversible fake of DPAPI: the "ciphertext" is not the plaintext. */
const fakeCrypto = (available = true): VaultCrypto => ({
  isAvailable: () => available,
  encrypt: (t) => Buffer.from(`ENC(${Buffer.from(t).reverse().toString('hex')})`),
  decrypt: (b) => {
    const m = /^ENC\((.*)\)$/.exec(b.toString());
    if (!m) throw new Error('bad');
    return Buffer.from(m[1]!, 'hex').reverse().toString();
  },
});

describe('McpSecretVault', () => {
  it('stores ciphertext only on disk, survives a restart and returns the decrypted entries', () => {
    const file = path.join(tmp(), 'mcp-secrets.json');
    const v = new McpSecretVault(file, fakeCrypto(), () => {});
    v.set('spotify', 'API_TOKEN', SECRET);
    v.set('spotify', 'OTHER', 'x');
    expect(fs.readFileSync(file, 'utf8')).not.toContain(SECRET);
    const again = new McpSecretVault(file, fakeCrypto(), () => {});
    expect(again.entries()).toEqual([
      { id: 'spotify', name: 'API_TOKEN', value: SECRET },
      { id: 'spotify', name: 'OTHER', value: 'x' },
    ]);
    again.set('spotify', 'OTHER', '');
    again.removeServer('spotify');
    expect(new McpSecretVault(file, fakeCrypto(), () => {}).entries()).toEqual([]);
  });

  it('has no plaintext fallback: without the OS vault nothing is stored', () => {
    const file = path.join(tmp(), 'mcp-secrets.json');
    const v = new McpSecretVault(file, fakeCrypto(false), () => {});
    expect(() => v.set('s', 'K', SECRET)).toThrow(VAULT_UNAVAILABLE);
    expect(fs.existsSync(file)).toBe(false);
    expect(v.entries()).toEqual([]);
  });

  it('skips an entry it cannot decrypt (another user or machine) without logging it', () => {
    const file = path.join(tmp(), 'mcp-secrets.json');
    fs.writeFileSync(file, JSON.stringify({ s: { K: Buffer.from('garbage').toString('base64') } }));
    const logs: string[] = [];
    expect(new McpSecretVault(file, fakeCrypto(), (m, e) => void logs.push(JSON.stringify({ m, ...e }))).entries()).toEqual([]);
    expect(logs.join('')).not.toContain('garbage');
  });

  it('starts empty on a corrupt file', () => {
    const file = path.join(tmp(), 'mcp-secrets.json');
    fs.writeFileSync(file, '{nope');
    expect(new McpSecretVault(file, fakeCrypto(), () => {}).entries()).toEqual([]);
  });
});

describe('Bridge + vault', () => {
  const TOKEN_C = 'c'.repeat(43);
  const TOKEN_R = 'r'.repeat(43);
  function setup(over: { vaultAvailable?: boolean; daemonFails?: boolean } = {}) {
    const dir = tmp();
    const vault = new McpSecretVault(path.join(dir, 's.json'), fakeCrypto(over.vaultAvailable ?? true), () => {});
    const requests: Record<string, unknown>[] = [];
    const emitted: { type: string; ok?: boolean; error?: string }[] = [];
    const client: ClientLike = {
      connect: async () => {},
      request: async (req) => {
        requests.push(req as Record<string, unknown>);
        if (over.daemonFails && (req as { type: string }).type === 'mcp_set_secret') throw new Error('essa variável não está na lista da conexão');
        return { supported: true, servers: [] };
      },
      close: () => {},
    };
    const bridge = new Bridge({
      emit: (m) => void emitted.push(m as never),
      createClient: () => client,
      layout: { load: async () => ({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async () => {} },
      pickFolder: async () => undefined,
      log: vi.fn(),
      mcpVault: vault,
    });
    return { bridge, vault, requests, emitted, file: path.join(dir, 's.json') };
  }
  const flush = () => new Promise((r) => setTimeout(r, 10));
  const attach = (b: Bridge) => b.attach({ port: 1, controlToken: TOKEN_C, readToken: TOKEN_R, external: false });

  it('mcp_set_secret reaches the daemon, then the encrypted vault; the answer never carries the value', async () => {
    const t = setup();
    await attach(t.bridge);
    t.bridge.handleRenderer({ type: 'request', id: 'a', req: { type: 'mcp_set_secret', id: 'spotify', name: 'API_TOKEN', value: SECRET } });
    await flush();
    expect(t.requests.find((r) => r.type === 'mcp_set_secret')).toMatchObject({ id: 'spotify', name: 'API_TOKEN', value: SECRET });
    expect(t.vault.entries()).toEqual([{ id: 'spotify', name: 'API_TOKEN', value: SECRET }]);
    expect(fs.readFileSync(t.file, 'utf8')).not.toContain(SECRET);
    expect(JSON.stringify(t.emitted)).not.toContain(SECRET);
  });

  it('a secret the daemon refuses is not stored', async () => {
    const t = setup({ daemonFails: true });
    await attach(t.bridge);
    t.bridge.handleRenderer({ type: 'request', id: 'a', req: { type: 'mcp_set_secret', id: 'spotify', name: 'NOPE', value: SECRET } });
    await flush();
    expect(t.vault.entries()).toEqual([]);
    expect(JSON.stringify(t.emitted)).not.toContain(SECRET);
  });

  it('without the OS vault a secret is refused before it reaches the daemon (clearing still works)', async () => {
    const t = setup({ vaultAvailable: false });
    await attach(t.bridge);
    t.bridge.handleRenderer({ type: 'request', id: 'a', req: { type: 'mcp_set_secret', id: 'spotify', name: 'API_TOKEN', value: SECRET } });
    await flush();
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', ok: false });
    expect(t.requests.filter((r) => r.type === 'mcp_set_secret')).toEqual([]);
    t.bridge.handleRenderer({ type: 'request', id: 'b', req: { type: 'mcp_set_secret', id: 'spotify', name: 'API_TOKEN', value: '' } });
    await flush();
    expect(t.requests.filter((r) => r.type === 'mcp_set_secret')).toHaveLength(1);
  });

  it('removing a connection forgets its secrets; every connect re-sends the stored ones to the daemon', async () => {
    const t = setup();
    t.vault.set('spotify', 'API_TOKEN', SECRET);
    t.vault.set('agenda', 'K', 'v');
    await attach(t.bridge);
    await flush();
    expect(t.requests.filter((r) => r.type === 'mcp_set_secret').map((r) => `${r.id}/${r.name}`).sort()).toEqual(['agenda/K', 'spotify/API_TOKEN']);
    t.bridge.handleRenderer({ type: 'request', id: 'r', req: { type: 'mcp_remove', id: 'spotify' } });
    await flush();
    expect(t.vault.entries()).toEqual([{ id: 'agenda', name: 'K', value: 'v' }]);
  });

  it('a secret message with an unknown key or a too long value never reaches the daemon', async () => {
    const t = setup();
    await attach(t.bridge);
    await flush();
    t.requests.length = 0;
    t.bridge.handleRenderer({ type: 'request', id: 'a', req: { type: 'mcp_set_secret', id: 'x', name: 'K', value: 'v', extra: 1 } as never });
    t.bridge.handleRenderer({ type: 'request', id: 'b', req: { type: 'mcp_set_secret', id: 'x', name: 'K', value: 'v'.repeat(9000) } });
    await flush();
    expect(t.requests).toEqual([]);
  });
});
