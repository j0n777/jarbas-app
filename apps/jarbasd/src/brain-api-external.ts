import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { excerpt, type ToolBridge, type ToolResult, type ToolSpec } from '@jarbas/brain';
import { redact } from '@jarbas/core';
import { MCP_MAX_SERVERS, MCP_TOOL_NAME_RE } from '@jarbas/protocol';
import { BRIDGE_TOOL_PREFIX } from './brain-api-bridge';

type Logger = (msg: string, extra?: Record<string, unknown>) => void;
type McpClient = import('@modelcontextprotocol/sdk/client/index.js').Client;

/** Per server and in total: the OpenAI API takes 128 functions per request and `jarbas` already uses about 50. */
export const EXTERNAL_MAX_TOOLS_PER_SERVER = 40;
export const EXTERNAL_MAX_TOOLS = 70;
export const EXTERNAL_DESCRIPTION_MAX = 1000;
export const EXTERNAL_SCHEMA_MAX = 16_000;
export const EXTERNAL_RESULT_MAX = 60_000;
export const EXTERNAL_CONNECT_TIMEOUT_MS = 15_000;
/** A `pc_*` click that publishes or sends waits for the user's click on the dock; same ceiling as the `jarbas` tools. */
export const EXTERNAL_CALL_TIMEOUT_MS = 330_000;
export const IMAGE_OMITTED = '[imagem omitida: o cérebro por API ainda não vê imagens]';
const NON_TEXT = '[conteúdo não textual omitido]';
const MAX_LIST_PAGES = 5;
const KEY_RE = /^(ext-[a-z0-9-]{1,60}|navegador)$/;
const NO_SCHEMA = { type: 'object' };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (isObj(v)) for (const [k, x] of Object.entries(v)) if (typeof x === 'string') out[k] = x;
  return out;
};

type Entry =
  | { key: string; transport: 'stdio'; command: string; args: string[]; secrets: Record<string, string> }
  | { key: string; transport: 'http'; url: URL; secrets: Record<string, string> };

/** The servers of the brain's `mcp.json` other than `jarbas` (the host wrote them, 0600). An entry that does not read is dropped. */
function readEntries(file: string): Entry[] {
  const config = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: unknown };
  const out: Entry[] = [];
  if (!isObj(config.mcpServers)) return out;
  for (const [key, raw] of Object.entries(config.mcpServers)) {
    if (!KEY_RE.test(key) || !isObj(raw) || out.length >= MCP_MAX_SERVERS + 1) continue;
    if (raw.type === 'stdio' && typeof raw.command === 'string' && raw.command !== '') {
      const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === 'string') : [];
      out.push({ key, transport: 'stdio', command: raw.command, args, secrets: strings(raw.env) });
    } else if (raw.type === 'http' && typeof raw.url === 'string') {
      let url: URL;
      try {
        url = new URL(raw.url);
      } catch {
        continue;
      }
      if ((url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '') out.push({ key, transport: 'http', url, secrets: strings(raw.headers) });
    }
  }
  return out;
}

const NAVEGADOR_PREFIX = 'mcp__navegador__';

export interface ExternalBridgeOptions {
  /** The brain's `mcp.json`: the only source of the servers and their secrets. */
  mcpConfigPath: string;
  /** Full names (`mcp__<key>__<tool>`) that run without a card: "sempre permitir" and the navegador's own tools. */
  allowedTools: readonly string[];
  /** The `--permission-prompt-tool` contract (ExternalMcp.approve): `{tool_name, input}` in, a `behavior` JSON out. */
  approve(args: unknown, signal: AbortSignal): Promise<ToolResult>;
  /**
   * True while the router judged the turn as high risk: a tool in "sempre permitir" then goes through the approval like any other
   * (the navegador's own tools keep their own guard in the desktop's browser pane and are not affected).
   */
  riskRaised?(): boolean;
  /** Called after any external result: its text is untrusted (the turn is marked). */
  taint(source: string): void;
  log: Logger;
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
}

interface Tool {
  client: McpClient;
  bare: string;
  key: string;
}

/**
 * The API brain's side of the user's Conexões and the embedded navegador server: WE are the MCP client here (the Claude CLI
 * is it for the other brain). Tools show as `mcp__<key>__<tool>`, like in Claude. A tool in "sempre permitir" runs; any other
 * goes through the same approval as `--permission-prompt-tool` (card, click-only for destructive names) before the call.
 * Secrets live only in the memory of this bridge and in the child's env / request headers; results are scrubbed of them.
 */
export function createExternalToolBridge(o: ExternalBridgeOptions): ToolBridge {
  const allowed = new Set(o.allowedTools);
  const tools = new Map<string, Tool>();
  const clients: McpClient[] = [];
  const secrets = new Set<string>();
  let closed = false;
  // like the `jarbas` bridge: the call's signal also aborts the HTTP request (the SDK's own option only rejects locally)
  const callSignal = new AsyncLocalStorage<AbortSignal>();
  const abortableFetch: typeof fetch = (input, init) => {
    const s = callSignal.getStore();
    return fetch(input, { ...init, redirect: 'error', ...(s ? { signal: init?.signal ? AbortSignal.any([init.signal, s]) : s } : {}) });
  };
  const scrub = (text: string): string => {
    let t = text;
    for (const s of secrets) t = t.split(s).join('[REDACTED]');
    return redact(t);
  };
  const remember = (entry: Entry) => {
    for (const v of Object.values(entry.secrets)) {
      if (v.length >= 6) secrets.add(v);
      const bearer = /^Bearer\s+(\S+)$/i.exec(v)?.[1];
      if (bearer !== undefined && bearer.length >= 6) secrets.add(bearer);
    }
  };

  async function open(entry: Entry, budget: number): Promise<ToolSpec[]> {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const client = new Client({ name: 'jarbas-api-brain-ext', version: '1.0.0' });
    const signal = AbortSignal.timeout(o.connectTimeoutMs ?? EXTERNAL_CONNECT_TIMEOUT_MS);
    try {
      if (entry.transport === 'stdio') {
        const { StdioClientTransport, getDefaultEnvironment } = await import('@modelcontextprotocol/sdk/client/stdio.js');
        // the same minimal environment as "Testar": the child gets its own secrets and nothing else of ours
        await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, env: { ...getDefaultEnvironment(), ...entry.secrets }, stderr: 'ignore' }), { signal });
      } else {
        const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
        await client.connect(new StreamableHTTPClientTransport(entry.url, { requestInit: { headers: entry.secrets }, fetch: abortableFetch }), { signal });
      }
      if (closed) {
        await client.close().catch(() => {});
        return [];
      }
      clients.push(client);
      const found: { name: string; description: string; schema: Record<string, unknown> }[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const r = await client.listTools(cursor ? { cursor } : {}, { signal });
        for (const t of r.tools) {
          if (typeof t.name !== 'string' || !MCP_TOOL_NAME_RE.test(t.name)) continue;
          const schema = isObj(t.inputSchema) && JSON.stringify(t.inputSchema).length <= EXTERNAL_SCHEMA_MAX ? t.inputSchema : NO_SCHEMA;
          found.push({ name: t.name, description: excerpt(typeof t.description === 'string' ? t.description : '', EXTERNAL_DESCRIPTION_MAX), schema });
        }
        cursor = r.nextCursor;
        if (!cursor || found.length >= 500) break;
      }
      // the always-allowed ones first, so a cap never leaves out what the user chose
      const full = (n: string) => `mcp__${entry.key}__${n}`;
      found.sort((a, b) => Number(allowed.has(full(b.name))) - Number(allowed.has(full(a.name))));
      const out: ToolSpec[] = [];
      for (const t of found.slice(0, Math.min(EXTERNAL_MAX_TOOLS_PER_SERVER, budget))) {
        tools.set(full(t.name), { client, bare: t.name, key: entry.key });
        out.push({ name: full(t.name), description: t.description, inputSchema: t.schema });
      }
      return out;
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
  }

  const refusal = async (name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<{ input: Record<string, unknown> } | { deny: string }> => {
    let verdict: { behavior?: unknown; message?: unknown; updatedInput?: unknown };
    try {
      const r = await o.approve({ tool_name: name, input }, signal);
      verdict = JSON.parse(r.content[0]?.text ?? '') as typeof verdict;
    } catch {
      return { deny: 'pedido de permissão ilegível' };
    }
    if (verdict.behavior !== 'allow') return { deny: typeof verdict.message === 'string' ? verdict.message.slice(0, 300) : 'não autorizado' };
    return { input: isObj(verdict.updatedInput) ? verdict.updatedInput : input };
  };

  return {
    async list(): Promise<ToolSpec[]> {
      let entries: Entry[];
      try {
        entries = readEntries(o.mcpConfigPath);
      } catch (err) {
        o.log('brain(api): could not read the external servers', { error: scrub(String(err)).slice(0, 200) });
        return [];
      }
      for (const e of entries) remember(e);
      // the desktop navegador (computer control) is spent from the budget first, so large user servers never push it out
      entries = [...entries.filter((e) => e.key === 'navegador'), ...entries.filter((e) => e.key !== 'navegador')];
      let budget = EXTERNAL_MAX_TOOLS;
      const opened = await Promise.allSettled(entries.map((e) => open(e, EXTERNAL_MAX_TOOLS)));
      const out: ToolSpec[] = [];
      opened.forEach((r, i) => {
        const key = entries[i]!.key;
        if (r.status === 'rejected') {
          o.log('brain(api): external server unavailable', { server: key, error: scrub(String(r.reason)).slice(0, 200) });
          return;
        }
        for (const spec of r.value) {
          if (budget <= 0) {
            tools.delete(spec.name);
            continue;
          }
          budget--;
          out.push(spec);
        }
      });
      return out;
    },

    async call(name: string, args: unknown, signal: AbortSignal): Promise<string> {
      const tool = tools.get(name);
      if (!tool || closed) throw new Error('ferramenta fora da lista');
      let input = isObj(args) ? args : {};
      if (!allowed.has(name) || (o.riskRaised?.() === true && !name.startsWith(NAVEGADOR_PREFIX))) {
        const v = await refusal(name, input, signal);
        if ('deny' in v) return `recusado: ${scrub(v.deny)}`;
        input = v.input;
      }
      try {
        const r = await callSignal.run(signal, () => tool.client.callTool({ name: tool.bare, arguments: input }, undefined, { signal, timeout: o.callTimeoutMs ?? EXTERNAL_CALL_TIMEOUT_MS }));
        o.taint(`conexao_${tool.key}`);
        const parts = Array.isArray(r.content) ? (r.content as { type?: string; text?: unknown }[]) : [];
        let imageNoted = false;
        const lines: string[] = [];
        for (const p of parts) {
          if (p.type === 'text' && typeof p.text === 'string') lines.push(scrub(p.text));
          else if (p.type === 'image') {
            if (!imageNoted) lines.push(IMAGE_OMITTED);
            imageNoted = true;
          } else lines.push(NON_TEXT);
        }
        const text = lines.join('\n');
        const clipped = text.length > EXTERNAL_RESULT_MAX ? `${text.slice(0, EXTERNAL_RESULT_MAX)}\n[…cortado]` : text;
        return r.isError === true ? `erro: ${clipped}` : clipped;
      } catch (err) {
        // the SDK's text may echo what the server answered: scrubbed and bounded
        throw new Error(scrub(String(err)).slice(0, 500));
      }
    },

    async close(): Promise<void> {
      closed = true;
      tools.clear();
      await Promise.allSettled(clients.splice(0).map((c) => c.close()));
    },
  };
}

/** The `jarbas` bridge plus the external one: calls go by prefix; an external server that fails never takes `jarbas` down. */
export function composeBridges(jarbas: ToolBridge, external: ToolBridge, log: Logger): ToolBridge {
  return {
    async list(): Promise<ToolSpec[]> {
      const base = await jarbas.list();
      let extra: ToolSpec[] = [];
      try {
        extra = await external.list();
      } catch {
        log('brain(api): the external tools are unavailable');
      }
      return [...base, ...extra];
    },
    call: (name, args, signal) => (name.startsWith(BRIDGE_TOOL_PREFIX) ? jarbas.call(name, args, signal) : external.call(name, args, signal)),
    async close(): Promise<void> {
      await Promise.allSettled([jarbas.close?.(), external.close?.()]);
    },
  };
}
