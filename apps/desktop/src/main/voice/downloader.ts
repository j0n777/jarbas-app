import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { VoiceDownloadErrorCode } from '@jarbas/protocol';
import { type VoiceItemSpec, isAllowedHost, isPinnedSha } from '@jarbas/voice';
import { itemPath, treeDigest } from './engines';
import { extractArchive } from './extract';
import { runDirOf } from './runner';

/** Electron's net.fetch in production (Chromium network stack); a scripted server in tests. Only these two options are ever passed. */
export type FetchLike = (url: string, init: { redirect: 'manual'; signal?: AbortSignal }) => Promise<Response>;

/** The protocol's item error codes (shown by the Voz dialog) plus `aborted` (a cancelled download is no error). */
export type DownloadErrorCode = VoiceDownloadErrorCode | 'aborted';

const MESSAGES: Record<DownloadErrorCode, string> = {
  scheme: 'só https é aceito',
  host: 'servidor fora da tabela de motores',
  redirects: 'redirecionamentos demais',
  status: 'o servidor recusou o download',
  size: 'tamanho diferente do esperado',
  hash: 'o arquivo baixado não confere com o SHA-256 fixado',
  unverified: 'este pacote ainda não foi validado nesta plataforma',
  aborted: 'download cancelado',
  io: 'erro ao gravar o arquivo',
};

export class DownloadError extends Error {
  constructor(readonly code: DownloadErrorCode) {
    super(MESSAGES[code]);
    this.name = 'DownloadError';
  }
}

export type RenameFn = (from: string, to: string) => Promise<void>;

/** What `downloadItem` needs of a table item (a VoiceItemSpec is one; so is a local-model file: no voice-only field is read). */
export type DownloadSpec = Pick<VoiceItemSpec, 'id' | 'url' | 'bytes' | 'sha256' | 'kind' | 'dest'> & Partial<Pick<VoiceItemSpec, 'treeSha256' | 'exe' | 'strip'>>;

/** Default (voice): https only, the voice table's hosts. TEST ONLY: `allowHttpLoopback` also lets `http://127.0.0.1:<port>` through (the local-model e2e fixture server). */
export interface UrlPolicy {
  allowHttpLoopback?: boolean;
}

export interface DownloadOptions {
  fetch: FetchLike;
  /** Absent: the voice rules. Only the local-model fake gate sets it. */
  policy?: UrlPolicy;
  voiceDir: string;
  signal?: AbortSignal;
  onProgress?(received: number, total: number): void;
  extract?: typeof extractArchive;
  /** No byte (and no response) for this long → `status` (default 60 s). */
  idleMs?: number;
  /** Tests: the rename used to swap the new copy in (default fs.promises.rename). */
  rename?: RenameFn;
}

/** At most one redirect (the release/LFS CDN hop), and only to the exact hosts of REDIRECT_HOSTS. */
const MAX_REDIRECTS = 1;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const IDLE_MS = 60_000;
/** Windows: an antivirus or indexer briefly holding a file makes rename fail with these. */
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_TRIES = 10;
const RENAME_DELAY_MS = 200;

function checkUrl(raw: string, redirect: boolean, policy?: UrlPolicy): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new DownloadError('host');
  }
  if (policy?.allowHttpLoopback === true && !redirect && u.protocol === 'http:' && u.hostname === '127.0.0.1' && !u.username && !u.password) return u;
  if (u.protocol !== 'https:') throw new DownloadError('scheme');
  if (u.username || u.password || u.port !== '' || !isAllowedHost(u.hostname, redirect)) throw new DownloadError('host');
  return u;
}

/** A response's own URL is the one asked (or absent, as with a scripted Response): nothing was followed behind our back. */
function sameUrl(responseUrl: string | undefined, asked: URL): boolean {
  if (responseUrl === undefined || responseUrl === '') return true;
  try {
    return new URL(responseUrl).href === asked.href;
  } catch {
    return false;
  }
}

/** Downloads run one at a time (spec §6), in the order they were asked. */
let queue: Promise<void> = Promise.resolve();
/** Downloads in progress (0 or 1). */
let active = 0;

/**
 * Removes leftovers of `<voiceDir>/tmp` (partial downloads, unpacked trees, set-aside copies of an interrupted run)
 * when no download is running. Called before each download, and by main at startup.
 */
export async function sweepTmp(voiceDir: string): Promise<void> {
  if (active > 0) return;
  const tmpDir = path.join(voiceDir, 'tmp');
  let names: string[];
  try {
    names = await fs.promises.readdir(tmpDir);
  } catch {
    return;
  }
  for (const n of names) await fs.promises.rm(path.join(tmpDir, n), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

/**
 * Downloads one table item — only after the user's click, never automatically (spec §6): https only, the table's
 * host, at most one redirect and only to an observed CDN host, into <voiceDir>/tmp/, size and SHA-256 checked,
 * archives extracted and their tree checked, and only then swapped into place atomically. Any failure deletes the
 * temporary files and leaves a previously verified copy in place. Serialized: a call waits for the previous one; one
 * cancelled while it waits rejects at once and never starts.
 */
export function downloadItem(spec: DownloadSpec, o: DownloadOptions): Promise<void> {
  const signal = o.signal;
  if (signal?.aborted) return Promise.reject(new DownloadError('aborted'));
  let started = false;
  const job = queue.then(() => {
    started = true;
    return downloadNow(spec, o);
  });
  queue = job.then(
    () => {},
    () => {},
  );
  if (!signal) return job;
  return new Promise<void>((resolve, reject) => {
    // still waiting in the queue: reject now (downloadNow sees the abort and never starts)
    const onAbort = () => {
      if (!started) reject(new DownloadError('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    job.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function retrying(fn: () => Promise<void>): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= RENAME_TRIES || !RETRY_CODES.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await sleep(RENAME_DELAY_MS);
    }
  }
}

/**
 * Swaps `src` into `dest` without ever losing the verified copy: the current `dest` is renamed aside to `old`, the new
 * copy renamed in; if that fails the old copy is renamed back; on success the old copy is deleted (best effort).
 */
async function swapIn(src: string, dest: string, old: string, rename: RenameFn): Promise<void> {
  const had = await fs.promises.lstat(dest).then(
    () => true,
    () => false,
  );
  if (had) await retrying(() => rename(dest, old));
  try {
    await retrying(() => rename(src, dest));
  } catch (e) {
    if (had) await retrying(() => rename(old, dest)).catch(() => {});
    throw e;
  }
  if (had) await fs.promises.rm(old, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

async function downloadNow(spec: DownloadSpec, o: DownloadOptions): Promise<void> {
  if (o.signal?.aborted) throw new DownloadError('aborted');
  if (spec.kind !== 'file' && (!isPinnedSha(spec.treeSha256) || !spec.exe)) throw new DownloadError('unverified');
  let dest: string;
  try {
    dest = itemPath(o.voiceDir, spec.dest);
    if (spec.exe) itemPath(dest, spec.exe);
  } catch {
    throw new DownloadError('io');
  }
  let url = checkUrl(spec.url, false, o.policy);
  await sweepTmp(o.voiceDir);
  active++;
  const tmpDir = path.join(o.voiceDir, 'tmp');
  const base = path.join(tmpDir, `${spec.id}.${randomBytes(6).toString('hex')}`);
  const part = `${base}.part`;
  const unpacked = `${base}.x`;
  const old = `${base}.old`;
  // our own abort for the idle timeout, combined with the caller's
  const idleCtl = new AbortController();
  const netSignal = o.signal ? AbortSignal.any([o.signal, idleCtl.signal]) : idleCtl.signal;
  const idleMs = o.idleMs ?? IDLE_MS;
  const idle = <T>(p: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => {
        idleCtl.abort();
        reject(new DownloadError('status'));
      }, idleMs);
      p.then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(t);
          reject(e);
        },
      );
    });
  let res: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    await fs.promises.mkdir(tmpDir, { recursive: true });
    for (let hops = 0; ; hops++) {
      try {
        res = await idle(o.fetch(url.href, { redirect: 'manual', signal: netSignal }));
      } catch {
        throw new DownloadError(o.signal?.aborted ? 'aborted' : 'status');
      }
      // Chromium's fetch (Electron's net.fetch) may answer redirect:'manual' with an opaque redirect (no status, no
      // location), or follow the redirect by itself: either way this hop cannot be checked here → refused (Task 14).
      if (res.type === 'opaqueredirect' || res.redirected === true || !sameUrl(res.url, url)) throw new DownloadError('redirects');
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        if (!REDIRECT_STATUS.has(res.status)) throw new DownloadError('status');
        const loc = res.headers.get('location');
        if (!loc) throw new DownloadError('status');
        if (hops + 1 > MAX_REDIRECTS) throw new DownloadError('redirects');
        url = checkUrl(new URL(loc, url).href, true);
        continue;
      }
      break;
    }
    if (!res.ok || !res.body) throw new DownloadError('status');
    const announced = res.headers.get('content-length');
    if (announced !== null && Number(announced) !== spec.bytes) throw new DownloadError('size');
    const hash = createHash('sha256');
    const out = await fs.promises.open(part, 'w');
    let received = 0;
    try {
      reader = res.body.getReader();
      for (;;) {
        if (o.signal?.aborted) throw new DownloadError('aborted');
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await idle(reader.read());
        } catch {
          throw new DownloadError(o.signal?.aborted ? 'aborted' : 'status');
        }
        if (chunk.done) break;
        received += chunk.value.byteLength;
        if (received > spec.bytes) throw new DownloadError('size');
        hash.update(chunk.value);
        await out.write(chunk.value);
        o.onProgress?.(received, spec.bytes);
      }
      if (o.signal?.aborted) throw new DownloadError('aborted');
    } finally {
      await out.close();
    }
    if (received !== spec.bytes) throw new DownloadError('size');
    if (hash.digest('hex') !== spec.sha256) throw new DownloadError('hash');
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const rename = o.rename ?? ((a: string, b: string) => fs.promises.rename(a, b));
    if (spec.kind === 'file') {
      await swapIn(part, dest, old, rename);
      return;
    }
    await (o.extract ?? extractArchive)(part, spec.kind, unpacked, { cwd: runDirOf(o.voiceDir, 'extract'), ...(spec.strip ? { strip: spec.strip } : {}), ...(o.signal ? { signal: o.signal } : {}) });
    if (o.signal?.aborted) throw new DownloadError('aborted');
    const exe = await fs.promises.stat(itemPath(unpacked, spec.exe!)).catch(() => undefined);
    if (!exe?.isFile() || (await treeDigest(unpacked, o.signal)) !== spec.treeSha256) throw new DownloadError('hash');
    if (o.signal?.aborted) throw new DownloadError('aborted');
    await swapIn(unpacked, dest, old, rename);
  } catch (e) {
    // free the connection: the stream is locked to the reader once reading started
    await (reader ? reader.cancel() : res?.body?.cancel())?.catch(() => {});
    if (e instanceof DownloadError) throw e;
    throw new DownloadError(o.signal?.aborted ? 'aborted' : 'io');
  } finally {
    await fs.promises.rm(part, { force: true }).catch(() => {});
    await fs.promises.rm(unpacked, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    active--;
  }
}
