import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerMessage } from '@jarbas/protocol';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import type { GrokFetch } from '../src/grok-bridge';
import { createRemoteBridges, GROK_BRIDGE_UNAVAILABLE, GROK_KEY_NEEDS_URL, memoryBridgeStore, MUSE_BRIDGE_UNAVAILABLE, type RemoteBridges } from '../src/remote-bridges';
import { connect } from './helpers/client';

// A fake fetch and a fake muse-assistant (fixtures/fake-muse-mcp.mjs): nothing here leaves this computer.
const FAKE_MUSE = fileURLToPath(new URL('./fixtures/fake-muse-mcp.mjs', import.meta.url));
const URL_A = 'https://hooks.example.com/routine/abc';
const URL_B = 'https://other.example.com/routine/xyz';
const KEY = 'chave-secreta-de-teste-0001';
const TEXT = 'texto-unico-77aa\nsegunda linha';

const open: RemoteBridges[] = [];
const daemons: RunningDaemon[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const b of open.splice(0)) await b.dispose();
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function setup(fetchImpl: GrokFetch = async () => new Response('', { status: 200 })) {
  const fetch = vi.fn(fetchImpl);
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const sent: ServerMessage[] = [];
  const store = memoryBridgeStore();
  const b = createRemoteBridges({
    store,
    audit: (actor, action, detail) => audits.push({ actor, action, detail }),
    broadcast: (m) => sent.push(m),
    log: () => {},
    grok: { fetch },
    muse: { binary: { file: process.execPath, args: [FAKE_MUSE, '--variant=message'] } },
  });
  open.push(b);
  const waits = () => sent.filter((m): m is Extract<ServerMessage, { type: 'bridge_wait' }> => m.type === 'bridge_wait').map((m) => m.wait);
  return { b, fetch, audits, sent, store, waits };
}

describe('Grok Bot service', () => {
  it('starts off, unconfigured and without a key; nothing is sent', async () => {
    const { b, fetch } = setup();
    expect(b.grok.status()).toMatchObject({ enabled: false, configured: false, hasKey: false });
    expect(b.grok.availability().available).toBe(false);
    await expect(b.grok.send('user', 'oi')).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a key before the address, and an address that is not public https', async () => {
    const { b } = setup();
    expect(() => b.grok.setKey(KEY)).toThrow(GROK_KEY_NEEDS_URL);
    for (const webhookUrl of ['http://hooks.example.com/x', 'https://127.0.0.1/x', 'https://u:p@hooks.example.com/x']) {
      await expect(b.grok.configure({ webhookUrl }), webhookUrl).rejects.toThrow('endereço inválido');
    }
    expect(b.grok.status().configured).toBe(false);
  });

  it('sends with one wait and audits neither the text, the key nor the address', async () => {
    const { b, fetch, audits, store, waits } = setup();
    await b.grok.configure({ enabled: true, webhookUrl: URL_A });
    b.grok.setKey(KEY);
    expect(b.grok.availability()).toEqual({ available: true });
    expect(await b.grok.send('brain', TEXT)).toMatchObject({ callback: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(waits().map((w) => [w.bridge, w.origin, w.state])).toEqual([['grok', 'brain', 'waiting'], ['grok', 'brain', 'done']]);
    expect(b.waits()).toEqual([]);
    const trail = JSON.stringify(audits);
    for (const secret of ['texto-unico', KEY, 'hooks.example.com']) expect(trail).not.toContain(secret);
    expect(store.get('grok_settings')).not.toContain(KEY);
  });

  it('another address drops the key: it is never sent to a place it was not given for', async () => {
    const { b, fetch } = setup();
    await b.grok.configure({ enabled: true, webhookUrl: URL_A });
    b.grok.setKey(KEY);
    await b.grok.configure({ enabled: false });
    expect(b.grok.status().hasKey).toBe(true);
    await b.grok.configure({ enabled: true, webhookUrl: URL_B });
    expect(b.grok.status().hasKey).toBe(false);
    await expect(b.grok.send('user', 'oi')).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a cancelled send ends the wait as cancelled and warns the run may have started', async () => {
    const { b, waits } = setup((_u, init) => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
    await b.grok.configure({ enabled: true, webhookUrl: URL_A });
    b.grok.setKey(KEY);
    const sending = b.grok.send('user', 'oi');
    const failed = expect(sending).rejects.toThrow('pode ter começado');
    await vi.waitFor(() => expect(b.waits()).toHaveLength(1));
    expect(b.cancel(b.waits()[0]!.id)).toBe(true);
    await failed;
    expect(waits().at(-1)?.state).toBe('cancelled');
    expect(b.cancel('nada')).toBe(false);
  });
});

describe('Muse service', () => {
  it('is off until the user turns it on, and never runs the tool while off', async () => {
    const { b } = setup();
    expect((await b.muse.status()).enabled).toBe(false);
    expect((await b.muse.availability()).available).toBe(false);
    await expect(b.muse.ask('user', 'oi')).rejects.toThrow();
  });

  it('asks, shows the wait and audits no content', async () => {
    const { b, audits, waits } = setup();
    await b.muse.setEnabled(true);
    expect(await b.muse.availability()).toEqual({ available: true });
    const r = await b.muse.ask('brain', TEXT, { thread: 'conversa-1' });
    expect(r.reply).toContain('texto-unico-77aa');
    expect(b.muse.lastThread()).toBe(r.thread);
    expect(waits().map((w) => [w.bridge, w.state])).toEqual([['muse', 'waiting'], ['muse', 'done']]);
    expect(JSON.stringify(audits)).not.toContain('texto-unico');
    await b.muse.setEnabled(false);
    await expect(b.muse.ask('user', 'oi')).rejects.toThrow();
  });
});

describe('daemon requests', () => {
  async function boot(base: string, on: boolean) {
    const fetch = vi.fn<GrokFetch>(async () => new Response('', { status: 200 }));
    const d = await startDaemon({
      dataDir: path.join(base, 'data'),
      factories: { pty: new FakeAdapterFactory({ echo: true }) },
      notify: async () => {},
      ...(on ? { remoteBridges: { grok: { fetch }, muse: { binary: { file: process.execPath, args: [FAKE_MUSE, '--variant=message'] } } } } : {}),
    });
    daemons.push(d);
    return { d, fetch };
  }
  const tmp = () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-remote-'));
    dirs.push(base);
    return base;
  };

  it('without the bridges (a test data dir) every request says so', async () => {
    const { d } = await boot(tmp(), false);
    const ctl = await connect(d.port, d.controlToken);
    await expect(ctl.request({ type: 'grok_send', text: 'oi' })).rejects.toThrow(GROK_BRIDGE_UNAVAILABLE);
    await expect(ctl.request({ type: 'muse_ask', text: 'oi' })).rejects.toThrow(MUSE_BRIDGE_UNAVAILABLE);
    expect(await ctl.request({ type: 'bridge_waits' })).toEqual({ waits: [] });
    ctl.close();
  });

  it('the settings survive a restart, the key does not, and a read client sees nothing', async () => {
    const base = tmp();
    const { d, fetch } = await boot(base, true);
    const ctl = await connect(d.port, d.controlToken);
    const reader = await connect(d.port, d.readToken);
    await reader.waitFor((m) => m.type === 'hello');
    await ctl.request({ type: 'grok_settings_set', patch: { enabled: true, webhookUrl: URL_A } });
    const status = await ctl.request({ type: 'grok_set_key', value: KEY });
    expect(JSON.stringify(status)).not.toContain(KEY);
    await ctl.request({ type: 'grok_send', text: TEXT });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await ctl.request({ type: 'bridges_state' })).toMatchObject({ grok: { available: true }, muse: { available: false } });
    await expect(reader.request({ type: 'grok_send', text: 'oi' })).rejects.toThrow('forbidden');
    expect(reader.messages.filter((m) => m.type === 'bridge_wait' || m.type === 'grok_reply')).toEqual([]);
    const trail = JSON.stringify(d.audit.list());
    expect(trail).toContain('ui_grok');
    for (const secret of ['texto-unico', KEY, 'hooks.example.com']) expect(trail).not.toContain(secret);
    ctl.close();
    reader.close();
    await d.shutdown();
    daemons.splice(daemons.indexOf(d), 1);

    const again = await boot(base, true);
    const ctl2 = await connect(again.d.port, again.d.controlToken);
    expect(await ctl2.request({ type: 'grok_status' })).toMatchObject({ enabled: true, configured: true, hasKey: false });
    ctl2.close();
  }, 60_000);
});
