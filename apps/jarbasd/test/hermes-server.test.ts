import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeAdapterFactory } from '@jarbas/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningDaemon, startDaemon } from '../src/daemon';
import { createHermesBridge } from '../src/hermes-bridge';
import { HERMES_BRIDGE_UNAVAILABLE } from '../src/hermes-service';
import { connect } from './helpers/client';

// The interface's hermes_* / bridge_* requests against a FAKE hermes (fixtures/fake-hermes.mjs): the real CLI is never run.
const FAKE = fileURLToPath(new URL('./fixtures/fake-hermes.mjs', import.meta.url));
const dirs: string[] = [];
const daemons: RunningDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-hermes-srv-'));
  dirs.push(base);
  return base;
}

async function boot(base: string, withBridge = true) {
  const d = await startDaemon({
    dataDir: path.join(base, 'data'),
    factories: { pty: new FakeAdapterFactory({ echo: true }) },
    notify: async () => {},
    ...(withBridge ? { hermes: createHermesBridge({ binary: { file: process.execPath, args: [FAKE] }, tmpDir: base }) } : {}),
  });
  daemons.push(d);
  return d;
}

describe('bridge requests', () => {
  it('without a bridge: bridges_state says unavailable and the others fail with the same fixed reason', async () => {
    const d = await boot(tmp(), false);
    const ctl = await connect(d.port, d.controlToken);
    expect(await ctl.request({ type: 'bridges_state' })).toEqual({ hermes: { available: false, reason: HERMES_BRIDGE_UNAVAILABLE } });
    expect(await ctl.request({ type: 'bridge_waits' })).toEqual({ waits: [] });
    expect(await ctl.request({ type: 'bridge_cancel', id: 'x' })).toBeNull();
    for (const req of [
      { type: 'hermes_profiles' },
      { type: 'hermes_sessions', profile: 'trabalho' },
      { type: 'hermes_ask', profile: 'trabalho', text: 'oi' },
    ] as const) {
      await expect(ctl.request(req), req.type).rejects.toThrow(HERMES_BRIDGE_UNAVAILABLE);
    }
    ctl.close();
  });

  it('lists, asks with the wait pushed to control clients only, audits as the user, and keeps the session across a restart', async () => {
    const base = tmp();
    const d = await boot(base);
    const ctl = await connect(d.port, d.controlToken);
    const reader = await connect(d.port, d.readToken);
    await reader.waitFor((m) => m.type === 'hello');
    expect(await ctl.request({ type: 'bridges_state' })).toEqual({ hermes: { available: true, version: '0.23.0' } });
    expect(await ctl.request({ type: 'hermes_profiles' })).toMatchObject({ profiles: [{ name: 'default' }, { name: 'trabalho' }, { name: 'work-bot' }] });
    expect(((await ctl.request({ type: 'hermes_sessions', profile: 'trabalho', limit: 2 })) as { sessions: unknown[] }).sessions).toHaveLength(2);
    const secret = 'texto-unico-91be\nsegunda linha';
    expect(await ctl.request({ type: 'hermes_ask', profile: 'trabalho', text: secret })).toEqual({
      reply: `resposta para: ${secret}`,
      sessionId: '20261116_000000_fake',
      continued: false,
    });
    await ctl.waitFor((m) => m.type === 'bridge_wait' && m.wait.state === 'done');
    expect(ctl.messages.filter((m) => m.type === 'bridge_wait')).toHaveLength(2);
    expect(await ctl.request({ type: 'bridge_waits' })).toEqual({ waits: [] });
    expect(await ctl.request({ type: 'bridge_cancel', id: 'nada' })).toBeNull();
    await expect(reader.request({ type: 'hermes_ask', profile: 'trabalho', text: 'oi' })).rejects.toThrow('forbidden');
    expect(reader.messages.filter((m) => m.type === 'bridge_wait')).toEqual([]);
    const rows = d.audit.list().filter((a) => a.action === 'ui_hermes');
    expect(rows.map((a) => a.actor)).toEqual(['user', 'user', 'user', 'user']);
    expect(JSON.stringify(d.audit.list())).not.toContain('texto-unico-91be');
    ctl.close();
    reader.close();

    await d.shutdown();
    daemons.splice(daemons.indexOf(d), 1);
    const again = await boot(base);
    const ctl2 = await connect(again.port, again.controlToken);
    expect(await ctl2.request({ type: 'hermes_ask', profile: 'trabalho', text: 'oi', sessao: 'anterior' })).toMatchObject({
      sessionId: '20261116_000000_fake',
      continued: true,
    });
    ctl2.close();
  }, 60_000);
});
