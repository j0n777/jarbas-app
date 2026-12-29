import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import type { ToolBridge, ToolSpec } from '@jarbas/brain';
import { redact } from '@jarbas/core';
import { APPROVAL_TOOL_NAME } from './mcp-route';

type Logger = (msg: string, extra?: Record<string, unknown>) => void;

/** The prefix the model sees (the brain prompt and the cards name the tools `mcp__jarbas__<tool>`). */
export const BRIDGE_TOOL_PREFIX = 'mcp__jarbas__';
/** A jarbas tool may wait up to 4 minutes for the user's card; the SDK's own default is 60 s. */
export const BRIDGE_CALL_TIMEOUT_MS = 330_000;
const MAX_LIST_PAGES = 5;
const MAX_TOOLS = 200;
const NON_TEXT = '[conteúdo não textual omitido]';

export interface McpToolBridgeOptions {
  /** The brain's `mcp.json` (the BrainHost writes it, 0600, before it creates the provider): the only source of the URL and the token. */
  mcpConfigPath: string;
  log: Logger;
  callTimeoutMs?: number;
}

interface Endpoint {
  url: URL;
  authorization: string;
}

function readEndpoint(file: string): Endpoint {
  const config = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: { jarbas?: { url?: unknown; headers?: { Authorization?: unknown } } } };
  const j = config.mcpServers?.jarbas;
  if (typeof j?.url !== 'string' || typeof j.headers?.Authorization !== 'string') throw new Error('configuração do cérebro sem o servidor jarbas');
  const url = new URL(j.url);
  // the token only ever goes to this machine's daemon
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port === '' || url.username !== '' || url.password !== '' || url.pathname !== '/mcp') {
    throw new Error('o servidor jarbas deve estar em http://127.0.0.1:<porta>/mcp');
  }
  if (!j.headers.Authorization.startsWith('Bearer ')) throw new Error('configuração do cérebro sem o token');
  return { url, authorization: j.headers.Authorization };
}

/**
 * The API brain's ToolBridge: an MCP client of the daemon's own `jarbas` endpoint, with the brain credential, so policy, cards
 * and audit apply exactly as they do for the Claude CLI. Only tools the endpoint listed can be called; the internal card tool
 * is never offered. Each tool is shown to the model as `mcp__jarbas__<tool>`.
 */
export function createMcpToolBridge(o: McpToolBridgeOptions): ToolBridge {
  const timeout = o.callTimeoutMs ?? BRIDGE_CALL_TIMEOUT_MS;
  const allowed = new Set<string>();
  let client: import('@modelcontextprotocol/sdk/client/index.js').Client | undefined;
  let token = '';
  // The SDK's own `signal` option only rejects locally: the HTTP request (and with it a pending confirmation card on the
  // daemon) would stay open. So the call's signal also aborts the transport's fetch.
  const callSignal = new AsyncLocalStorage<AbortSignal>();
  const abortableFetch: typeof fetch = (input, init) => {
    const s = callSignal.getStore();
    return fetch(input, s ? { ...init, signal: init?.signal ? AbortSignal.any([init.signal, s]) : s } : init);
  };
  const scrub = (s: string) => redact(token.length > 0 ? s.split(token).join('[REDACTED]') : s).slice(0, 500);

  const connect = async () => {
    if (client) return client;
    const ep = readEndpoint(o.mcpConfigPath);
    token = ep.authorization.slice('Bearer '.length);
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const c = new Client({ name: 'jarbas-api-brain', version: '1.0.0' });
    await c.connect(new StreamableHTTPClientTransport(ep.url, { requestInit: { headers: { Authorization: ep.authorization } }, fetch: abortableFetch }));
    client = c;
    return c;
  };

  return {
    async list(): Promise<ToolSpec[]> {
      let c: Awaited<ReturnType<typeof connect>>;
      try {
        c = await connect();
      } catch (err) {
        o.log('brain(api): could not connect to the jarbas tools', { error: scrub(String(err)) });
        throw new Error('ferramentas do cérebro indisponíveis');
      }
      const out: ToolSpec[] = [];
      allowed.clear();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const r = await c.listTools(cursor ? { cursor } : {}, { timeout: 30_000 });
        for (const t of r.tools) {
          if (t.name === APPROVAL_TOOL_NAME || out.length >= MAX_TOOLS) continue;
          allowed.add(t.name);
          out.push({ name: `${BRIDGE_TOOL_PREFIX}${t.name}`, description: t.description ?? '', inputSchema: t.inputSchema as Record<string, unknown> });
        }
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      return out;
    },

    async close(): Promise<void> {
      const c = client;
      client = undefined;
      allowed.clear();
      await c?.close().catch(() => {});
    },

    async call(name: string, args: unknown, signal: AbortSignal): Promise<string> {
      const bare = name.startsWith(BRIDGE_TOOL_PREFIX) ? name.slice(BRIDGE_TOOL_PREFIX.length) : undefined;
      if (bare === undefined || !allowed.has(bare) || !client) throw new Error('ferramenta fora da lista');
      const argsObj = typeof args === 'object' && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
      try {
        const c = client;
        const r = await callSignal.run(signal, () => c.callTool({ name: bare, arguments: argsObj }, undefined, { signal, timeout }));
        const content = Array.isArray(r.content) ? (r.content as { type?: string; text?: unknown }[]) : [];
        return content.map((c) => (c.type === 'text' && typeof c.text === 'string' ? c.text : NON_TEXT)).join('\n');
      } catch (err) {
        // the SDK's text may echo what the server answered: scrubbed and bounded
        throw new Error(scrub(String(err)));
      }
    },
  };
}
