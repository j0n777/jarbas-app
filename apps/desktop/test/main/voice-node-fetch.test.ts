import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeFetch, nodeFetch } from '../../src/main/voice/node-fetch';

/**
 * 3B.2: the downloader's fetch over Node https/http. Electron's net.fetch was unusable for the engines (hardened default
 * session cancels it; redirect:'manual' is rejected with "Redirect was cancelled"), so this adapter must: never follow
 * a redirect by itself, stream the body, honour the abort signal, and refuse anything but https (http only in tests).
 */
let server: http.Server;
let base: string;
const BODY = Buffer.from('conteúdo de teste '.repeat(2000));
/** Requests seen by the server (path → headers). */
const seen: { path: string; headers: http.IncomingHttpHeaders }[] = [];
let hangs: http.ServerResponse[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push({ path: req.url ?? '', headers: req.headers });
    switch (req.url) {
      case '/ok':
        res.writeHead(200, { 'content-length': String(BODY.length), 'x-extra': 'a' });
        res.end(BODY);
        return;
      case '/redirect':
        res.writeHead(302, { location: `${base}/ok` });
        res.end();
        return;
      case '/relative':
        res.writeHead(307, { location: '/ok' });
        res.end();
        return;
      case '/nobody':
        res.writeHead(204);
        res.end();
        return;
      case '/slow':
        res.writeHead(200, { 'content-length': String(BODY.length) });
        res.write(BODY.subarray(0, 100));
        hangs.push(res); // never ends until the test releases it
        return;
      case '/hang':
        hangs.push(res); // no headers at all
        return;
      default:
        res.writeHead(404);
        res.end('nope');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const h of hangs) h.destroy();
  hangs = [];
  await new Promise<void>((r) => server.close(() => r()));
});

const fetchHttp = createNodeFetch({ allowHttp: true });

describe('nodeFetch (3B.2: the engines download over node:https)', () => {
  it('streams a 200 body with its headers; sends a fixed User-Agent and nothing else identifying', async () => {
    seen.length = 0;
    const res = await fetchHttp(`${base}/ok`, { redirect: 'manual' });
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.headers.get('content-length')).toBe(String(BODY.length));
    expect(res.headers.get('x-extra')).toBe('a');
    // not followed, not opaque: the downloader checks the url itself (a constructed Response has no url)
    expect(res.redirected).toBe(false);
    expect(res.type).toBe('default');
    const got = Buffer.from(await res.arrayBuffer());
    expect(got.equals(BODY)).toBe(true);
    expect(seen[0]!.headers['user-agent']).toBe('Jarbas');
    expect(seen[0]!.headers.cookie).toBeUndefined();
    expect(seen[0]!.headers.authorization).toBeUndefined();
  });

  it('never follows a redirect: the 3xx and its location (absolute or relative) come back as they are', async () => {
    seen.length = 0;
    const abs = await fetchHttp(`${base}/redirect`, { redirect: 'manual' });
    expect(abs.status).toBe(302);
    expect(abs.headers.get('location')).toBe(`${base}/ok`);
    await abs.body?.cancel();
    const rel = await fetchHttp(`${base}/relative`, { redirect: 'manual' });
    expect(rel.status).toBe(307);
    expect(rel.headers.get('location')).toBe('/ok');
    await rel.body?.cancel();
    // only the two asked paths were requested: /ok was never fetched behind our back
    expect(seen.map((s) => s.path)).toEqual(['/redirect', '/relative']);
  });

  it('a null-body status (204) resolves with no body; a 404 is returned, not thrown', async () => {
    const r = await fetchHttp(`${base}/nobody`, { redirect: 'manual' });
    expect(r.status).toBe(204);
    expect(r.body).toBeNull();
    const nf = await fetchHttp(`${base}/missing`, { redirect: 'manual' });
    expect(nf.status).toBe(404);
    expect(nf.ok).toBe(false);
    await nf.body?.cancel();
  });

  it('an already-aborted signal rejects at once (AbortError) without a request', async () => {
    seen.length = 0;
    const ctl = new AbortController();
    ctl.abort();
    await expect(fetchHttp(`${base}/ok`, { redirect: 'manual', signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen).toEqual([]);
  });

  it('aborting while waiting for the headers rejects; aborting mid-body breaks the stream', async () => {
    const ctl = new AbortController();
    const p = fetchHttp(`${base}/hang`, { redirect: 'manual', signal: ctl.signal });
    await new Promise((r) => setTimeout(r, 50));
    ctl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });

    const ctl2 = new AbortController();
    const res = await fetchHttp(`${base}/slow`, { redirect: 'manual', signal: ctl2.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    ctl2.abort();
    await expect(reader.read()).rejects.toBeTruthy();
  });

  it('refuses anything but https in production (http only with allowHttp), and any redirect mode but manual', async () => {
    await expect(nodeFetch(`${base}/ok`, { redirect: 'manual' })).rejects.toThrow(/https/);
    await expect(fetchHttp('ftp://127.0.0.1/x', { redirect: 'manual' })).rejects.toThrow(/https/);
    await expect(fetchHttp('nope', { redirect: 'manual' })).rejects.toThrow(/inválida/);
    // credentials in the URL would turn into an Authorization header: refused before any request
    seen.length = 0;
    await expect(fetchHttp(`http://user:pw@127.0.0.1:${(server.address() as AddressInfo).port}/ok`, { redirect: 'manual' })).rejects.toThrow(/credenciais/);
    expect(seen).toEqual([]);
    await expect(fetchHttp(`${base}/ok`, { redirect: 'follow' as 'manual' })).rejects.toThrow(/manual/);
  });

  it('the downloader path: 3xx body cancelled, second hop streamed to the end, abort after the headers — every socket released', async () => {
    const connections = () => new Promise<number>((r) => server.getConnections((_e, n) => r(n ?? -1)));
    const settled = async (want: number) => {
      for (let i = 0; i < 50 && (await connections()) !== want; i++) await new Promise((r) => setTimeout(r, 20));
      return connections();
    };
    // responses earlier tests left hanging are not this test's sockets
    for (const h of hangs.splice(0)) h.destroy();
    expect(await settled(0)).toBe(0);
    const hop1 = await fetchHttp(`${base}/redirect`, { redirect: 'manual' });
    expect(hop1.status).toBe(302);
    await hop1.body?.cancel();
    const hop2 = await fetchHttp(new URL(hop1.headers.get('location')!, base).href, { redirect: 'manual' });
    expect(Buffer.from(await hop2.arrayBuffer()).equals(BODY)).toBe(true);
    expect(seen.at(-1)!.headers['accept-encoding']).toBe('identity');
    expect(await settled(0)).toBe(0);
    // abort between the headers and the first read (AbortSignal.any, as the downloader combines its idle timer)
    const ctl = new AbortController();
    const res = await fetchHttp(`${base}/slow`, { redirect: 'manual', signal: AbortSignal.any([ctl.signal]) });
    ctl.abort();
    // the 100 bytes already buffered may still be delivered; the stream then errors (never ends cleanly)
    const reader = res.body!.getReader();
    let outcome = 'resolved';
    for (let i = 0; i < 5; i++) {
      try {
        const r = await reader.read();
        if (r.done) {
          outcome = 'done';
          break;
        }
      } catch {
        outcome = 'rejected';
        break;
      }
    }
    expect(outcome).toBe('rejected');
    hangs.pop();
    expect(await settled(0)).toBe(0);
  });

  it('a connection failure rejects (the downloader maps it to `status`)', async () => {
    await expect(fetchHttp('http://127.0.0.1:1/x', { redirect: 'manual' })).rejects.toBeTruthy();
  });
});
