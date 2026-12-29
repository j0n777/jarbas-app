/** A bounded GET of someone else's text: fixed addresses only, no redirect, a time limit and a body cap. */
const TIMEOUT_MS = 12_000;
/** The feed is about 100 KB with full articles; the first items are in the beginning. */
const BODY_MAX = 256 * 1024;

export type NewsFetch = (url: string, init: { signal: AbortSignal; redirect: 'error'; headers: Record<string, string> }) => Promise<Response>;

/** The body up to BODY_MAX characters; the rest is never read. */
export async function getText(fetch: NewsFetch, url: string, signal: AbortSignal, accept: string, headers: Record<string, string> = {}): Promise<string> {
  const r = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]), redirect: 'error', headers: { accept, ...headers } });
  if (!r.ok || !r.body) throw new Error(`http ${r.status}`);
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + decoder.decode();
    out += decoder.decode(value, { stream: true });
    if (out.length >= BODY_MAX) {
      await reader.cancel().catch(() => {});
      return out.slice(0, BODY_MAX);
    }
  }
}
