import type { RoutineAction, RoutineNewsSource } from '@jarbas/protocol';
import { speakTitle } from '@jarbas/voice';
import { readWorldFeed } from '../world/feed';
import { type NewsFetch, getText } from '../world/get-text';

export type { NewsFetch };

/*
 * Modo Jarvis: the headlines and the market numbers a routine reads, fetched by the app itself from fixed addresses (no brain, no
 * tokens, no key; nothing about the user goes out). Everything that comes back is someone else's text: capped, parsed by shape and
 * passed through the voice's title sanitization before it is spoken. A source that fails is left out (`partial`).
 */
export const FEED_URL = 'https://jornalbitcoin.com.br/feed';
export const MARKET_URL = 'https://mddqwppgucgzefzddajy.supabase.co/functions/v1/get-crypto-data';
const HEADLINE_MAX = 160;

export interface NewsLines {
  /** One spoken line each. */
  lines: string[];
  /** A source gave nothing (or only a part). */
  partial: boolean;
}
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const unescapeXml = (s: string): string =>
  s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (all, e: string) => {
    if (!e.startsWith('#')) return ENTITIES[e.toLowerCase()] ?? all;
    const n = /^#x/i.test(e) ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  });

/** The dollar: the Banco Central do Brasil's official PTAX service (open data, no key). */
export const PTAX_URL = 'https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata/CotacaoDolarPeriodo(dataInicial=@dataInicial,dataFinalCotacao=@dataFinalCotacao)';
/** Long enough to hold two quotes over a holiday week. */
const PTAX_DAYS = 12;

export function ptaxUrl(now: number): string {
  const day = (back: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() - back);
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}-${d.getFullYear()}`;
  };
  return `${PTAX_URL}?@dataInicial='${day(PTAX_DAYS)}'&@dataFinalCotacao='${day(0)}'&$format=json`;
}

/** The last closing sell rate, its day (it may not be today's) and the change from the one before. */
export function dollarLine(json: string): string | undefined {
  const rows = (JSON.parse(json) as { value?: unknown } | null)?.value;
  if (!Array.isArray(rows)) return undefined;
  const quotes = rows.flatMap((raw) => {
    const r = raw as { cotacaoVenda?: unknown; dataHoraCotacao?: unknown } | null;
    const price = num(r?.cotacaoVenda);
    const day = typeof r?.dataHoraCotacao === 'string' ? /^\d{4}-(\d{2})-(\d{2})/.exec(r.dataHoraCotacao) : null;
    return price !== undefined && price > 0 && day ? [{ price, day: `${day[2]}/${day[1]}` }] : [];
  });
  const last = quotes.at(-1);
  if (!last) return undefined;
  const cents = Math.round(last.price * 100);
  const rest = cents % 100;
  const price = `${Math.floor(cents / 100)} reais${rest === 0 ? '' : ` e ${rest} centavos`}`;
  const before = quotes.at(-2);
  const change = before === undefined ? undefined : ((last.price - before.price) / before.price) * 100;
  const pct = change === undefined ? undefined : Math.round(Math.abs(change) * 10) / 10;
  const move = pct === undefined ? '' : pct === 0 ? ', estável sobre a cotação anterior' : `, ${change! > 0 ? 'alta' : 'queda'} de ${String(pct).replace('.', ',')} por cento sobre a cotação anterior`;
  return `Dólar a ${price} (Banco Central, ${last.day})${move}.`;
}

/** "US$ 278 milhões" → "278 milhões de dólares": the voice reads the sign as letters. */
export const spokenMoney = (s: string): string =>
  s.replace(/(US|R)\$\s?(\d[\d.,]*\d|\d)(?:\s?(mil|milh(?:ão|ões)|bilh(?:ão|ões)|trilh(?:ão|ões))(?![\p{L}]))?/gu, (_all, cur: string, n: string, unit?: string) => {
    const coin = cur === 'US' ? 'dólares' : 'reais';
    return unit === undefined ? `${n} ${coin}` : `${n} ${unit}${unit === 'mil' ? '' : ' de'} ${coin}`;
  });

/** The titles of the first `n` items of an RSS feed, as plain words. */
export function feedTitles(xml: string, n: number): string[] {
  const out: string[] = [];
  let at = xml.indexOf('<item');
  while (at >= 0 && out.length < n) {
    const end = xml.indexOf('<item', at + 5);
    const item = xml.slice(at, end < 0 ? undefined : end);
    const open = item.indexOf('<title>');
    const close = item.indexOf('</title>', open);
    if (open >= 0 && close > open) {
      const raw = item.slice(open + 7, close).trim();
      const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(raw);
      const t = speakTitle(spokenMoney(cdata ? cdata[1]! : unescapeXml(raw)), HEADLINE_MAX);
      if (t !== undefined) out.push(t);
    }
    at = end;
  }
  return out;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const dataOf = (json: string): Record<string, unknown> => {
  const d = (JSON.parse(json) as { data?: unknown } | null)?.data;
  return typeof d === 'object' && d !== null ? (d as Record<string, unknown>) : {};
};

/** 42763 → "42 mil e 800 dólares": rounded to hundreds, it is heard, not read. */
export function spokenPrice(usd: number): string {
  if (usd < 1000) return `${Math.round(usd)} dólares`;
  const hundreds = Math.round(usd / 100);
  const k = Math.floor(hundreds / 10);
  const rest = (hundreds % 10) * 100;
  const head = k === 1 ? 'mil' : `${k} mil`;
  return rest === 0 ? `${head} dólares` : `${head} e ${rest} dólares`;
}

export function priceLine(json: string): string | undefined {
  const btc = dataOf(json).btc as { price?: unknown; change24h?: unknown } | undefined;
  const price = num(btc?.price);
  if (price === undefined || price <= 0) return undefined;
  const change = num(btc?.change24h);
  const pct = change === undefined ? undefined : Math.round(Math.abs(change) * 10) / 10;
  const move = pct === undefined ? '' : pct === 0 ? ', estável em 24 horas' : `, ${change! > 0 ? 'alta' : 'queda'} de ${String(pct).replace('.', ',')} por cento em 24 horas`;
  return `Bitcoin a cerca de ${spokenPrice(price)}${move}.`;
}

/** The index's own bands (0–100). The label is ours: the site's word is never spoken. */
export function fearLine(json: string): string | undefined {
  const v = num(dataOf(json).value);
  if (v === undefined || v < 0 || v > 100) return undefined;
  const band = v < 25 ? 'medo extremo' : v < 45 ? 'medo' : v <= 55 ? 'neutro' : v <= 75 ? 'ganância' : 'ganância extrema';
  return `Índice de medo e ganância em ${Math.round(v)}: ${band}.`;
}

/** End Times Monitor: the headlines (someone else's text, in English) and the site's omega index. */
async function endtimesLines(fetch: NewsFetch, signal: AbortSignal, items: number): Promise<(string | undefined)[]> {
  const { index, headlines } = await readWorldFeed(fetch, signal);
  const titles = (headlines ?? []).flatMap((h) => speakTitle(h.title, HEADLINE_MAX) ?? []).slice(0, items);
  const omega = index?.omega;
  return [
    ...(titles.length === 0 ? [undefined] : titles.map((t, i) => (i === 0 ? `No EndTimes: ${t}.` : `${t}.`))),
    omega === undefined ? undefined : `Índice ômega em ${omega} de 5.`,
  ];
}

/** The sources in the order asked, all fetched at once. Never rejects: what failed is a missing part. */
export async function readNews(a: Extract<RoutineAction, { kind: 'news' }>, signal: AbortSignal, fetch: NewsFetch, now = Date.now()): Promise<NewsLines> {
  const read: Record<RoutineNewsSource, () => Promise<(string | undefined)[]>> = {
    jornal_bitcoin: async () => {
      const titles = feedTitles(await getText(fetch, FEED_URL, signal, 'application/rss+xml, application/xml'), a.items);
      return titles.length === 0 ? [undefined] : titles.map((t, i) => (i === 0 ? `No Jornal Bitcoin: ${t}.` : `${t}.`));
    },
    gasnow: () =>
      Promise.all([
        getText(fetch, `${MARKET_URL}?type=crypto_prices`, signal, 'application/json').then(priceLine).catch(() => undefined),
        getText(fetch, `${MARKET_URL}?type=fear_greed`, signal, 'application/json').then(fearLine).catch(() => undefined),
      ]),
    endtimes: () => endtimesLines(fetch, signal, a.items),
    mercado: async () => [dollarLine(await getText(fetch, ptaxUrl(now), signal, 'application/json'))],
  };
  const parts = (await Promise.all([...new Set(a.sources)].map((s) => read[s]().catch(() => [undefined])))).flat();
  const lines = parts.filter((l): l is string => l !== undefined);
  return { lines, partial: lines.length < parts.length };
}
