import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bridge, type ClientLike } from '../../src/main/bridge';
import { McpSecretVault } from '../../src/main/mcp-vault';

const KEY = 'chave-do-grok-0123456789';
const HOST = 'hooks.example.com';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(o: { seedHost?: string; host?: string; saveFails?: boolean; refuse?: boolean; available?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-grok-vault-'));
  dirs.push(dir);
  const file = path.join(dir, 'bridge-secrets.json');
  const vault = new McpSecretVault(
    file,
    { isAvailable: () => o.available ?? true, encrypt: (t) => Buffer.from(Buffer.from(t).reverse().toString('hex')), decrypt: (b) => Buffer.from(b.toString(), 'hex').reverse().toString() },
    () => {},
  );
  if (o.seedHost) vault.set('grok', o.seedHost, KEY);
  if (o.saveFails) vault.set = () => { throw new Error('disk full'); };
  const state = { host: o.host ?? HOST, hasKey: false };
  const keys: string[] = [];
  const emitted: { type: string; ok?: boolean }[] = [];
  const client: ClientLike = {
    connect: async () => {},
    request: async (r) => {
      const req = r as { type: string; value?: string };
      if (req.type === 'grok_set_key') {
        keys.push(req.value!);
        if (o.refuse) throw new Error(`recusada ${req.value}`);
        state.hasKey = req.value !== '';
      }
      if (req.type === 'grok_settings_set') state.hasKey = false;
      if (req.type.startsWith('grok_')) return { configured: true, enabled: true, host: state.host, hasKey: state.hasKey, callback: { listening: false, hasPublicBase: false } };
      return {};
    },
    close: () => {},
  };
  const log = vi.fn();
  const bridge = new Bridge({
    emit: (m) => void emitted.push(m as never),
    createClient: () => client,
    layout: { load: async () => ({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async () => {} },
    pickFolder: async () => undefined,
    log,
    bridgeVault: vault,
  });
  const flush = () => new Promise((r) => setTimeout(r, 15));
  const attach = async () => {
    await bridge.attach({ port: 1, controlToken: 'c'.repeat(43), readToken: 'r'.repeat(43), external: false });
    await flush();
  };
  const ask = async (req: Record<string, unknown>) => {
    bridge.handleRenderer({ type: 'request', id: 'x', req: req as never });
    await flush();
    return emitted.at(-1);
  };
  return { vault, file, keys, emitted, log, attach, ask };
}

describe('the Grok Bot key in main', () => {
  it('goes to the daemon, then encrypted to disk under the webhook host; nothing emitted or logged carries it', async () => {
    const t = setup();
    await t.attach();
    expect(await t.ask({ type: 'grok_set_key', value: KEY })).toMatchObject({ type: 'response', ok: true });
    expect(t.vault.entries()).toEqual([{ id: 'grok', name: HOST, value: KEY }]);
    expect(fs.readFileSync(t.file, 'utf8')).not.toContain(KEY);
    expect(JSON.stringify([t.emitted, t.log.mock.calls])).not.toContain(KEY);
  });

  it('is re-sent at connect only while the webhook is on the host it was saved for', async () => {
    const same = setup({ seedHost: HOST });
    await same.attach();
    expect(same.keys).toEqual([KEY]);
    const moved = setup({ seedHost: HOST, host: 'other.example.com' });
    await moved.attach();
    expect(moved.keys).toEqual([]);
  });

  it('a new address removes the stored copy; so does clearing the key', async () => {
    for (const req of [{ type: 'grok_settings_set', patch: { webhookUrl: 'https://other.example.com/x' } }, { type: 'grok_set_key', value: '' }]) {
      const t = setup({ seedHost: HOST });
      await t.attach();
      expect(await t.ask(req), req.type).toMatchObject({ ok: true });
      expect(t.vault.entries(), req.type).toEqual([]);
    }
  });

  it('short, unsaveable or refused keys are not kept, and an error never echoes the value', async () => {
    const short = setup();
    await short.attach();
    expect(await short.ask({ type: 'grok_set_key', value: 'curta' })).toMatchObject({ ok: false });
    expect(short.keys).toEqual([]);
    const noVault = setup({ available: false });
    await noVault.attach();
    expect(await noVault.ask({ type: 'grok_set_key', value: KEY })).toMatchObject({ ok: false });
    expect(noVault.keys).toEqual([]);
    const disk = setup({ saveFails: true });
    await disk.attach();
    expect(await disk.ask({ type: 'grok_set_key', value: KEY })).toMatchObject({ ok: false });
    expect(disk.keys).toEqual([KEY, '']);
    const refused = setup({ refuse: true });
    await refused.attach();
    expect(await refused.ask({ type: 'grok_set_key', value: KEY })).toMatchObject({ ok: false });
    expect(refused.vault.entries()).toEqual([]);
    expect(JSON.stringify(refused.emitted)).not.toContain(KEY);
  });
});
