import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRAIN_KEY_TOO_SHORT, BRAIN_TEST_REQUEST_MS, Bridge, type ClientLike } from '../../src/main/bridge';
import { McpSecretVault, type VaultCrypto } from '../../src/main/mcp-vault';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-brainvault-'));
  dirs.push(d);
  return d;
};
const KEY = 'sk-live-brain-key-SECRET-9';
const TOKEN_C = 'c'.repeat(43);
const TOKEN_R = 'r'.repeat(43);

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

function setup(over: { vaultAvailable?: boolean; daemonFails?: boolean; vaultSetFails?: boolean; seed?: [string, string][]; respond?: (req: Record<string, unknown>) => unknown } = {}) {
  const dir = tmp();
  const file = path.join(dir, 'brain-secrets.json');
  const real = new McpSecretVault(file, fakeCrypto(over.vaultAvailable ?? true), () => {});
  for (const [id, v] of over.seed ?? []) real.set(id, 'apiKey', v);
  const vault = over.vaultSetFails
    ? {
        available: () => real.available(),
        entries: () => real.entries(),
        set: () => {
          throw new Error('disk full');
        },
      }
    : real;
  const requests: Record<string, unknown>[] = [];
  const timeouts: (number | undefined)[] = [];
  const emitted: { type: string; ok?: boolean; error?: string }[] = [];
  const logs: string[] = [];
  const client: ClientLike = {
    connect: async () => {},
    request: async (req, timeout) => {
      requests.push(req as Record<string, unknown>);
      timeouts.push(timeout);
      if (over.daemonFails && (req as { type: string }).type === 'brain_set_key') throw new Error(`recusada ${(req as { value: string }).value}`);
      return over.respond ? over.respond(req as Record<string, unknown>) : { provider: 'claude', apis: [], customUrl: '' };
    },
    close: () => {},
  };
  const bridge = new Bridge({
    emit: (m) => void emitted.push(m as never),
    createClient: () => client,
    layout: { load: async () => ({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async () => {} },
    pickFolder: async () => undefined,
    log: vi.fn((m: string, e?: unknown) => void logs.push(JSON.stringify({ m, e }))),
    brainVault: vault,
  });
  return { bridge, vault: real, requests, timeouts, emitted, logs, file };
}
const flush = () => new Promise((r) => setTimeout(r, 10));
const attach = (b: Bridge) => b.attach({ port: 1, controlToken: TOKEN_C, readToken: TOKEN_R, external: false });
const setKey = (b: Bridge, id: string, provider: string, value: string) =>
  b.handleRenderer({ type: 'request', id, req: { type: 'brain_set_key', provider, value } as never });

describe('Bridge + brain key vault', () => {
  it('brain_set_key reaches the daemon, then the encrypted vault; the file holds ciphertext and nothing emitted carries the key', async () => {
    const t = setup();
    await attach(t.bridge);
    await flush();
    setKey(t.bridge, 'a', 'openai', KEY);
    await flush();
    expect(t.requests.find((r) => r.type === 'brain_set_key')).toMatchObject({ provider: 'openai', value: KEY });
    expect(t.vault.entries()).toEqual([{ id: 'openai', name: 'apiKey', value: KEY }]);
    expect(fs.readFileSync(t.file, 'utf8')).not.toContain(KEY);
    expect(JSON.stringify(t.emitted)).not.toContain(KEY);
    expect(t.logs.join('\n')).not.toContain(KEY);
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', ok: true });
  });

  it('a key the daemon refuses is not stored, and the error never echoes it', async () => {
    const t = setup({ daemonFails: true });
    await attach(t.bridge);
    await flush();
    setKey(t.bridge, 'a', 'openai', KEY);
    await flush();
    expect(t.vault.entries()).toEqual([]);
    expect(JSON.stringify(t.emitted)).not.toContain(KEY);
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', ok: false });
  });

  it('without the OS vault nothing is stored and the daemon is not even called (removing still works)', async () => {
    const t = setup({ vaultAvailable: false });
    await attach(t.bridge);
    await flush();
    t.requests.length = 0;
    setKey(t.bridge, 'a', 'openai', KEY);
    await flush();
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', ok: false });
    expect(t.requests).toEqual([]);
    expect(fs.existsSync(t.file)).toBe(false);
    setKey(t.bridge, 'b', 'openai', '');
    await flush();
    expect(t.requests.filter((r) => r.type === 'brain_set_key')).toHaveLength(1);
  });

  it('if the vault cannot save after the daemon accepted, the key is undone in the daemon (no key kept only in memory)', async () => {
    const t = setup({ vaultSetFails: true });
    await attach(t.bridge);
    await flush();
    setKey(t.bridge, 'a', 'openai', KEY);
    await flush();
    const sets = t.requests.filter((r) => r.type === 'brain_set_key');
    expect(sets.map((r) => r.value)).toEqual([KEY, '']);
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', ok: false });
    expect(JSON.stringify(t.emitted)).not.toContain(KEY);
  });

  it('removing a key clears the stored copy', async () => {
    const t = setup({ seed: [['openai', KEY]] });
    await attach(t.bridge);
    await flush();
    setKey(t.bridge, 'a', 'openai', '');
    await flush();
    expect(t.vault.entries()).toEqual([]);
  });

  it('every connect re-sends the stored keys, one by one', async () => {
    const t = setup({
      seed: [
        ['openai', KEY],
        ['openrouter', 'or-key-0123456789'],
      ],
    });
    await attach(t.bridge);
    await flush();
    const sent = t.requests.filter((r) => r.type === 'brain_set_key');
    expect(sent.map((r) => `${r.provider}`).sort()).toEqual(['openai', 'openrouter']);
    expect(sent.find((r) => r.provider === 'openai')!.value).toBe(KEY);
    expect(t.logs.join('\n')).not.toContain(KEY);
    expect(JSON.stringify(t.emitted)).not.toContain(KEY);
  });

  it('an entry in the file for a provider that does not exist is never sent', async () => {
    const t = setup({
      seed: [
        ['claude', KEY],
        ['nope', KEY],
      ],
    });
    await attach(t.bridge);
    await flush();
    expect(t.requests.filter((r) => r.type === 'brain_set_key')).toEqual([]);
  });

  it('a message with an extra field, a key that is too long or provider claude never reaches the daemon', async () => {
    const t = setup();
    await attach(t.bridge);
    await flush();
    t.requests.length = 0;
    t.bridge.handleRenderer({ type: 'request', id: 'a', req: { type: 'brain_set_key', provider: 'openai', value: 'k', extra: 1 } as never });
    t.bridge.handleRenderer({ type: 'request', id: 'b', req: { type: 'brain_set_key', provider: 'openai', value: 'k'.repeat(600) } as never });
    t.bridge.handleRenderer({ type: 'request', id: 'c', req: { type: 'brain_set_key', provider: 'claude', value: 'k' } as never });
    await flush();
    expect(t.requests).toEqual([]);
  });

  it('a key shorter than 8 characters is refused with a fixed message: nothing reaches the daemon or the vault', async () => {
    const t = setup();
    await attach(t.bridge);
    await flush();
    t.requests.length = 0;
    setKey(t.bridge, 'a', 'openai', 'short12');
    await flush();
    expect(t.requests).toEqual([]);
    expect(t.vault.entries()).toEqual([]);
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', ok: false, error: BRAIN_KEY_TOO_SHORT });
    setKey(t.bridge, 'b', 'openai', '12345678');
    await flush();
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', ok: true });
  });

  it('a stored key below the minimum (legacy) is never pushed at connect', async () => {
    const t = setup({ seed: [['openai', 'tiny']] });
    await attach(t.bridge);
    await flush();
    expect(t.requests.filter((r) => r.type === 'brain_set_key')).toEqual([]);
  });

  it('when the vault cannot save a REPLACEMENT, the daemon gets the previous key back (not a cleared one)', async () => {
    const OLD = 'old-key-0123456789';
    const t = setup({ vaultSetFails: true, seed: [['openai', OLD]] });
    await attach(t.bridge);
    await flush();
    t.requests.length = 0;
    setKey(t.bridge, 'a', 'openai', KEY);
    await flush();
    expect(t.requests.filter((r) => r.type === 'brain_set_key').map((r) => r.value)).toEqual([KEY, OLD]);
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', ok: false });
    expect(t.vault.entries()).toEqual([{ id: 'openai', name: 'apiKey', value: OLD }]);
    expect(JSON.stringify(t.emitted)).not.toContain(KEY);
    expect(JSON.stringify(t.emitted)).not.toContain(OLD);
  });

  it('when the vault cannot remove a key, the daemon gets it back too (vault and daemon agree)', async () => {
    const OLD = 'old-key-0123456789';
    const t = setup({ vaultSetFails: true, seed: [['openai', OLD]] });
    await attach(t.bridge);
    await flush();
    t.requests.length = 0;
    setKey(t.bridge, 'a', 'openai', '');
    await flush();
    expect(t.requests.filter((r) => r.type === 'brain_set_key').map((r) => r.value)).toEqual(['', OLD]);
    expect(t.emitted.at(-1)).toMatchObject({ type: 'response', ok: false });
  });

  it('brain_test gets a wait of at least 35 s (OpenRouter probes twice)', async () => {
    const t = setup();
    await attach(t.bridge);
    await flush();
    t.timeouts.length = 0;
    t.requests.length = 0;
    t.bridge.handleRenderer({ type: 'request', id: 'a', req: { type: 'brain_test', provider: 'openrouter' } as never });
    await flush();
    expect(t.requests.map((r) => r.type)).toEqual(['brain_test']);
    expect(t.timeouts[0]).toBeGreaterThanOrEqual(35_000);
    expect(t.timeouts[0]).toBe(BRAIN_TEST_REQUEST_MS);
  });

  describe('the Personalizado key follows its address', () => {
    const settings = (customUrl: string, customKeySet: boolean) => ({
      provider: 'custom',
      apis: [{ provider: 'custom', model: 'm', keySet: customKeySet }],
      customUrl,
    });
    const CUSTOM_KEY = 'custom-key-0123456789';
    const setUrl = (b: Bridge, id: string, customUrl: string) => b.handleRenderer({ type: 'request', id, req: { type: 'set_brain_settings', customUrl } as never });
    const getSettings = (b: Bridge, id: string) => b.handleRenderer({ type: 'request', id, req: { type: 'get_brain_settings' } as never });

    it('a change of origin that made the daemon drop the key deletes the encrypted copy (it does not come back at the next connect)', async () => {
      let current = { url: 'https://a.example.com/v1', keySet: true };
      const t = setup({
        seed: [
          ['custom', CUSTOM_KEY],
          ['openai', KEY],
        ],
        respond: (req) => {
          if (req.type === 'set_brain_settings') {
            const next = String(req.customUrl);
            if (new URL(next).origin !== new URL(current.url).origin) current = { url: next, keySet: false };
            else current = { ...current, url: next };
          }
          return settings(current.url, current.keySet);
        },
      });
      await attach(t.bridge);
      await flush();
      getSettings(t.bridge, 'g');
      await flush();
      setUrl(t.bridge, 'same', 'https://a.example.com/other');
      await flush();
      expect(t.vault.entries().map((e) => e.id).sort()).toEqual(['custom', 'openai']);
      setUrl(t.bridge, 'moved', 'https://b.example.com/v1');
      await flush();
      expect(t.emitted.at(-1)).toMatchObject({ type: 'response', ok: true });
      expect(t.vault.entries()).toEqual([{ id: 'openai', name: 'apiKey', value: KEY }]);
      // a reconnect pushes only what is left
      t.requests.length = 0;
      await attach(t.bridge);
      await flush();
      expect(t.requests.filter((r) => r.type === 'brain_set_key').map((r) => r.provider)).toEqual(['openai']);
    });

    it('an address change that keeps the key (same origin), or a reply that says the key is still set, deletes nothing', async () => {
      const t = setup({ seed: [['custom', CUSTOM_KEY]], respond: () => settings('https://a.example.com/v2', true) });
      await attach(t.bridge);
      await flush();
      setUrl(t.bridge, 'x', 'https://a.example.com/v2');
      await flush();
      expect(t.vault.entries()).toEqual([{ id: 'custom', name: 'apiKey', value: CUSTOM_KEY }]);
    });

    it('re-saving the same address while the daemon has no key yet (not pushed) does not delete the stored key', async () => {
      const t = setup({ seed: [['custom', CUSTOM_KEY]], respond: () => settings('https://a.example.com/v1', false) });
      await attach(t.bridge);
      await flush();
      getSettings(t.bridge, 'g');
      await flush();
      setUrl(t.bridge, 'x', 'https://a.example.com/v1');
      await flush();
      expect(t.vault.entries()).toEqual([{ id: 'custom', name: 'apiKey', value: CUSTOM_KEY }]);
    });
  });
});
