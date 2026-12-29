import { describe, expect, it } from 'vitest';
import { Bridge, type ClientLike } from '../../src/main/bridge';
import type { MainToRenderer } from '../../src/shared/ipc';

const TOKEN_C = 'c'.repeat(43);
const TOKEN_R = 'r'.repeat(43);
const flush = () => new Promise((r) => setTimeout(r, 0));

async function setup() {
  const emitted: MainToRenderer[] = [];
  const requests: { type: string; settings?: unknown }[] = [];
  const client: ClientLike = {
    connect: async () => {},
    request: async (req) => {
      requests.push(req as { type: string });
      return null;
    },
    close: () => {},
  };
  const bridge = new Bridge({
    emit: (m) => void emitted.push(m),
    createClient: () => client,
    layout: { load: async () => ({ version: 1, zoom: 1, pan: { x: 0, y: 0 }, windows: {} }), save: async () => {} },
    pickFolder: async () => 'C:\\Notas',
    log: () => {},
  });
  await bridge.attach({ port: 1, controlToken: TOKEN_C, readToken: TOKEN_R, external: false });
  const send = async (id: string, req: unknown) => {
    bridge.handleRenderer({ type: 'request', id, req });
    await flush();
    return emitted.filter((m) => m.type === 'response' && m.id === id).at(-1) as { ok: boolean; error?: string } | undefined;
  };
  return { bridge, requests, send };
}

describe('Bridge: vault (Front 3)', () => {
  it('forwards the read-only vault messages and a settings change that touches no folder and no auto switch', async () => {
    const t = await setup();
    expect((await t.send('a', { type: 'get_vault_settings' }))?.ok).toBe(true);
    expect((await t.send('b', { type: 'vault_status' }))?.ok).toBe(true);
    expect((await t.send('c', { type: 'set_vault_settings', settings: { scope: 'jarbas', reflexao: { ligada: false } } }))?.ok).toBe(true);
    expect(t.requests.map((r) => r.type)).toEqual(['get_vault_settings', 'vault_status', 'set_vault_settings']);
  });

  it('refuses a folder the native picker did not return in this session, and accepts the picked one', async () => {
    const t = await setup();
    const bad = await t.send('x', { type: 'set_vault_settings', settings: { folder: 'C:\\Windows' } });
    expect(bad).toMatchObject({ ok: false, error: 'escolha a pasta pelo seletor do Jarbas' });
    expect(t.requests).toEqual([]);
    t.bridge.handleRenderer({ type: 'pick-folder', id: 'p', purpose: 'vault' });
    await flush();
    expect((await t.send('y', { type: 'set_vault_settings', settings: { folder: 'C:\\Notas' } }))?.ok).toBe(true);
    // null (no vault) needs no pick
    expect((await t.send('z', { type: 'set_vault_settings', settings: { folder: null } }))?.ok).toBe(true);
  });

  it('a folder picked for a project or an export cannot be set as the vault', async () => {
    const t = await setup();
    t.bridge.handleRenderer({ type: 'pick-folder', id: 'p1', purpose: 'project' });
    t.bridge.handleRenderer({ type: 'pick-folder', id: 'p2', purpose: 'export' });
    t.bridge.handleRenderer({ type: 'pick-folder', id: 'p3' }); // no purpose: a project pick
    await flush();
    expect(await t.send('v1', { type: 'set_vault_settings', settings: { folder: 'C:\\Notas' } })).toMatchObject({ ok: false, error: 'escolha a pasta pelo seletor do Jarbas' });
    expect(t.requests).toEqual([]);
    t.bridge.handleRenderer({ type: 'pick-folder', id: 'p4', purpose: 'vault' });
    await flush();
    expect((await t.send('v2', { type: 'set_vault_settings', settings: { folder: 'C:\\Notas' } }))?.ok).toBe(true);
    expect(t.requests.map((r) => r.type)).toEqual(['set_vault_settings']);
  });

  it('the automatic memory is a plain switch: on or off is forwarded as it comes, with no native dialog (the bridge has no option for one)', async () => {
    const t = await setup();
    for (const [i, memoriaAuto] of (['automatica', 'off', 'automatica', 'off'] as const).entries()) {
      expect((await t.send(`m${i}`, { type: 'set_vault_settings', settings: { memoriaAuto } }))?.ok).toBe(true);
    }
    expect(t.requests.map((r) => r.type)).toEqual(['set_vault_settings', 'set_vault_settings', 'set_vault_settings', 'set_vault_settings']);
  });

  it('the old acknowledgement field is no longer part of the settings: the renderer message is refused', async () => {
    const t = await setup();
    expect((await t.send('a', { type: 'set_vault_settings', settings: { memoriaAuto: 'automatica', acknowledgeAuto: true } } as never))?.ok).toBe(false);
    expect(t.requests).toEqual([]);
  });

  it('the renderer cannot smuggle an unknown field into the settings', async () => {
    const t = await setup();
    expect((await t.send('u', { type: 'set_vault_settings', settings: { origin: 'brain' } }))?.ok).toBe(false);
    expect(t.requests).toEqual([]);
  });
});
