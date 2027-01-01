import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { ClientRequest, JarbasClientOptions } from '@jarbas/client';
import { describe, expect, it } from 'vitest';
import { Bridge } from '../../src/main/bridge';
import { tailscaleExe } from '../../src/main/remote/system';
import { RENDERER_TYPES_FOR } from '../../src/main/windows/routing';
import { DEFAULT_LAYOUT, type MainToRenderer } from '../../src/shared/ipc';
import { RemoteUiMessages } from '../../src/shared/remote-ipc';
import { Pc, REMOTE_TOKEN, tick } from './remote-kit';

const CONTROL = 'C'.repeat(43);
const READ = 'R'.repeat(43);

describe('the gateway and the daemon credentials', () => {
  it('only main\'s control client asks for the credential; the gateway gets that one and never the control token', async () => {
    const asked: { token: string; req: ClientRequest }[] = [];
    const emitted: MainToRenderer[] = [];
    const main = (opts: JarbasClientOptions) => ({
      connect: async () => opts.onState('open'),
      request: async (req: ClientRequest) => {
        asked.push({ token: opts.token, req });
        if (req.type === 'remote_access_open') return { token: REMOTE_TOKEN };
        if (req.type === 'get_remote_risk') return { on: false };
        return req.type === 'health' ? { uptimeMs: 1, activeSessions: 0, lastSeq: 0, protocolVersion: 4 } : [];
      },
      close: () => {},
    });
    const bridge = new Bridge({
      emit: (m: MainToRenderer) => emitted.push(m),
      createClient: main,
      layout: { load: async () => DEFAULT_LAYOUT, save: async () => {} },
      pickFolder: async () => undefined,
      log: () => {},
      isDaemonAlive: () => true,
      onDaemonGone: () => {},
      onRetry: () => {},
    } as never);
    await bridge.attach({ port: 4321, controlToken: CONTROL, readToken: READ, external: false });

    const given: unknown[] = [];
    const pc = new Pc({
      access: {
        open: async () => {
          const r = await bridge.openRemoteAccess();
          given.push(r);
          return r;
        },
        close: () => bridge.closeRemoteAccess(),
        risk: () => bridge.getRemoteRisk(),
        setRisk: (on) => bridge.setRemoteRisk(on),
      },
    });
    await pc.on();
    await tick();
    expect(given).toEqual([{ port: 4321, token: REMOTE_TOKEN }]);
    expect(pc.daemon.opts.map((o) => [o.port, o.token])).toEqual([[4321, REMOTE_TOKEN]]);
    expect(asked.filter((a) => a.req.type === 'remote_access_open').map((a) => a.token)).toEqual([CONTROL]);
    expect(JSON.stringify([emitted, pc.gateway.view()])).not.toContain(REMOTE_TOKEN);
    await pc.gateway.handle({ type: 'remote_disable' });
    expect(asked.at(-1)).toMatchObject({ token: CONTROL, req: { type: 'remote_access_close' } });
    await pc.done();
  });

  it('no file of the gateway names a control or read token', () => {
    const dir = path.join(import.meta.dirname, '../../src/main/remote');
    for (const f of readdirSync(dir)) expect(readFileSync(path.join(dir, f), 'utf8'), f).not.toMatch(/controlToken|readToken|runtimeDir|loadRuntime/);
  });
});

describe('who may ask main', () => {
  it('only the canvas and dialogs windows send the "Celular" messages', () => {
    for (const schema of RemoteUiMessages) {
      const type = schema.shape.type.value;
      for (const kind of ['canvas', 'dialogs'] as const) expect(RENDERER_TYPES_FOR[kind].has(type), `${kind} ${type}`).toBe(true);
      for (const kind of ['dock', 'aura', 'session', 'hud', 'island'] as const) expect(RENDERER_TYPES_FOR[kind].has(type), `${kind} ${type}`).toBe(false);
    }
  });
});

describe('finding tailscale', () => {
  it('looks in Program Files and absolute PATH folders only', () => {
    const tried: string[] = [];
    expect(tailscaleExe({ PATH: ['.', 'bin', 'C:\\tools'].join(path.delimiter) }, (f) => (tried.push(f), false))).toBeUndefined();
    expect(tried).toEqual([path.join('C:\\Program Files\\Tailscale', 'tailscale.exe'), path.join('C:\\tools', 'tailscale.exe')]);
  });
});
