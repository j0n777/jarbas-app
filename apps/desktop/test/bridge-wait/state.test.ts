import type { BridgeWait } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { allowsHudRequest, allowsMessage } from '../../src/main/windows/routing';
import { reactorState } from '../../src/renderer/dock/model';
import { initialState, reduce, reduceWithEffects } from '../../src/renderer/state/reducers';
import { BRIDGE_EXPIRY_GRACE_MS, Store } from '../../src/renderer/state/store';
import type { UiAction, UiState } from '../../src/renderer/state/types';
import { type MainToRenderer, RendererRequest, type RendererToMainInput } from '../../src/shared/ipc';

const wait = (over: Partial<BridgeWait> = {}): BridgeWait => ({ id: 'w1', bridge: 'hermes', target: 'pesquisa', origin: 'brain', state: 'waiting', startedAt: 1000, limitMs: 80_000, ...over });
const push = (w: BridgeWait): MainToRenderer => ({ type: 'push', msg: { type: 'bridge_wait', wait: w } });
const run = (actions: UiAction[], from: UiState = { ...initialState, conn: 'open' }) => actions.reduce(reduce, from);
const ids = (s: UiState) => s.bridgeWaits.map((w) => w.id);

describe('bridge waits: state', () => {
  it('keeps two simultaneous waits and drops each one on its own final state', () => {
    let s = run([push(wait()), push(wait({ id: 'w2', bridge: 'muse' }))]);
    expect(ids(s)).toEqual(['w1', 'w2']);
    for (const state of ['done', 'timeout', 'failed', 'cancelled'] as const) expect(ids(run([push(wait({ state }))], s)), state).toEqual(['w2']);
    s = run([push(wait({ state: 'done' })), push(wait({ id: 'w2', bridge: 'muse', state: 'failed' }))], s);
    expect(ids(s)).toEqual([]);
  });

  it('ignores a repeated or late "waiting", also when the end came first', () => {
    expect(ids(run([push(wait()), push(wait())]))).toEqual(['w1']);
    expect(ids(run([push(wait()), push(wait({ state: 'done' })), push(wait())]))).toEqual([]);
    expect(ids(run([push(wait({ state: 'timeout' })), push(wait())]))).toEqual([]);
  });

  it('sanitizes the target, which is external data', () => {
    const s = run([push(wait({ target: 'a\u202eb\u0007' }))]);
    expect(s.bridgeWaits[0]!.target).not.toMatch(/[\u202e\u0007]/);
  });

  it('a daemon disconnect drops everything; reconnecting asks for the list again', () => {
    const down = run([push(wait()), push(wait({ id: 'w2', state: 'done' })), { type: 'conn', state: 'reconnecting' }]);
    expect(down.bridgeWaits).toEqual([]);
    expect(down.bridgeEnded).toEqual([]);
    const r = reduceWithEffects(down, { type: 'conn', state: 'open' });
    expect(r.effects.map((e) => e.type)).toContain('bridge_waits');
  });

  it('the list replaces what is there, without what already ended or is not waiting', () => {
    const s = run([push(wait({ id: 'gone' })), push(wait({ id: 'w3', state: 'done' })), { type: 'ui:bridge_waits_loaded', waits: [wait({ id: 'w2' }), wait({ id: 'w3' }), wait({ id: 'w4', state: 'done' })] }]);
    expect(ids(s)).toEqual(['w2']);
  });

  it('the reactor shows thinking only when nothing louder is going on', () => {
    expect(reactorState('idle', { waiting: true })).toBe('thinking');
    expect(reactorState('idle', { waiting: true, listening: true })).toBe('listening');
    expect(reactorState('idle', { waiting: true, speaking: true })).toBe('speaking');
    expect(reactorState('error', { waiting: true })).toBe('error');
    expect(reactorState('idle', { waiting: false })).toBe('idle');
  });
});

describe('bridge waits: store', () => {
  function setup(now = 1000) {
    const sent: RendererToMainInput[] = [];
    const timers: { ms: number; fn(): void; cancelled: boolean }[] = [];
    const store = new Store((m) => sent.push(m), {
      now: () => now,
      sync: new Set(['bridge_waits']),
      schedule: (fn, ms) => {
        const t = { ms, fn, cancelled: false };
        timers.push(t);
        return () => {
          t.cancelled = true;
        };
      },
    });
    store.handle({ type: 'conn', state: 'open' });
    return { store, sent, timers, ids: () => store.getState().bridgeWaits.map((w) => w.id) };
  }

  it('loads the list on connect and on reconnect', () => {
    const t = setup();
    const first = t.sent[0] as { id: string; req: { type: string } };
    expect(first.req.type).toBe('bridge_waits');
    t.store.handle({ type: 'response', id: first.id, ok: true, result: { waits: [wait()] } });
    expect(t.ids()).toEqual(['w1']);
    t.store.handle({ type: 'conn', state: 'reconnecting' });
    expect(t.ids()).toEqual([]);
    expect(t.timers[0]!.cancelled).toBe(true);
    t.store.handle({ type: 'conn', state: 'open' });
    expect(t.sent).toHaveLength(2);
  });

  it('a lost final push: the wait expires a little after its limit, and a late "waiting" stays out', () => {
    const t = setup(11_000);
    t.store.handle(push(wait()));
    expect(t.timers[0]!.ms).toBe(1000 + 80_000 + BRIDGE_EXPIRY_GRACE_MS - 11_000);
    t.timers[0]!.fn();
    expect(t.ids()).toEqual([]);
    t.store.handle(push(wait()));
    expect(t.ids()).toEqual([]);
  });

  it('a final push cancels the timer', () => {
    const t = setup();
    t.store.handle(push(wait()));
    t.store.handle(push(wait({ state: 'done' })));
    expect(t.timers).toHaveLength(1);
    expect(t.timers[0]!.cancelled).toBe(true);
  });
});

describe('bridge waits: routing', () => {
  it('the renderer may list and cancel; extra keys are refused', () => {
    expect(RendererRequest.safeParse({ type: 'bridge_waits' }).success).toBe(true);
    expect(RendererRequest.safeParse({ type: 'bridge_cancel', id: 'w1' }).success).toBe(true);
    expect(RendererRequest.safeParse({ type: 'bridge_cancel', id: 'w1', x: 1 }).success).toBe(false);
  });
  it('the HUD reads the waits and receives the push, and cannot cancel', () => {
    expect(allowsHudRequest('bridge_waits')).toBe(true);
    expect(allowsHudRequest('bridge_cancel')).toBe(false);
    expect(allowsMessage('hud', push(wait()))).toBe(true);
    for (const k of ['canvas', 'dock'] as const) expect(allowsMessage(k, push(wait())), k).toBe(true);
    expect(allowsMessage('session', push(wait()), 's1')).toBe(false);
    expect(allowsMessage('aura', push(wait()))).toBe(false);
  });
});
