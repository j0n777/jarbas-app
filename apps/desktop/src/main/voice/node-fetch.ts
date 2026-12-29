import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import type { FetchLike } from './downloader';

/**
 * The downloader's `FetchLike` over Node's own `https` (3B.2, first real run).
 *
 * Why not Electron's `net.fetch`: (1) it goes through the hardened default session, whose `onBeforeRequest` cancels
 * every request that is not one of our own files ("blocked request" in the log); (2) with `redirect: 'manual'` Electron
 * 44 rejects the request outright ("Redirect was cancelled") instead of returning the 3xx, so every GitHub/Hugging Face
 * download (always one redirect to a CDN) would fail closed. Node's `https.request` follows no redirect by itself: the
 * downloader sees every hop and checks each against the table's hosts.
 *
 * Only `{ redirect: 'manual', signal }` is honoured (the type allows nothing else): no credentials, no cookies, a fixed
 * User-Agent. The response is a standard `Response` over the socket stream; aborting the signal destroys the request
 * (and the stream). `https:` only, unless `allowHttp` (tests with a local server; the downloader refuses `http:` before
 * ever calling this).
 *
 * TLS profile (security review of 3B.2): Node's defaults — certificate verification on, Mozilla root store bundled in
 * Electron's Node (not the OS store: a corporate TLS-inspection root is not trusted → the download fails closed with
 * `status`); `HTTPS_PROXY` is NOT honoured (node:https ignores proxy env unless NODE_USE_ENV_PROXY=1). Integrity never
 * depends on TLS here: size and SHA-256 are pinned by the table. No socket timeout of its own: every caller wraps the
 * headers and each chunk in the downloader's idle timer.
 */
export function createNodeFetch(o: { allowHttp?: boolean } = {}): FetchLike {
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        reject(new TypeError('URL inválida'));
        return;
      }
      const secure = u.protocol === 'https:';
      if (!secure && !(o.allowHttp && u.protocol === 'http:')) {
        reject(new TypeError('só https é aceito'));
        return;
      }
      // defence in depth (the downloader refuses these first): credentials in the URL would become an Authorization header
      if (u.username || u.password) {
        reject(new TypeError('credenciais na URL não são aceitas'));
        return;
      }
      if (init.redirect !== 'manual') {
        reject(new TypeError('só redirect: manual é aceito'));
        return;
      }
      const signal = init.signal;
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const mod = secure ? https : http;
      // identity: the bytes on the wire are the bytes hashed against the table (a compressed body would read as `size`);
      // close: downloads are serialized, so no idle pooled socket is kept open between them
      const req = mod.request(u, { method: 'GET', headers: { 'user-agent': 'Jarbas', accept: '*/*', 'accept-encoding': 'identity', connection: 'close' } }, (res) => {
        signal?.removeEventListener('abort', onAbort);
        const status = res.statusCode ?? 0;
        // everything the remote server controls stays inside the try: a header the Headers class rejects must become a
        // rejection, never an uncaught exception in main (security review, finding 1)
        try {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
          }
          // the caller's abort reaches the socket (a redirect's body is cancelled by the caller via body.cancel())
          const onAbortRes = () => res.destroy(abortError());
          signal?.addEventListener('abort', onAbortRes, { once: true });
          res.once('close', () => signal?.removeEventListener('abort', onAbortRes));
          // a "null body status" cannot carry a body in a Response; the socket is released
          const noBody = status === 204 || status === 205 || status === 304 || status < 200;
          if (noBody) res.resume();
          resolve(new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status: status >= 200 && status <= 599 ? status : 500, headers }));
        } catch (e) {
          res.destroy();
          reject(e);
        }
      });
      const onAbort = () => {
        req.destroy(abortError());
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      // `on`, not `once`: a second emission (defensive; Node emits at most one) must never become an uncaught exception
      req.on('error', (e) => {
        signal?.removeEventListener('abort', onAbort);
        reject(e);
      });
      req.end();
    });
}

function abortError(): Error {
  const e = new Error('download cancelado');
  e.name = 'AbortError';
  return e;
}

/** Production instance (https only). */
export const nodeFetch: FetchLike = createNodeFetch();
