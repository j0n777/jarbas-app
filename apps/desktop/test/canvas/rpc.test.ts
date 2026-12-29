import { describe, expect, it } from 'vitest';
import type { JarbasApi, MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';
import { createRpc } from '../../src/renderer/rpc';

function fakeApi() {
  const sent: RendererToMainInput[] = [];
  const subs = new Set<(m: MainToRenderer) => void>();
  const api: JarbasApi = {
    send: (m) => sent.push(m),
    on: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
  };
  return { api, sent, emit: (m: MainToRenderer) => subs.forEach((s) => s(m)) };
}

describe('rpc', () => {
  it('pickFolder sends pick-folder and resolves the path (undefined when cancelled)', async () => {
    const f = fakeApi();
    const rpc = createRpc(f.api);
    const p1 = rpc.pickFolder();
    const p2 = rpc.pickFolder();
    const [a, b] = f.sent as { type: string; id: string }[];
    expect(a).toEqual({ type: 'pick-folder', id: a!.id });
    f.emit({ type: 'response', id: a!.id, ok: true, result: { path: 'C:/work/x' } });
    f.emit({ type: 'response', id: b!.id, ok: true, result: {} });
    await expect(p1).resolves.toBe('C:/work/x');
    await expect(p2).resolves.toBeUndefined();
  });

  it('sends a request with a unique id and resolves with its response', async () => {
    const f = fakeApi();
    const rpc = createRpc(f.api);
    const p1 = rpc.request({ type: 'list_sessions' });
    const p2 = rpc.request({ type: 'health' });
    const [a, b] = f.sent as { id: string }[];
    expect(a!.id).not.toBe(b!.id);
    expect(a!.id.startsWith('ui:')).toBe(true);
    f.emit({ type: 'response', id: b!.id, ok: true, result: 2 });
    f.emit({ type: 'response', id: a!.id, ok: false, error: 'nope' });
    await expect(p2).resolves.toBe(2);
    await expect(p1).rejects.toThrow('nope');
  });

  it('ignores responses it did not ask for and times out', async () => {
    const f = fakeApi();
    let fire: (() => void) | undefined;
    const rpc = createRpc(f.api, {
      schedule: (fn) => {
        fire = fn;
        return () => {};
      },
    });
    const p = rpc.request({ type: 'health' }, 10);
    f.emit({ type: 'response', id: 'state:1', ok: true });
    fire!();
    await expect(p).rejects.toThrow(/tempo/);
  });

  it('a send that throws rejects instead of hanging', async () => {
    const rpc = createRpc({
      send: () => {
        throw new Error('ipc down');
      },
      on: () => () => {},
    });
    await expect(rpc.request({ type: 'health' })).rejects.toThrow('ipc down');
  });
});
