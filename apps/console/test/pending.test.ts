import type { StoredEvent } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { PendingTracker, collectSessionOutput, askHint } from '../src/pending';

let seq = 0;
const ev = (sessionId: string, event: StoredEvent['event']): StoredEvent => ({ seq: ++seq, sessionId, ts: 1, event });
const ask = (sessionId: string, id: string) => ev(sessionId, { type: 'permission_request', request: { id, tool: 'Bash', input: {}, summary: 's' } });

describe('PendingTracker', () => {
  it('tracks requests until resolved or the session ends', () => {
    const t = new PendingTracker();
    t.apply(ask('s1', 'r1'));
    t.apply(ask('s1', 'r2'));
    t.apply(ask('s2', 'r3'));
    expect(t.list().map((p) => p.id)).toEqual(['r1', 'r2', 'r3']);
    t.apply(ev('s1', { type: 'permission_resolved', requestId: 'r1', decision: { behavior: 'allow' }, decidedBy: 'user' }));
    expect(t.list().map((p) => p.id)).toEqual(['r2', 'r3']);
    t.apply(ev('s1', { type: 'status', status: 'stopped' }));
    expect(t.list().map((p) => p.id)).toEqual(['r3']);
    expect(t.forSession('s2')).toHaveLength(1);
  });
});

describe('collectSessionOutput', () => {
  const out = (sid: string, text: string) => ev(sid, { type: 'output', stream: 'stdout', text });

  it('pages with hasMore, filters by session and keeps the last events', async () => {
    const pages = [
      { events: [out('a', '1'), out('b', 'x'), out('a', '2')], hasMore: true },
      { events: [out('a', '3'), out('b', 'y')], hasMore: true },
      { events: [out('a', '4')], hasMore: false },
    ];
    const calls: number[] = [];
    const res = await collectSessionOutput(async (sinceSeq) => {
      calls.push(sinceSeq);
      return pages[calls.length - 1] as { events: StoredEvent[]; hasMore: boolean };
    }, 'a', 3, { startSeq: 0 });
    expect(res.map((e) => (e.event.type === 'output' ? e.event.text : ''))).toEqual(['2', '3', '4']);
    expect(calls).toHaveLength(3);
    expect(calls[1]).toBe((pages[0]?.events.at(-1) as StoredEvent).seq);
  });

  it('caps the number of pages', async () => {
    let n = 0;
    await collectSessionOutput(async () => ({ events: [out('a', String(++n))], hasMore: true }), 'a', 5, { startSeq: 0, maxPages: 4 });
    expect(n).toBe(4);
  });
});

describe('askHint', () => {
  it('sends Claude terminal asks to attach and never suggests approve for them', () => {
    const hint = askHint('claude', 'abcd1234', 'tu1');
    expect(hint).toMatch(/responda no attach/);
    expect(hint).toContain('attach abcd1234');
    expect(hint).not.toMatch(/approve/);
  });

  it('keeps approve/deny for manager-level asks', () => {
    expect(askHint('codex', 'abcd1234', 'p1')).toMatch(/approve abcd1234 p1/);
    expect(askHint(undefined, 'abcd1234', 'p1')).toMatch(/approve abcd1234 p1/);
  });
});
