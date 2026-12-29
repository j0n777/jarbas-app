import { isLocalBaseUrl } from '@jarbas/brain';
import { BRIDGE_TOOL_PREFIX } from './brain-api-bridge';

/**
 * The only jarbas tools a compact-profile brain (a small local model) is offered, by the name the model sees. Read-only
 * tools plus `abrir_tela` (it only shows one of Jarbas's own screens). Nothing here writes, sends, deletes, runs commands,
 * controls the PC or the browser, or changes connections: that is the main brain's job.
 */
export const COMPACT_TOOL_ALLOWLIST: readonly string[] = [
  'list_projects', // projects the user registered
  'list_sessions', // work sessions and their status
  'read_session', // recent output of one session (untrusted data)
  'buscar_conversas', // search the history of conversations with the user
  'listar_memorias', // the approved memories
  'listar_tarefas', // open tasks
  'ver_tarefa', // one task: card, notes, sessions
  'jarbas_wiki', // the app's own manual (read-only)
  'buscar_nota', // search the user's Obsidian vault (only present when a vault is chosen)
  'ler_nota', // read one vault note
  'abrir_tela', // open a Jarbas screen (no card: it only shows it)
].map((n) => `${BRIDGE_TOOL_PREFIX}${n}`);

const ALLOWED = new Set(COMPACT_TOOL_ALLOWLIST);

export const isCompactTool = (name: string): boolean => ALLOWED.has(name);

/** How long the daemon waits for a local server's `/props` (it answers in milliseconds when it is up). */
export const LOCAL_PROPS_TIMEOUT_MS = 1500;
const PROPS_BODY_MAX = 100_000;
export const LOCAL_CONTEXT_MIN = 2048;
export const LOCAL_CONTEXT_MAX = 2_000_000;

/**
 * The context window (tokens, one slot) a local llama.cpp server reports at `<origin>/props`. Only for a local address
 * (localhost, 127.0.0.1, [::1]); any failure (no such route, bad body, too big, slow, out of range) is undefined and the
 * caller keeps its assumption. No key, no header, no redirect, bounded time and body.
 */
export async function readLocalContextWindow(baseUrl: string, fetchFn: typeof fetch = fetch, timeoutMs = LOCAL_PROPS_TIMEOUT_MS): Promise<number | undefined> {
  if (!isLocalBaseUrl(baseUrl)) return undefined;
  try {
    const res = await fetchFn(`${new URL(baseUrl).origin}/props`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok || !res.body) return undefined;
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > PROPS_BODY_MAX) {
      await res.body.cancel().catch(() => {});
      return undefined;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PROPS_BODY_MAX) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { default_generation_settings?: { n_ctx?: unknown } };
    const n = body.default_generation_settings?.n_ctx;
    return typeof n === 'number' && Number.isInteger(n) && n >= LOCAL_CONTEXT_MIN && n <= LOCAL_CONTEXT_MAX ? n : undefined;
  } catch {
    return undefined;
  }
}
