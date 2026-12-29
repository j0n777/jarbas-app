import { describe, expect, it } from 'vitest';
import { createApi } from '../../src/preload/api';
import { IPC_MAIN_TO_RENDERER, IPC_RENDERER_TO_MAIN } from '../../src/shared/ipc';

function fakeIpc() {
  const sent: Array<[string, unknown]> = [];
  const listeners = new Map<string, Set<(e: unknown, m: unknown) => void>>();
  return {
    sent,
    listeners,
    ipc: {
      send: (ch: string, m: unknown) => void sent.push([ch, m]),
      on: (ch: string, l: (e: unknown, m: unknown) => void) => void (listeners.get(ch) ?? listeners.set(ch, new Set()).get(ch)!).add(l),
      removeListener: (ch: string, l: (e: unknown, m: unknown) => void) => void listeners.get(ch)?.delete(l),
    },
    deliver: (m: unknown) => {
      for (const l of listeners.get(IPC_MAIN_TO_RENDERER) ?? []) l({}, m);
    },
  };
}

describe('preload api', () => {
  it('validates before sending: allowed messages go out on the one channel, anything else is dropped', () => {
    const f = fakeIpc();
    const api = createApi(f.ipc, () => {});
    api.send({ type: 'request', id: 'r1', req: { type: 'list_sessions' } });
    api.send({ type: 'request', id: 'r2', req: { type: 'shutdown' } } as never);
    api.send({ type: 'bogus' } as never);
    expect(f.sent).toEqual([[IPC_RENDERER_TO_MAIN, { type: 'request', id: 'r1', req: { type: 'list_sessions' } }]]);
  });

  it('validates on receipt and supports unsubscribe', () => {
    const f = fakeIpc();
    const api = createApi(f.ipc, () => {});
    const got: unknown[] = [];
    const off = api.on((m) => got.push(m));
    f.deliver({ type: 'conn', state: 'open' });
    f.deliver({ type: 'conn', state: 'hacked' });
    f.deliver({ type: 'push', msg: { type: 'response', reqId: 'x', result: 1 } });
    off();
    f.deliver({ type: 'conn', state: 'open' });
    expect(got).toEqual([{ type: 'conn', state: 'open' }]);
  });

  it('a throwing subscriber does not break delivery to others', () => {
    const f = fakeIpc();
    const api = createApi(f.ipc, () => {});
    const got: unknown[] = [];
    api.on(() => {
      throw new Error('x');
    });
    api.on((m) => got.push(m));
    f.deliver({ type: 'conn', state: 'open' });
    expect(got.length).toBe(1);
  });
});
