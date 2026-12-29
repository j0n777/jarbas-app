const DAY_MS = 86_400_000;

/** The most recent local `hour`:00 at or before `now` (the daily conversation boundary, 04:00 by default). */
export function lastDailyBoundary(now: number, hour = 4): number {
  const d = new Date(now);
  d.setHours(hour, 0, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function addLocalDays(ms: number, n: number): number {
  const d = new Date(ms);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

/**
 * `desde` / `ate` of buscar_conversas (spec 3M §2.3): an ISO date (YYYY-MM-DD, a local day), an ISO date-time,
 * `hoje`, `ontem` or `<N>d` (N days before now, 1–3650). A day given as `since` starts at its 00:00; given as
 * `until` it ends at the next day's 00:00 (exclusive). Anything else throws a PT-BR Error.
 */
export function parseDateBound(value: string, edge: 'since' | 'until', now: number): number {
  const v = value.trim().toLowerCase();
  const day = (start: number) => (edge === 'since' ? start : addLocalDays(start, 1));
  const today = startOfLocalDay(now);
  if (v === 'hoje') return day(today);
  if (v === 'ontem') return day(addLocalDays(today, -1));
  const rel = /^(\d{1,4})\s*d$/.exec(v);
  if (rel) {
    const n = Number(rel[1]);
    if (n >= 1 && n <= 3650) return now - n * DAY_MS;
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (date) {
    const [y, m, d] = [Number(date[1]), Number(date[2]), Number(date[3])];
    const local = new Date(y, m - 1, d);
    if (local.getFullYear() === y && local.getMonth() === m - 1 && local.getDate() === d) return day(local.getTime());
  }
  if (/^\d{4}-\d{2}-\d{2}t\d{2}:\d{2}/.test(v)) {
    const t = Date.parse(value.trim());
    if (Number.isFinite(t)) return t;
  }
  throw new Error(`data inválida: "${value.slice(0, 40)}" (use AAAA-MM-DD, hoje, ontem ou 7d)`);
}
