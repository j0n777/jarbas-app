import { type HudWorldHeadline, WORLD_HEADLINES_MAX, WORLD_PLACE_MAX, WORLD_TITLE_MAX } from '../../shared/ipc';
import { type NewsFetch, getText } from './get-text';

/*
 * "Mundo agora": the public data of End Times Monitor (endtimes.live), by anonymous GETs to fixed addresses, the same requests
 * the site itself makes. Nothing about the user goes out. Everything that comes back is third-party text: parsed by shape,
 * cleaned and capped. A source that fails is left out; nothing here throws.
 */
export const SIGNS_URL = 'https://bimfztwwzuwwefxfkkwe.supabase.co/storage/v1/object/public/data/signs.json';
export const EVENTS_URL =
  'https://bimfztwwzuwwefxfkkwe.supabase.co/rest/v1/events?select=id,title,category,severity,location,event_timestamp,source_name,source_url&source_type=in.(RSS,NEWS,OFFICIAL,GOV_OFFICIAL,MANUAL)&order=event_timestamp.desc,id.desc&limit=60';
/** The site's PUBLISHABLE key: public by design (it ships in the site's JavaScript), not a secret. */
export const PUBLISHABLE_KEY = 'sb_publishable_PIiYLrLVVl_-NPeoQulKQA_E6lx5uXv';

const PER_CATEGORY = 2;
/** The site's own rule: what comes from chat channels and social posts is not shown. */
const CHANNEL_HOSTS = ['t.me', 'telegram.me', 'telegram.org', 'x.com', 'twitter.com'];

export interface WorldRead {
  /** Absent: that source gave nothing usable. */
  index?: { omega?: number; tension?: number };
  /** Absent: that source failed. Empty: it answered with no headline. */
  headlines?: HudWorldHeadline[];
}

/** Plain words: control and format characters (bidi overrides included) out, one line, at most `max` characters. */
export function cleanText(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const plain = v.slice(0, max * 4).replace(/[\s\p{Cc}]+/gu, ' ').replace(/\p{C}/gu, '').replace(/ {2,}/g, ' ').trim();
  // a cut in the middle of a surrogate pair leaves no half behind
  return plain.slice(0, max).replace(/\p{Cs}/gu, '').trim() || undefined;
}

const record = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});
const level = (v: unknown): number | undefined => {
  const n = record(v).level;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 5 ? n : undefined;
};

export function parseSigns(json: string): WorldRead['index'] {
  const d = record(JSON.parse(json));
  const omega = level(d.omega);
  const tension = level(d.tension);
  if (omega === undefined && tension === undefined) return undefined;
  return { ...(omega === undefined ? {} : { omega }), ...(tension === undefined ? {} : { tension }) };
}

function fromChannel(source: string | undefined, url: unknown): boolean {
  if (source?.startsWith('@')) return true;
  if (typeof url !== 'string') return false;
  let host: string;
  try {
    host = new URL(url).hostname.replace(/\.$/, '');
  } catch {
    return false;
  }
  return CHANNEL_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

interface Row extends HudWorldHeadline {
  category: string;
  bulletin: boolean;
}

/** At most 6, newest first: no weather bulletin, no repeated title, 2 per category. If that leaves none, the newest rows. */
export function pickHeadlines(rows: readonly unknown[]): HudWorldHeadline[] {
  const usable: Row[] = rows.flatMap((raw) => {
    const r = record(raw);
    const title = cleanText(r.title, WORLD_TITLE_MAX);
    const at = typeof r.event_timestamp === 'string' ? Date.parse(r.event_timestamp) : Number.NaN;
    const source = cleanText(r.source_name, 80);
    if (title === undefined || !(at > 0) || fromChannel(source, r.source_url)) return [];
    const place = cleanText(r.location, WORLD_PLACE_MAX);
    const bulletin = source === 'NWS' && /\b(warning|watch|advisory|statement|issued)\b/i.test(title);
    return [{ title, at, ...(place === undefined ? {} : { place }), category: cleanText(r.category, 40) ?? '', bulletin }];
  });
  usable.sort((a, b) => b.at - a.at);
  const seen = new Set<string>();
  const unique = usable.filter((r) => {
    const key = r.title.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const perCategory = new Map<string, number>();
  const varied = unique.filter((r) => {
    if (r.bulletin) return false;
    const n = perCategory.get(r.category) ?? 0;
    perCategory.set(r.category, n + 1);
    return n < PER_CATEGORY;
  });
  return (varied.length > 0 ? varied : unique).slice(0, WORLD_HEADLINES_MAX).map(({ title, at, place }) => ({ title, at, ...(place === undefined ? {} : { place }) }));
}

/** Both sources at once. Never rejects. */
export async function readWorldFeed(fetch: NewsFetch, signal: AbortSignal): Promise<WorldRead> {
  const [index, headlines] = await Promise.all([
    getText(fetch, SIGNS_URL, signal, 'application/json')
      .then(parseSigns)
      .catch(() => undefined),
    getText(fetch, EVENTS_URL, signal, 'application/json', { apikey: PUBLISHABLE_KEY })
      .then((json) => {
        const rows: unknown = JSON.parse(json);
        return Array.isArray(rows) ? pickHeadlines(rows) : undefined;
      })
      .catch(() => undefined),
  ]);
  return { ...(index === undefined ? {} : { index }), ...(headlines === undefined ? {} : { headlines }) };
}
