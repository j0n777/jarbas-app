import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { killTree } from '@jarbas/platform';
import { toSpawnCommand } from './pty-adapter';

/*
 * A private OpenCode 2 server for one Jarbas session. `serve --stdio` prints its URL on stdout, removes the password from its
 * own environment (so the agent's shell commands never see it) and exits when stdin closes: it cannot outlive the daemon.
 */

export interface OpencodeServer {
  url: string;
  password: string;
  /** JSON over the server's API; throws on a non-2xx answer. */
  api(method: 'GET' | 'POST', route: string, body?: unknown): Promise<unknown>;
  /** The event stream, until it ends, fails or `signal` aborts. */
  events(onEvent: (event: unknown) => void, signal: AbortSignal): Promise<void>;
  /** False once the server process is gone. */
  alive(): boolean;
  close(): Promise<void>;
}

export interface OpencodeServerOptions {
  file: string;
  cwd: string;
  env: Record<string, string>;
}

const READY_TIMEOUT_MS = 30_000;
const API_TIMEOUT_MS = 10_000;
const CLOSE_WAIT_MS = 2000;
const MAX_FRAME = 8 * 1024 * 1024;

export async function startOpencodeServer(o: OpencodeServerOptions): Promise<OpencodeServer> {
  const password = randomBytes(32).toString('base64url');
  const cmd = toSpawnCommand(o.file, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0']);
  const child: ChildProcess = spawn(cmd.file, typeof cmd.args === 'string' ? [cmd.args] : cmd.args, {
    cwd: o.cwd,
    env: { ...o.env, OPENCODE_PASSWORD: password },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    windowsVerbatimArguments: typeof cmd.args === 'string',
  });
  let exited = false;
  const gone = new Promise<void>((resolve) => {
    const done = () => {
      exited = true;
      resolve();
    };
    child.once('exit', done);
    child.once('error', done);
  });
  child.stdin?.on('error', () => {});
  const close = async (): Promise<void> => {
    if (exited) return;
    child.stdin?.end();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([gone, new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_WAIT_MS)))]);
    clearTimeout(timer);
    if (!exited && child.pid !== undefined) await killTree(child.pid).catch(() => {});
  };

  let url: string;
  try {
    url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('o servidor do OpenCode não respondeu a tempo')), READY_TIMEOUT_MS);
      let buf = '';
      child.stdout?.on('data', (d: Buffer) => {
        if (buf.includes('\n') || buf.length > 4096) return;
        buf += d.toString('utf8');
        const end = buf.indexOf('\n');
        if (end < 0) return;
        clearTimeout(timer);
        try {
          const found = (JSON.parse(buf.slice(0, end)) as { url?: unknown }).url;
          if (typeof found !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(found)) throw new Error();
          resolve(found.replace(/\/$/, ''));
        } catch {
          reject(new Error('o servidor do OpenCode respondeu algo inesperado'));
        }
      });
      void gone.then(() => {
        clearTimeout(timer);
        reject(new Error('o servidor do OpenCode não subiu'));
      });
    });
  } catch (err) {
    await close();
    throw err;
  }

  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' };
  return {
    url,
    password,
    alive: () => !exited,
    close,
    async api(method, route, body) {
      const res = await fetch(url + route, {
        method,
        headers,
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!res.ok) throw new Error(`OpenCode respondeu ${res.status}`);
      const text = await res.text();
      return text ? (JSON.parse(text) as unknown) : undefined;
    },
    async events(onEvent, signal) {
      const res = await fetch(`${url}/api/event`, { headers, signal });
      if (!res.ok || !res.body) throw new Error(`OpenCode respondeu ${res.status}`);
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let end: number;
        while ((end = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, end);
          buf = buf.slice(end + 2);
          if (!frame.startsWith('data: ')) continue;
          try {
            onEvent(JSON.parse(frame.slice(6)));
          } catch {
            // one unreadable frame never stops the stream
          }
        }
        if (buf.length > MAX_FRAME) throw new Error('evento grande demais');
      }
    },
  };
}
