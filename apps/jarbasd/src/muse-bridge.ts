import { spawn } from 'node:child_process';
import os from 'node:os';
import { toSpawnCommand } from '@jarbas/adapter-pty';
import { redact, safeCut, stripControl } from '@jarbas/core';
import { killTree, minimalEnv, resolveExecutable } from '@jarbas/platform';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { exitDetail, systemCode, waited, withDetail } from './bridge-detail';

/*
 * Muse bridge (optional, experimental): send ONE prompt to Meta's Muse agent through the community tool `muse-assistant`
 * (the user installs and logs in by themselves) and read the reply. Muse has no official chat API: the tool speaks an
 * unofficial protocol with the user's own Meta session and may stop working at any time.
 *
 * Only its MCP stdio server is used (`muse-assistant mcp`): the arguments are fixed and the prompt travels as JSON over
 * stdin — on Windows the npm binary is a .cmd shim, so user text must never be on a command line. The bridge never reads
 * the tool's data folder, cookies or auth files. Everything the tool returns is untrusted external text.
 *
 * ASSUMED, not verified against the real tool: the input schemas of `muse_chat` / `muse_status` and what they return.
 */

export type MuseCode =
  | 'disabled'
  | 'not_installed'
  | 'run_failed'
  | 'timeout'
  | 'not_logged_in'
  | 'bad_tool_shape'
  | 'invalid_input'
  | 'empty_reply'
  | 'failed'
  | 'cancelled'
  | 'busy';

/** Fixed PT-BR reasons (never a path, a stderr line or a message text). */
export const MUSE_REASON: Readonly<Record<MuseCode, string>> = {
  disabled: 'a ponte com o Muse está desligada',
  not_installed: 'o muse-assistant não está instalado neste computador',
  run_failed: 'não consegui executar o muse-assistant',
  timeout: 'o Muse demorou demais para responder',
  not_logged_in: 'o muse-assistant não está conectado à sua conta: abra um terminal e rode: muse-assistant auth login',
  bad_tool_shape: 'o muse-assistant instalado tem um formato que esta ponte não reconhece',
  invalid_input: 'texto ou conversa inválidos para o Muse',
  empty_reply: 'o Muse terminou sem escrever resposta',
  failed: 'o Muse terminou com erro',
  cancelled: 'o pedido ao Muse foi cancelado',
  busy: 'já existe um pedido ao Muse em andamento',
};

/** `detail`: exit code, seconds or the system's error code (bridge-detail.ts), never anything the program printed. */
export class MuseError extends Error {
  constructor(readonly code: MuseCode, detail?: string) {
    super(withDetail(MUSE_REASON[code], detail));
    this.name = 'MuseError';
  }
}

export const MUSE_TEXT_MAX = 4000;
export const MUSE_REPLY_MAX = 8000;
export const MUSE_ASK_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 10_000;
const OUTPUT_MAX_BYTES = 2 * 1024 * 1024;
const DETECT_OK_TTL_MS = 5 * 60_000;
const DETECT_FAIL_TTL_MS = 30_000;
const THREAD_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const PROMPT_KEYS = ['message', 'prompt', 'text', 'query'];
const THREAD_KEYS = ['session', 'sessionId', 'session_id', 'thread', 'threadId', 'idOrAlias'];
const NEW_THREAD_KEYS = ['newThread', 'new_thread'];

export interface MuseBridgeOptions {
  /** Read on every call; the bridge is off unless this says so. */
  enabled(): boolean;
  /** Resolves a bare command name to an executable (default: the platform's resolveExecutable). */
  resolve?(name: string): Promise<string | undefined>;
  /** Overrides the lookup entirely (tests: node + a fake script). */
  binary?: { file: string; args?: readonly string[] };
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface MuseStatus {
  available: boolean;
  loggedIn?: boolean;
  reason?: string;
}

export interface MuseAskOptions {
  thread?: string;
  newThread?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface MuseBridge {
  /** The installed executable; throws MuseError (disabled / not_installed). */
  detect(): Promise<{ file: string }>;
  /** Never throws. */
  status(): Promise<MuseStatus>;
  /** One prompt, one reply (sanitized and capped). One at a time. */
  ask(text: string, opts?: MuseAskOptions): Promise<{ reply: string; thread?: string }>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * MCP stdio over our own spawn (the SDK's transport cannot hide the window nor kill the whole tree): no shell beyond what
 * a .cmd shim needs, exactly the environment given, stderr dropped, output capped. `close` kills the child tree.
 */
function stdioTransport(file: string, args: string[], env: Record<string, string>): Transport & { exitCode(): number | null | undefined } {
  let child: ReturnType<typeof spawn> | undefined;
  let closing: Promise<void> | undefined;
  let exited: Promise<void> = Promise.resolve();
  const buffer = new ReadBuffer();
  let bytes = 0;
  const transport: Transport & { exitCode(): number | null | undefined } = {
    exitCode: () => child?.exitCode,
    start: () =>
      new Promise<void>((resolve, reject) => {
        const cmd = toSpawnCommand(file, args, process.platform, env);
        const opts = { env, cwd: os.tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] as ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32' };
        const c = typeof cmd.args === 'string' ? spawn(cmd.file, [cmd.args], { ...opts, windowsVerbatimArguments: true }) : spawn(cmd.file, cmd.args, opts);
        child = c;
        exited = new Promise((done) => c.once('close', () => done()));
        c.once('spawn', () => resolve());
        c.on('error', (e) => reject(e));
        c.once('close', () => transport.onclose?.());
        c.stdin.on('error', () => {});
        c.stdout.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > OUTPUT_MAX_BYTES) {
            void transport.close();
            return;
          }
          buffer.append(chunk);
          for (;;) {
            try {
              const message = buffer.readMessage();
              if (message === null) break;
              transport.onmessage?.(message);
            } catch (err) {
              transport.onerror?.(err as Error);
            }
          }
        });
      }),
    send: (message) =>
      new Promise<void>((resolve, reject) => {
        if (!child?.stdin?.writable) reject(new Error('closed'));
        else child.stdin.write(serializeMessage(message), (err) => (err ? reject(err) : resolve()));
      }),
    close: () =>
      (closing ??= (async () => {
        const c = child;
        if (c?.pid === undefined) return;
        if (c.exitCode === null && c.signalCode === null) await killTree(c.pid).catch(() => {});
        // bounded: a grandchild that outlived the tree kill may still hold the pipe open
        await Promise.race([exited, new Promise((r) => setTimeout(r, 2000).unref())]);
        c.stdout?.destroy();
      })()),
  };
  return transport;
}

/** The text parts of a tool result, joined. */
const textOf = (result: unknown): string => {
  const content = isObj(result) && Array.isArray(result.content) ? (result.content as unknown[]) : [];
  return content.flatMap((p) => (isObj(p) && p.type === 'text' && typeof p.text === 'string' ? [p.text] : [])).join('\n');
};

/** The object a result carries: `structuredContent`, or a text that is a JSON object. */
const dataOf = (result: unknown): Record<string, unknown> => {
  if (isObj(result) && isObj(result.structuredContent)) return result.structuredContent;
  try {
    const parsed: unknown = JSON.parse(textOf(result));
    return isObj(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/**
 * Conservative: only an explicit boolean named loggedIn / logged_in / authenticated in a successful `muse_status` result
 * counts. Words in free text are never interpreted: anything else leaves the login state unknown.
 */
const loggedInOf = (result: unknown): boolean | undefined => {
  if (isObj(result) && result.isError === true) return undefined;
  const data = dataOf(result);
  for (const k of ['loggedIn', 'logged_in', 'authenticated']) if (typeof data[k] === 'boolean') return data[k] as boolean;
  return undefined;
};

/** Maps the prompt (and thread) onto `muse_chat`'s input schema; anything it cannot fill faithfully is `bad_tool_shape`. */
function chatArguments(schema: unknown, prompt: string, thread: string | undefined, newThread: boolean): Record<string, unknown> {
  const props = isObj(schema) && isObj(schema.properties) ? schema.properties : {};
  const required = isObj(schema) && Array.isArray(schema.required) ? (schema.required as unknown[]).filter((k): k is string => typeof k === 'string') : [];
  const isString = (k: string) => {
    const p = props[k];
    return Object.hasOwn(props, k) && isObj(p) && (p.type === undefined || p.type === 'string') && p.enum === undefined;
  };
  const candidates = required.filter((k) => isString(k) && !THREAD_KEYS.includes(k));
  const promptKey = candidates.length === 1 ? candidates[0] : PROMPT_KEYS.find(isString);
  if (promptKey === undefined) throw new MuseError('bad_tool_shape');
  const out: Record<string, unknown> = { [promptKey]: prompt };
  // a thread the tool cannot receive would send the prompt to another conversation: refuse instead
  if (thread !== undefined) {
    const key = THREAD_KEYS.find(isString);
    if (key === undefined) throw new MuseError('bad_tool_shape');
    out[key] = thread;
  }
  if (newThread) {
    const key = NEW_THREAD_KEYS.find((k) => Object.hasOwn(props, k));
    if (key === undefined) throw new MuseError('bad_tool_shape');
    out[key] = true;
  }
  if (required.some((k) => !(k in out))) throw new MuseError('bad_tool_shape');
  return out;
}

export function createMuseBridge(o: MuseBridgeOptions): MuseBridge {
  const env = o.env ?? process.env;
  const resolve = o.resolve ?? ((name: string) => resolveExecutable(name, env));
  const now = o.now ?? Date.now;
  let cache: { at: number; file: string | undefined } | undefined;
  let busy = false;

  const detect = async (): Promise<{ file: string }> => {
    if (!o.enabled()) throw new MuseError('disabled');
    if (o.binary) return { file: o.binary.file };
    if (!cache || now() - cache.at >= (cache.file ? DETECT_OK_TTL_MS : DETECT_FAIL_TTL_MS)) {
      const file = await resolve('muse-assistant').catch(() => undefined);
      cache = { at: now(), file };
    }
    if (!cache.file) throw new MuseError('not_installed');
    return { file: cache.file };
  };

  /** One server process for one operation, killed at the end, on timeout and on abort. */
  const withServer = async <T>(timeoutMs: number, signal: AbortSignal | undefined, fn: (client: Client, req: { signal: AbortSignal; timeout: number }) => Promise<T>): Promise<T> => {
    const { file } = await detect();
    if (signal?.aborted) throw new MuseError('cancelled');
    const transport = stdioTransport(file, [...(o.binary?.args ?? []), 'mcp'], minimalEnv(env, ['MUSE_ASSISTANT_HOME']));
    const client = new Client({ name: 'jarbas-muse', version: '1.0.0' });
    const stop = new AbortController();
    let timedOut = false;
    const abort = () => stop.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      stop.abort();
    }, timeoutMs);
    // our own deadline decides (the SDK's default of 60 s would cut a long reply short)
    const req = { signal: stop.signal, timeout: timeoutMs + 5000 };
    let connected = false;
    try {
      await client.connect(transport, req);
      connected = true;
      return await fn(client, req);
    } catch (err) {
      if (signal?.aborted) throw new MuseError('cancelled');
      if (timedOut) throw new MuseError('timeout', waited(timeoutMs));
      if (err instanceof MuseError) throw err;
      throw new MuseError(connected ? 'failed' : 'run_failed', systemCode(err) ?? exitDetail(transport.exitCode()));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      await transport.close();
      await client.close().catch(() => {});
    }
  };

  const status = async (): Promise<MuseStatus> => {
    try {
      const loggedIn = await withServer(STATUS_TIMEOUT_MS, undefined, async (client, req) =>
        loggedInOf(await client.callTool({ name: 'muse_status', arguments: {} }, undefined, req)),
      );
      return { available: true, ...(loggedIn === undefined ? {} : { loggedIn }), ...(loggedIn === false ? { reason: MUSE_REASON.not_logged_in } : {}) };
    } catch (err) {
      return { available: false, reason: err instanceof MuseError ? err.message : MUSE_REASON.run_failed };
    }
  };

  const ask = async (text: string, opts: MuseAskOptions = {}): Promise<{ reply: string; thread?: string }> => {
    if (!o.enabled()) throw new MuseError('disabled');
    const prompt = stripControl(text).trim();
    const { thread, newThread = false } = opts;
    if (prompt === '' || prompt.length > MUSE_TEXT_MAX || (thread !== undefined && (!THREAD_RE.test(thread) || newThread))) throw new MuseError('invalid_input');
    if (busy) throw new MuseError('busy');
    busy = true;
    try {
      return await withServer(opts.timeoutMs ?? MUSE_ASK_TIMEOUT_MS, opts.signal, async (client, req) => {
        const chat = (await client.listTools({}, req)).tools.find((t) => t.name === 'muse_chat');
        if (!chat) throw new MuseError('bad_tool_shape');
        const result = await client.callTool({ name: chat.name, arguments: chatArguments(chat.inputSchema, prompt, thread, newThread) }, undefined, req);
        if (result.isError === true) {
          const state = await client.callTool({ name: 'muse_status', arguments: {} }, undefined, { ...req, timeout: STATUS_TIMEOUT_MS }).catch(() => undefined);
          throw new MuseError(loggedInOf(state) === false ? 'not_logged_in' : 'failed');
        }
        const reply = redact(stripControl(textOf(result))).trim();
        if (reply === '') throw new MuseError('empty_reply');
        const data = dataOf(result);
        const used = [...THREAD_KEYS.map((k) => data[k]), thread].find((v): v is string => typeof v === 'string' && THREAD_RE.test(v) && redact(v) === v);
        return {
          reply: reply.length > MUSE_REPLY_MAX ? `${safeCut(reply, MUSE_REPLY_MAX)}\n[resposta cortada]` : reply,
          ...(used === undefined ? {} : { thread: used }),
        };
      });
    } finally {
      busy = false;
    }
  };

  return { detect, status, ask };
}
