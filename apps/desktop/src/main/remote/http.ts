import type { IncomingMessage, ServerResponse } from 'node:http';
import { RemoteError } from './types';

export const BODY_MAX = 32 * 1024;

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
};

export const SESSION_COOKIE = '__Host-jarbas';
export const PAIR_COOKIE = '__Host-jarbas-pair';

export const cookie = (name: string, value: string, maxAgeS: number): string => `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}`;

export function readCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

/**
 * Whether the request may go on. The Host must be the published name (the loopback address only answers /healthz): a
 * page of another site, or a DNS name rebound to 127.0.0.1, never matches. A state change also needs our own Origin.
 */
export function gate(req: IncomingMessage, host: string, port: number): void {
  const given = req.headers.host;
  if (req.url === '/healthz' && req.method === 'GET' && (given === `127.0.0.1:${port}` || given === host)) return;
  if (given !== host) throw new RemoteError('bad_request', 421);
  const site = req.headers['sec-fetch-site'];
  if (req.method === 'GET' || req.method === 'HEAD') {
    if ((req.url ?? '').startsWith('/api/') && site !== undefined && site !== 'same-origin' && site !== 'none') throw new RemoteError('bad_request', 403);
    return;
  }
  if (req.method !== 'POST') throw new RemoteError('bad_request', 405);
  if (req.headers.origin !== `https://${host}` || (site !== undefined && site !== 'same-origin')) throw new RemoteError('bad_request', 403);
  if ((req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase() !== 'application/json') throw new RemoteError('bad_request', 415);
}

export function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > BODY_MAX) return reject(new RemoteError('too_long'));
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > BODY_MAX) {
        chunks.length = 0;
        reject(new RemoteError('too_long'));
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new RemoteError('bad_request'));
      }
    });
    req.on('error', () => reject(new RemoteError('bad_request')));
  });
}
