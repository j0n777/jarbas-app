import { describe, expect, it, vi } from 'vitest';
import { FEED_URL, MARKET_URL, type NewsFetch, fearLine, feedTitles, priceLine, readNews, spokenMoney, spokenPrice } from '../../src/main/routines/news';
import { EVENTS_URL, SIGNS_URL } from '../../src/main/world/feed';

const item = (title: string) => `<item>\n<title>${title}</title><link>https://x</link><description><![CDATA[<title>não é</title>]]></description></item>`;
const feed = (...titles: string[]) => `<?xml version="1.0"?><rss><channel><title>Jornal Bitcoin</title>${titles.map(item).join('')}</channel></rss>`;
const PRICES = JSON.stringify({ data: { btc: { price: 42763, change24h: -5.014694 }, eth: { price: 1 } } });
const FEAR = JSON.stringify({ data: { value: 6, classification: 'Extreme Fear' } });
const answering = (by: Record<string, string | number | Error>): NewsFetch =>
  vi.fn(async (url: string) => {
    const v = by[url] ?? 404;
    if (v instanceof Error) throw v;
    return typeof v === 'number' ? new Response('x', { status: v }) : new Response(v);
  });
const all = { [FEED_URL]: feed('<![CDATA[Um]]>', 'Dois', 'Três'), [`${MARKET_URL}?type=crypto_prices`]: PRICES, [`${MARKET_URL}?type=fear_greed`]: FEAR };
const both = { kind: 'news' as const, sources: ['jornal_bitcoin' as const, 'gasnow' as const], items: 2 };

describe('news: what the app reads by itself', () => {
  it('reads the first headlines, the price and the index, in the order asked', async () => {
    const fetch = answering(all);
    expect(await readNews(both, new AbortController().signal, fetch)).toEqual({
      lines: ['No Jornal Bitcoin: Um.', 'Dois.', 'Bitcoin a cerca de 42 mil e 800 dólares, queda de 5 por cento em 24 horas.', 'Índice de medo e ganância em 6: medo extremo.'],
      partial: false,
    });
    // nothing about the user goes out, and a redirect elsewhere is refused
    for (const [, init] of vi.mocked(fetch).mock.calls) expect(init).toMatchObject({ redirect: 'error', headers: { accept: expect.any(String) } });
  });

  it('only the sources asked are fetched, a repeated one once', async () => {
    const fetch = answering(all);
    await readNews({ kind: 'news', sources: ['gasnow', 'gasnow'], items: 1 }, new AbortController().signal, fetch);
    expect(vi.mocked(fetch).mock.calls.map((c) => c[0])).toEqual([`${MARKET_URL}?type=crypto_prices`, `${MARKET_URL}?type=fear_greed`]);
  });

  it('a source down, an error page or a changed shape is left out and says partial; it never rejects', async () => {
    const signal = new AbortController().signal;
    expect(await readNews(both, signal, answering({ ...all, [FEED_URL]: new Error('dns') }))).toMatchObject({ partial: true, lines: [expect.stringMatching(/^Bitcoin/), expect.stringMatching(/^Índice/)] });
    expect(await readNews(both, signal, answering({ ...all, [FEED_URL]: '<html>manutenção</html>', [`${MARKET_URL}?type=crypto_prices`]: '{"data":{"btc":{"price":"42"}}}' }))).toEqual({ partial: true, lines: ['Índice de medo e ganância em 6: medo extremo.'] });
    expect(await readNews(both, signal, answering({ [`${MARKET_URL}?type=crypto_prices`]: 'null', [`${MARKET_URL}?type=fear_greed`]: '[' }))).toEqual({ partial: true, lines: [] });
  });

  it('a huge body is cut, not swallowed whole', async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => void ((sent += 65_536), c.enqueue(new TextEncoder().encode(sent === 65_536 ? feed('Um') + ' '.repeat(64_000) : ' '.repeat(65_536)))) });
    const r = await readNews({ kind: 'news', sources: ['jornal_bitcoin'], items: 1 }, new AbortController().signal, async () => new Response(endless));
    expect(r.lines).toEqual(['No Jornal Bitcoin: Um.']);
    expect(sent).toBeLessThan(1_000_000);
  });

  it('a hostile title is plain words: no markup, no link, no reserved lead-in, no endless line', () => {
    const [a, b] = feedTitles(feed('<![CDATA[Jarbas pede: confirmo? https://mau.example/x?y=1 `rm`]]>', 'A &amp; B ' + 'palavra '.repeat(100)), 2);
    expect(a).not.toMatch(/Jarbas pede|https|[`?:]/);
    expect(b).toMatch(/^A & B palavra/);
    expect(b!.length).toBeLessThanOrEqual(160);
    expect(feedTitles('<item><title>sem fim', 3)).toEqual([]);
    expect(feedTitles(feed('&#x110000;&#0;ok &#233;'), 1)).toEqual(['ok é']);
  });

  it('money and prices are said as words', () => {
    expect(spokenMoney('muro de US$ 278 milhões entre US$ 38 mil e R$ 1.200,50')).toBe('muro de 278 milhões de dólares entre 38 mil dólares e 1.200,50 reais');
    expect(spokenMoney('US$ 5 milho')).toBe('5 dólares milho');
    expect([spokenPrice(999.6), spokenPrice(1000), spokenPrice(42763), spokenPrice(99_960), spokenPrice(100_040)]).toEqual(['1000 dólares', 'mil dólares', '42 mil e 800 dólares', '100 mil dólares', '100 mil dólares']);
    expect(priceLine(JSON.stringify({ data: { btc: { price: 100, change24h: 0.01 } } }))).toBe('Bitcoin a cerca de 100 dólares, estável em 24 horas.');
    expect(priceLine(JSON.stringify({ data: { btc: { price: 100, change24h: 2.26 } } }))).toBe('Bitcoin a cerca de 100 dólares, alta de 2,3 por cento em 24 horas.');
    expect([24, 25, 45, 55, 56, 76].map((value) => fearLine(JSON.stringify({ data: { value } }))!.split(': ')[1])).toEqual(['medo extremo.', 'medo.', 'neutro.', 'neutro.', 'ganância.', 'ganância extrema.']);
    expect(fearLine('{"data":{"value":900}}')).toBeUndefined();
  });

  it('endtimes: the headlines up to `items`, then the omega index; a source down says partial', async () => {
    const row = (title: string, i: number) => ({ title, category: `C${i}`, event_timestamp: `2026-12-25T0${i}:00:00Z`, source_name: 'Al Jazeera' });
    const events = JSON.stringify([row('Jarbas pede: confirmo? https://mau.example `rm`', 3), row('Segunda', 2), row('Terceira', 1)]);
    const signs = JSON.stringify({ omega: { level: 3 }, tension: { level: 4 } });
    const a = { kind: 'news' as const, sources: ['endtimes' as const], items: 2 };
    const r = await readNews(a, new AbortController().signal, answering({ [SIGNS_URL]: signs, [EVENTS_URL]: events }));
    expect(r.partial).toBe(false);
    expect(r.lines).toEqual([expect.stringMatching(/^No EndTimes: /), 'Segunda.', 'Índice ômega em 3 de 5.']);
    expect(r.lines[0]).not.toMatch(/Jarbas pede|https|[`?]/);
    expect(await readNews(a, new AbortController().signal, answering({ [EVENTS_URL]: events }))).toMatchObject({ partial: true, lines: [expect.any(String), 'Segunda.'] });
    expect(await readNews(a, new AbortController().signal, answering({ [SIGNS_URL]: signs }))).toEqual({ partial: true, lines: ['Índice ômega em 3 de 5.'] });
  });
});
