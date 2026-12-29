import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../src/store/audit-log';
import { Store } from '../src/store/store';

afterEach(() => vi.useRealTimers());

function setup() {
  const clock = { t: 1000 };
  const store = Store.open(':memory:');
  const audit = new AuditLog(store, () => clock.t);
  const rows = () => audit.list(1000).map((r) => ({ ts: r.ts, actor: r.actor, action: r.action, ...(JSON.parse(r.detail) as Record<string, unknown>) }) as Record<string, unknown>);
  return { clock, store, audit, rows };
}

describe('AuditLog burst aggregation', () => {
  it('send_keys: the first event at once, the rest of the window in one row with count, bytes, first and last time', () => {
    const { clock, audit, rows } = setup();
    for (const [t, bytes] of [[1000, 1], [2000, 2], [3000, 3], [4000, 4]] as const) {
      clock.t = t;
      audit.record('user', 'send_keys', { sessionId: 's1', bytes });
    }
    expect(rows()).toEqual([{ ts: 1000, actor: 'user', action: 'send_keys', sessionId: 's1', bytes: 1 }]);
    audit.flush();
    expect(rows()[1]).toEqual({ ts: 4000, actor: 'user', action: 'send_keys', sessionId: 's1', bytes: 9, count: 3, firstTs: 2000, lastTs: 4000 });
    audit.flush();
    expect(rows()).toHaveLength(2);
  });

  it('a new window starts with a row of its own and closes the old one; sessions and actors do not mix', () => {
    const { clock, audit, rows } = setup();
    audit.record('user', 'send_keys', { sessionId: 's1', bytes: 1 });
    audit.record('user', 'send_keys', { sessionId: 's2', bytes: 1 });
    audit.record('system', 'send_keys', { sessionId: 's1', bytes: 1 });
    audit.record('user', 'send_keys', { sessionId: 's1', bytes: 5 });
    clock.t = 1000 + 60_000;
    audit.record('user', 'send_keys', { sessionId: 's1', bytes: 7 });
    expect(rows().map((r) => [r.sessionId, r.actor, r.bytes, r.count])).toEqual([
      ['s1', 'user', 1, undefined],
      ['s2', 'user', 1, undefined],
      ['s1', 'system', 1, undefined],
      ['s1', 'user', 5, 1],
      ['s1', 'user', 7, undefined],
    ]);
  });

  it('a quiet burst is written when its window ends, without another event', () => {
    vi.useFakeTimers();
    const { audit, rows } = setup();
    audit.record('system', 'external_index_scan', { sessions: 3, ms: 5, partial: false });
    audit.record('system', 'external_index_scan', { sessions: 4, ms: 6, partial: false });
    audit.record('system', 'external_index_scan', { sessions: 4, ms: 7, partial: true });
    expect(rows()).toHaveLength(2); // a partial round is its own burst
    vi.advanceTimersByTime(3_600_000);
    expect(rows()[2]).toMatchObject({ sessions: 4, ms: 6, count: 1 });
    expect(rows()).toHaveLength(3);
  });

  it('refusal_budget refusals collapse across tools; every other refusal keeps its own row', () => {
    const { audit, rows } = setup();
    for (const tool of ['a', 'b', 'c']) audit.record('brain', 'brain_refused', { tool, code: 'refusal_budget' });
    for (const tool of ['a', 'a']) audit.record('brain', 'brain_refused', { tool, code: 'invalid_args' });
    audit.flush();
    expect(rows().map((r) => [r.code, r.tool, r.count])).toEqual([
      ['refusal_budget', 'a', undefined],
      ['invalid_args', 'a', undefined],
      ['invalid_args', 'a', undefined],
      ['refusal_budget', 'c', 2],
    ]);
  });

  it('a closed store never throws from the window timer', () => {
    vi.useFakeTimers();
    const { store, audit } = setup();
    audit.record('user', 'send_keys', { sessionId: 's', bytes: 1 });
    audit.record('user', 'send_keys', { sessionId: 's', bytes: 1 });
    store.close();
    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow();
  });
});
