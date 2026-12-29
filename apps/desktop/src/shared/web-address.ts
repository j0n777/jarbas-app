/*
 * Web addresses of the Navegador pane, shared by main (the brain's `navegador_abrir`, the guest's navigation rules) and the
 * pane's address bar. Pure: no Node or Electron modules (the preload bundles shared files).
 */

/** The pane's home page when nothing else was asked. */
export const HOME_URL = 'https://www.google.com/';

/** Menu → Capacidades → Mapa ao vivo: the owner's End Times Monitor (world map of events, news and indexes). */
export const LIVE_MAP_URL = 'https://endtimes.live/';

/** http(s) only. */
export function isWebUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** http(s) only; a bare host (or host:port) gets https. Undefined for any other scheme (file:, javascript:, data:, ...) or an unparsable text. */
export function parseWebUrl(input: string): string | undefined {
  const t = input.trim();
  if (t.length === 0 || t.length > 2048) return undefined;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[^/\s:]+:\d+(\/|$)/.test(t);
  try {
    const u = new URL(hasScheme ? t : `https://${t}`);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/** What the address bar loads: an address as given, or a web search when the text is not one (spaces, no dot). */
export function addressToUrl(input: string): string | undefined {
  const t = input.trim();
  if (t.length === 0) return undefined;
  const looksLikeAddress = !/\s/.test(t) && (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /\./.test(t) || /^localhost(:\d+)?(\/|$)/i.test(t));
  if (looksLikeAddress) return parseWebUrl(t);
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/\s/.test(t)) return undefined; // javascript:, file:, data:, ...
  return `https://www.google.com/search?q=${encodeURIComponent(t.slice(0, 500))}`;
}
