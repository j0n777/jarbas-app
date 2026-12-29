import { describe, expect, it } from 'vitest';
import { OutputBus } from '../../src/renderer/state/output';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import { Store } from '../../src/renderer/state/store';
import type { UiAction } from '../../src/renderer/state/types';
import type { MainToRenderer } from '../../src/shared/ipc';

const session = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  nodeId: 'n',
  role: 'worker' as const,
  status: 'running' as const,
  createdAt: 1,
  updatedAt: 1,
  kind: 'pty' as const,
  preset: 'shell',
  projectRoot: 'C:\\p',
  title: 'T',
  ...over,
});
const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg }) as MainToRenderer;
const ev = (seq: number, event: unknown, sessionId = 's1'): MainToRenderer => push({ type: 'event', stored: { seq, sessionId, ts: 1000 + seq, event } });
const stamped = (at: number, action: UiAction): UiAction => ({ type: 'ui:at', at, action });
const health = (lastSeq: number) => ({ uptimeMs: 1, activeSessions: 0, lastSeq, protocolVersion: 4 });

/** A store with a manual scheduler. */
function harness() {
  const sent: { id: string; type: string }[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const store = new Store((m) => {
    const x = m as { id: string; req: { type: string } };
    sent.push({ id: x.id, type: x.req.type });
  }, {
    now: () => 5000,
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
  });
  const live = () => timers.filter((t) => !t.cancelled);
  const answer = (type: string, ok: boolean, result?: unknown) => {
    const m = [...sent].reverse().find((s) => s.type === type);
    if (!m) throw new Error(`no ${type} request`);
    store.handle({ type: 'response', id: m.id, ok, result, error: ok ? undefined : 'boom' });
  };
  return { store, sent, timers, live, answer };
}

describe('reducer purity', () => {
  it('uses the stamped time, never the clock', () => {
    const s = reduce(initialState, stamped(777, push({ type: 'brain_message', text: 'x', final: true })));
    expect(s.conversation[0]?.at).toBe(777);
    const again = reduce(initialState, stamped(777, push({ type: 'brain_message', text: 'x', final: true })));
    expect(again).toEqual(s);
  });

  it('Store stamps the time on brain messages', () => {
    const h = harness();
    h.store.handle(push({ type: 'brain_message', text: 'x', final: true }) as MainToRenderer);
    expect(h.store.getState().conversation[0]?.at).toBe(5000);
  });

  it('expired approvals are pruned before the cap evicts live ones', () => {
    let s = initialState;
    for (let i = 0; i < 100; i++) {
      s = reduce(s, stamped(10, push({ type: 'brain_request', request: { id: `old${i}`, action: 'spawn_session', summary: 's', createdAt: 1, expiresAt: 50 } })));
    }
    s = reduce(s, stamped(100, push({ type: 'brain_request', request: { id: 'fresh', action: 'spawn_session', summary: 's', createdAt: 1, expiresAt: 500 } })));
    expect(s.approvals.map((r) => r.id)).toEqual(['fresh']);
  });
});

describe('sessions_loaded', () => {
  it('drops claudeAsks of missing or terminal sessions', () => {
    let s = reduce(initialState, push({ type: 'session_update', session: session({ id: 'a' }) }));
    s = reduce(s, push({ type: 'session_update', session: session({ id: 'b' }) }));
    for (const id of ['a', 'b', 'gone']) {
      s = reduce(s, ev(1, { type: 'permission_request', request: { id: `p-${id}`, tool: 'Bash', input: {}, summary: '' } }, id));
    }
    expect(s.claudeAsks).toHaveLength(3);
    s = reduce(s, { type: 'ui:sessions_loaded', sessions: [session({ id: 'a' }), session({ id: 'b', status: 'done' })] });
    expect(s.claudeAsks.map((a) => a.sessionId)).toEqual(['a']);
  });

  it('terminal sessions stay in state until a re-list or an explicit close', () => {
    let s = reduce(initialState, push({ type: 'session_update', session: session({ status: 'done' }) }));
    expect(s.sessions.s1).toBeDefined();
    s = reduce(s, { type: 'ui:close_session', sessionId: 's1' });
    expect(s.sessions.s1).toBeUndefined();
    s = reduce(s, push({ type: 'session_update', session: session({ status: 'done' }) }));
    s = reduce(s, { type: 'ui:sessions_loaded', sessions: [] });
    expect(s.sessions).toEqual({});
  });
});

describe('output bounds', () => {
  it('clears buffers of sessions no longer present after a re-list', () => {
    const h = harness();
    h.store.handle({ type: 'conn', state: 'open' });
    h.answer('list_sessions', true, [session({ id: 'a' }), session({ id: 'b' })]);
    h.store.handle(ev(1, { type: 'output', stream: 'stdout', text: 'aaa' }, 'a'));
    h.store.handle(ev(2, { type: 'output', stream: 'stdout', text: 'bbb' }, 'b'));
    h.store.handle({ type: 'conn', state: 'reconnecting' });
    h.store.handle({ type: 'conn', state: 'open' });
    h.answer('list_sessions', true, [session({ id: 'a' })]);
    expect(h.store.output.bufferedUnits('a')).toBe(3);
    expect(h.store.output.bufferedUnits('b')).toBe(0);
  });

  it('keeps buffers of at most the 10 most recent terminal sessions', () => {
    const h = harness();
    for (let i = 0; i < 12; i++) {
      h.store.handle(push({ type: 'session_update', session: session({ id: `t${i}`, status: 'done', updatedAt: 100 + i }) }));
      h.store.handle(ev(i + 1, { type: 'output', stream: 'stdout', text: 'x' }, `t${i}`));
    }
    h.store.handle(push({ type: 'session_update', session: session({ id: 'live', status: 'running' }) }));
    h.store.handle(ev(50, { type: 'output', stream: 'stdout', text: 'x' }, 'live'));
    const kept = Array.from({ length: 12 }, (_, i) => h.store.output.bufferedUnits(`t${i}`)).map((n, i) => (n > 0 ? i : -1)).filter((i) => i >= 0);
    expect(kept).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(h.store.output.bufferedUnits('live')).toBe(1);
  });

  it('closing a session clears its buffer', () => {
    const h = harness();
    h.store.handle(push({ type: 'session_update', session: session({ status: 'done' }) }));
    h.store.handle(ev(1, { type: 'output', stream: 'stdout', text: 'abc' }));
    h.store.dispatch({ type: 'ui:close_session', sessionId: 's1' });
    expect(h.store.output.bufferedUnits('s1')).toBe(0);
  });

  it('subscribe registers the listener before the backlog and survives a throwing callback', () => {
    const bus = new OutputBus();
    bus.publish('s', 1, 'a');
    const seen: string[] = [];
    bus.subscribe('s', (t) => {
      seen.push(t);
      if (t === 'a') throw new Error('boom');
    });
    bus.publish('s', 2, 'b');
    expect(seen).toEqual(['a', 'b']);
  });

  it('resets seq tracking when the daemon reports a lower lastSeq than ours', () => {
    const h = harness();
    h.store.handle({ type: 'conn', state: 'open' });
    h.store.handle(ev(90, { type: 'output', stream: 'stdout', text: 'old' }));
    h.store.handle(ev(91, { type: 'status', status: 'running' }));
    h.store.handle({ type: 'conn', state: 'reconnecting' });
    h.store.handle({ type: 'conn', state: 'open' });
    h.answer('health', true, health(3)); // DB was reset
    h.store.handle(ev(1, { type: 'output', stream: 'stdout', text: 'new' }));
    expect(h.store.getState().lastSeq).toEqual({});
    let got = '';
    h.store.subscribeOutput('s1', (t) => (got += t));
    expect(got).toBe('oldnew');
  });

  it('keeps seq tracking when the daemon lastSeq is not lower', () => {
    const h = harness();
    h.store.handle({ type: 'conn', state: 'open' });
    h.store.handle(ev(90, { type: 'status', status: 'running' }));
    h.store.handle({ type: 'conn', state: 'reconnecting' });
    h.store.handle({ type: 'conn', state: 'open' });
    h.answer('health', true, health(95));
    expect(h.store.getState().lastSeq.s1).toBe(90);
  });
});

describe('re-list failure handling', () => {
  it('namespaces request ids', () => {
    const h = harness();
    h.store.handle({ type: 'conn', state: 'open' });
    expect(h.sent.every((s) => s.id.startsWith('state:'))).toBe(true);
  });

  it('retries with exponential backoff capped at 30s, flags syncError, and clears on success', () => {
    const h = harness();
    h.store.handle({ type: 'conn', state: 'open' });
    expect(h.store.getState().syncError).toBe(false);
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      h.answer('list_sessions', false);
      expect(h.store.getState().syncError).toBe(true);
      const t = h.live().at(-1);
      expect(t).toBeDefined();
      delays.push((t as { ms: number }).ms);
      const before = h.sent.length;
      (t as { fn: () => void }).fn();
      expect(h.sent.length).toBe(before + 1);
      expect(h.sent.at(-1)?.type).toBe('list_sessions');
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    h.answer('list_sessions', true, [session()]);
    for (const type of ['list_projects', 'list_brain_requests', 'list_permission_cards']) h.answer(type, true, []);
    h.answer('health', true, health(0));
    expect(h.store.getState().syncError).toBe(false);
  });

  it('treats an invalid payload as a failure', () => {
    const h = harness();
    h.store.handle({ type: 'conn', state: 'open' });
    h.answer('list_sessions', true, 'garbage');
    h.answer('list_projects', true, [{ nope: 1 }]);
    h.answer('list_brain_requests', true, { not: 'array' });
    h.answer('health', true, { bad: true });
    expect(h.store.getState().syncError).toBe(true);
    expect(h.store.getState().sessions).toEqual({});
    expect(h.live()).toHaveLength(4);
  });

  it('clears pending and cancels retries when the connection leaves open', () => {
    const h = harness();
    h.store.handle({ type: 'conn', state: 'open' });
    const staleId = h.sent.find((s) => s.type === 'list_sessions')?.id as string;
    h.answer('list_projects', false);
    expect(h.live()).toHaveLength(1);
    h.store.handle({ type: 'conn', state: 'reconnecting' });
    expect(h.live()).toHaveLength(0);
    // an answer to the old connection's request is ignored
    h.store.handle({ type: 'response', id: staleId, ok: true, result: [session()] });
    expect(h.store.getState().sessions).toEqual({});
    // and the next open starts fresh at the base delay
    h.store.handle({ type: 'conn', state: 'open' });
    h.answer('list_sessions', false);
    expect(h.live().at(-1)?.ms).toBe(1000);
  });

  it('a throwing send or listener does not break the store', () => {
    const store = new Store(() => {
      throw new Error('send failed');
    }, { now: () => 1, schedule: () => () => undefined });
    store.subscribe(() => {
      throw new Error('listener failed');
    });
    expect(() => store.handle({ type: 'conn', state: 'open' })).not.toThrow();
    expect(store.getState().conn).toBe('open');
  });
});
