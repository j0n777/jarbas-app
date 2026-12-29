import { describe, expect, it, vi } from 'vitest';
import { EVENTS_URL, PUBLISHABLE_KEY, SIGNS_URL, type WorldRead, cleanText, parseSigns, pickHeadlines, readWorldFeed } from '../../src/main/world/feed';
import type { NewsFetch } from '../../src/main/world/get-text';
import { WORLD_FEED_MS, WorldFeedService } from '../../src/main/world/service';
import { HudWorld, MainToRenderer } from '../../src/shared/ipc';

let n = 0;
const row = (over: Record<string, unknown> = {}) => {
  n += 1;
  return { id: `r${n}`, title: `Manchete ${n}`, category: `C${n}`, location: 'Sudan', event_timestamp: new Date(Date.UTC(2026, 11, 25, 0, 0, n)).toISOString(), source_name: 'Al Jazeera', source_url: 'https://www.aljazeera.com/x', ...over };
};
const SIGNS = JSON.stringify({ generatedAt: '2026-12-25T06:00:00Z', omega: { level: 3 }, tension: { level: 4 }, signs: [] });
const answering = (by: Record<string, string | number | Error>): NewsFetch =>
  vi.fn(async (url: string) => {
    const v = by[url] ?? 404;
    if (v instanceof Error) throw v;
    return typeof v === 'number' ? new Response('x', { status: v }) : new Response(v);
  });
const signal = new AbortController().signal;

describe('world feed: reading', () => {
  it('reads the indexes and the headlines; only the events request carries the publishable key', async () => {
    const fetch = answering({ [SIGNS_URL]: SIGNS, [EVENTS_URL]: JSON.stringify([row({ title: 'Um', event_timestamp: '2026-12-25T05:47:58+00:00' })]) });
    expect(await readWorldFeed(fetch, signal)).toEqual({ index: { omega: 3, tension: 4 }, headlines: [{ title: 'Um', place: 'Sudan', at: Date.parse('2026-12-25T05:47:58+00:00') }] });
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls.map((c) => c[0])).toEqual([SIGNS_URL, EVENTS_URL]);
    expect(calls[0]![1]).toMatchObject({ redirect: 'error', headers: { accept: 'application/json' } });
    expect(calls[0]![1].headers).not.toHaveProperty('apikey');
    expect(calls[1]![1]).toMatchObject({ redirect: 'error', headers: { apikey: PUBLISHABLE_KEY } });
  });

  it('one source failing leaves the other; malformed answers never reject', async () => {
    const events = JSON.stringify([row({ title: 'Um' })]);
    expect(await readWorldFeed(answering({ [SIGNS_URL]: new Error('dns'), [EVENTS_URL]: events }), signal)).toEqual({ headlines: [expect.objectContaining({ title: 'Um' })] });
    expect(await readWorldFeed(answering({ [SIGNS_URL]: SIGNS, [EVENTS_URL]: 500 }), signal)).toEqual({ index: { omega: 3, tension: 4 } });
    for (const bad of ['', 'null', '[', '<html></html>', '{"message":"no"}']) expect(await readWorldFeed(answering({ [SIGNS_URL]: bad, [EVENTS_URL]: bad }), signal), bad).toEqual({});
  });

  it('wrong or missing fields are tolerated', () => {
    expect(parseSigns('{"omega":{"level":"3"},"tension":{"level":2}}')).toEqual({ tension: 2 });
    expect(parseSigns('{"omega":{"level":9}}')).toBeUndefined();
    const picked = pickHeadlines([null, 7, {}, row({ title: 42 }), row({ event_timestamp: 'ontem' }), row({ title: 'Ok', location: 5, category: null, source_name: null, source_url: 'não é url' })]);
    expect(picked).toEqual([{ title: 'Ok', at: expect.any(Number) }]);
  });

  it('hostile text is one plain capped line that fits the message to the HUD', () => {
    expect(cleanText('a\u0000b\u001b[31m\u202ec\r\n\td\u200b', 100)).toBe('a b [31mc d');
    expect(cleanText('\u0007 \n', 10)).toBeUndefined();
    expect(cleanText('ab😀', 3)).toBe('ab');
    const headlines = pickHeadlines([row({ title: `<b>x</b> ${'palavra '.repeat(500)}`, location: 'L'.repeat(900) })]);
    expect(headlines[0]!.title.length).toBeLessThanOrEqual(160);
    expect(headlines[0]!.place!.length).toBeLessThanOrEqual(60);
    expect(HudWorld.safeParse({ headlines, stale: false }).success).toBe(true);
    expect(MainToRenderer.safeParse({ type: 'hud_world', world: { headlines, stale: false, extra: 1 } }).success).toBe(false);
  });
});

describe('world feed: which headlines', () => {
  const titles = (rows: unknown[]) => pickHeadlines(rows).map((h) => h.title);

  it('newest first, no weather bulletin, no repeated title, 2 per category, 6 at most', () => {
    const bulletin = 'Flood Warning issued December 25 at 1:02AM EST by NWS Gray ME';
    const rows = [
      row({ title: 'a1', category: 'A' }),
      row({ title: 'a2', category: 'A' }),
      row({ title: 'a3', category: 'A' }),
      row({ title: bulletin, source_name: 'NWS', category: 'N' }),
      row({ title: 'b1', category: 'B' }),
      row({ title: 'B1', category: 'D' }),
      row({ title: 'c1', category: 'C' }),
      row({ title: 'd1', category: 'D' }),
      row({ title: 'e1', category: 'E' }),
      row({ title: 'f1', category: 'F' }),
    ];
    expect(titles(rows)).toEqual(['f1', 'e1', 'd1', 'c1', 'B1', 'a3']);
    expect(titles(rows.slice(0, 5))).toEqual(['b1', 'a3', 'a2']);
  });

  it('only bulletins: the newest rows instead of nothing', () => {
    const rows = [1, 2, 3].map((i) => row({ title: `Flood Warning ${i}`, source_name: 'NWS', category: 'N' }));
    expect(titles(rows)).toEqual(['Flood Warning 3', 'Flood Warning 2', 'Flood Warning 1']);
  });

  it("the site's own rule: chat channels and social posts are dropped", () => {
    const dropped = [{ source_name: '@canal' }, ...['https://t.me/x', 'https://telegram.me/x', 'https://web.telegram.org/x', 'https://x.com/a', 'https://mobile.twitter.com/a', 'https://T.ME./x'].map((source_url) => ({ source_url }))];
    expect(titles(dropped.map((d) => row(d)))).toEqual([]);
    expect(titles([row({ title: 'fica', source_url: 'https://netflix.com/x' })])).toEqual(['fica']);
  });
});

describe('world feed service', () => {
  const good: WorldRead = { index: { omega: 3 }, headlines: [{ title: 'Um', at: 1 }] };
  const setup = () => {
    let now = 1_000_000;
    let timer: { fn: () => void; ms: number } | undefined;
    const pushed: HudWorld[] = [];
    const reads: { signal: AbortSignal; answer(r: WorldRead): void; fail(): void }[] = [];
    const s = new WorldFeedService({
      read: (sig) => new Promise((resolve, reject) => reads.push({ signal: sig, answer: resolve, fail: () => reject(new Error('boom')) })),
      push: (w) => void pushed.push(w),
      now: () => now,
      setTimeout: (fn, ms) => {
        const mine = { fn, ms };
        timer = mine;
        return () => void (timer === mine && (timer = undefined));
      },
    });
    const flush = () => new Promise<void>((r) => setImmediate(r));
    const fire = () => {
      const t = timer!;
      timer = undefined;
      now += t.ms;
      t.fn();
    };
    return { s, pushed, reads, flush, fire, timer: () => timer, wait: (ms: number) => void (now += ms) };
  };

  it('fetches at once, then every 5 minutes, and never while one is running', async () => {
    const t = setup();
    t.s.start();
    t.s.start();
    expect(t.reads).toHaveLength(1);
    expect(t.timer()).toBeUndefined();
    t.reads[0]!.answer(good);
    await t.flush();
    expect(t.pushed).toEqual([{ omega: 3, headlines: good.headlines, stale: false }]);
    expect(t.timer()!.ms).toBe(WORLD_FEED_MS);
    t.fire();
    expect(t.reads).toHaveLength(2);
    expect(t.timer()).toBeUndefined();
  });

  it('a failure keeps the last good data, marked stale, per source', async () => {
    const t = setup();
    t.s.start();
    t.reads[0]!.fail();
    await t.flush();
    expect(t.pushed.at(-1)).toEqual({ headlines: [], stale: true });
    t.fire();
    t.reads[1]!.answer(good);
    await t.flush();
    t.fire();
    t.reads[2]!.answer({ headlines: [{ title: 'Dois', at: 2 }] });
    await t.flush();
    expect(t.pushed.at(-1)).toEqual({ omega: 3, headlines: [{ title: 'Dois', at: 2 }], stale: true });
    t.fire();
    t.reads[3]!.answer({});
    await t.flush();
    expect(t.pushed.at(-1)).toEqual({ omega: 3, headlines: [{ title: 'Dois', at: 2 }], stale: true });
  });

  it('stop aborts the fetch, cancels the timer and ignores a late answer', async () => {
    const t = setup();
    t.s.start();
    t.s.stop();
    expect(t.reads[0]!.signal.aborted).toBe(true);
    t.reads[0]!.answer(good);
    await t.flush();
    expect(t.pushed).toEqual([]);
    expect(t.timer()).toBeUndefined();
    expect(t.s.running).toBe(false);
    // nothing was fetched to the end: the next show fetches right away
    t.s.start();
    expect(t.reads).toHaveLength(2);
    t.reads[1]!.answer(good);
    await t.flush();
    t.s.stop();
    expect(t.timer()).toBeUndefined();
  });

  it('hidden and shown again within 5 minutes: what is held comes back, no new fetch until it is due', async () => {
    const t = setup();
    t.s.start();
    t.reads[0]!.answer(good);
    await t.flush();
    t.s.stop();
    t.wait(60_000);
    t.s.start();
    expect(t.reads).toHaveLength(1);
    expect(t.pushed).toHaveLength(2);
    expect(t.timer()!.ms).toBe(WORLD_FEED_MS - 60_000);
    t.s.resend();
    expect(t.pushed).toHaveLength(3);
    t.s.stop();
    t.wait(WORLD_FEED_MS);
    t.s.start();
    expect(t.reads).toHaveLength(2);
  });
});
