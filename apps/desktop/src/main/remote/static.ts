import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};
const MAX_FILES = 300;
const MAX_BYTES = 5 * 1024 * 1024;

export interface StaticFile {
  body: Buffer;
  type: string;
  cache: string;
}

/** The built PWA, read once: a request path is only ever a key of this map, never part of a file path. */
export function loadStatic(dir: string): ReadonlyMap<string, StaticFile> {
  const out = new Map<string, StaticFile>();
  const walk = (folder: string, url: string): void => {
    for (const e of readdirSync(folder, { withFileTypes: true })) {
      if (out.size >= MAX_FILES) return;
      const full = path.join(folder, e.name);
      // links are neither files nor directories here: skipped
      if (e.isDirectory()) walk(full, `${url}${e.name}/`);
      const type = TYPES[path.extname(e.name).toLowerCase()];
      if (!e.isFile() || !type || statSync(full).size > MAX_BYTES) continue;
      const key = `${url}${e.name}`;
      out.set(key, { body: readFileSync(full), type, cache: key.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' });
    }
  };
  try {
    walk(dir, '/');
  } catch {
    return new Map();
  }
  const index = out.get('/index.html');
  if (index) out.set('/', index);
  return out;
}
