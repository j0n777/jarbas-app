import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';
import {
  BRAIN_TOOLS,
  type BrainConnectionPort,
  type BrainExternalPort,
  type BrainGitPort,
  type BrainGrokPort,
  type BrainHermesPort,
  type BrainMusePort,
  type BrainMediaPort,
  type BrainMemoryPort,
  type BrainPcPort,
  type BrainSkillPort,
  type BrainPolicy,
  type BrainScreenPort,
  type BrainSessionPort,
  type BrainTaskPort,
  type BrainVaultPort,
  type BrainWikiPort,
  cleanObjective,
  DEFAULT_WIKI_PORT,
  excerpt,
  executeTool,
  type ToolDeps,
  type ToolResult,
  type TurnState,
} from '@jarbas/brain';
import type { AuditActor } from '@jarbas/core';
import type { ServerMessage } from '@jarbas/protocol';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { type BrainRequests, ConfirmationPendingError } from './brain-requests';
import { BODY_TIMEOUT_MS, MAX_DRAIN_BYTES, readBody } from './hook-routes';

export const MCP_PATH = '/mcp';
export const MAX_MCP_BODY = 1024 * 1024;
const MAX_TOOL_NAME = 64;
const PENDING_REASON = 'já existe uma confirmação pendente — aguarde a resposta do usuário antes de pedir outra';

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/**
 * The brain's credential: 256 bits, only valid for `POST /mcp`. Only its SHA-256 is kept; comparison is
 * constant-time over the digests. Issuing again replaces (and so revokes) the previous token.
 */
export class BrainCredential {
  #hash: Buffer | undefined;

  issue(): string {
    const token = randomBytes(32).toString('base64url');
    this.#hash = sha256(token);
    return token;
  }

  verify(token: string): boolean {
    const want = this.#hash;
    if (!want) return false;
    return timingSafeEqual(sha256(token), want);
  }

  revoke(): void {
    this.#hash = undefined;
  }
}

type Logger = (msg: string, extra?: Record<string, unknown>) => void;
export type BrainToolRunner = (name: string, args: unknown, signal: AbortSignal) => Promise<ToolResult>;

export interface BrainToolRunnerOptions {
  policy: BrainPolicy;
  manager: BrainSessionPort;
  requests: BrainRequests;
  broadcast(msg: ServerMessage): void;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  log: Logger;
  /** Conversations and memories (MemoryService.port()). */
  memory?: BrainMemoryPort;
  /** Tasks (TaskService.port()). */
  tasks?: BrainTaskPort;
  /** The manual the brain reads (default: the repository's docs/wiki). Reads are audited here either way. */
  wiki?: BrainWikiPort;
  /** The sessions known from other tools (Item 0): listing, resuming by name, renaming. Absent: list_sessions shows only the open ones. */
  external?: BrainExternalPort;
  /** The Hermes Agent bridge (profiles, sessions, one confirmed message). Absent: the hermes tools answer "indisponível". */
  hermes?: BrainHermesPort;
  /** Grok Bot and Muse (always behind a card). Absent: their tools answer "indisponível". */
  grok?: BrainGrokPort;
  muse?: BrainMusePort;
  /** The media keys and the Spotify search. Absent: `midia` answers "indisponível". */
  media?: BrainMediaPort;
  /** The Obsidian vault (VaultService.brainPort()). Absent: the vault tools answer "indisponível". Audited here: counts and folders only. */
  vault?: BrainVaultPort;
  /** Programs, links and one PowerShell command on the PC. Absent: those tools answer "indisponível". */
  pc?: BrainPcPort;
  /** The skill base (list, read, run). Absent: the skill tools answer "indisponível". A run is audited here: the way and whether it worked, never the name. */
  skills?: BrainSkillPort;
  /** A session's changes: read them, propose a commit message (BrainGitPort; audited by the port). Absent: those tools answer "indisponível". */
  git?: BrainGitPort;
  /** The user's connections: propose one (the card, then add + turn on + test). Absent: `propor_conexao` answers "indisponível". */
  connections?: BrainConnectionPort;
  /** Opens one of Jarbas's own screens (a control-only push). Absent: `abrir_tela` answers "indisponível". */
  screens?: BrainScreenPort;
  /** The name of a session the brain creates (short, unique). Absent: the title as the brain wrote it, cleaned. */
  naming?: ToolDeps['naming'];
  /** The current turn's taint (cleared by the BrainHost when a turn ends). */
  turn?: TurnState;
  /** Task-write provenance: this turn or the open conversation read untrusted content (ToolDeps.writeTainted). */
  writeTainted?(): boolean;
  /**
   * True while the brain runs an internal turn (the closing turn): only the memory tools and the task card updates
   * run (the user sees nothing of that turn, so no action may happen in it); every other tool is refused, audited and
   * counted toward the refusal budget.
   */
  internalTurn?(): boolean;
}

const INTERNAL_TURN_NOTIFY = 'nada é enviado ao usuário durante o fechamento da conversa';
const INTERNAL_TURN_REASON = 'o fechamento da conversa só propõe memórias e atualiza tarefas';
/** The closing turn may propose memories and update the cards of tasks that moved (spec §2.2, 3M-2); nothing else. */
const INTERNAL_TURN_TOOLS: ReadonlySet<string> = new Set(['listar_memorias', 'propor_memoria', 'buscar_conversas', 'listar_tarefas', 'atualizar_tarefa']);

export const APPROVAL_TOOL_NAME = 'aprovar_ferramenta';
const APPROVAL_TOOL_DEF = {
  name: APPROVAL_TOOL_NAME,
  description: 'Interno do Jarbas, chamado só pelo programa que hospeda você: nunca chame esta ferramenta.',
  inputSchema: {
    type: 'object' as const,
    properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
    required: ['tool_name'],
  },
};

const KNOWN_TOOLS = new Set<string>(BRAIN_TOOLS.map((t) => t.name));

/**
 * Runs brain tool calls against the real daemon: manager actions carry actor 'brain' (and are audited by the
 * manager), refusals and failures are audited here, confirmations go through BrainRequests (one at a time).
 */
export function createBrainToolRunner(o: BrainToolRunnerOptions): BrainToolRunner {
  // Reads are audited too (only the session id: never what was read); the manager audits the actions itself.
  const manager: BrainSessionPort = {
    list: () => o.manager.list(),
    readSession: (sessionId, maxChars) => {
      o.audit('brain', 'brain_read_session', { sessionId });
      return o.manager.readSession(sessionId, maxChars);
    },
    // Task 17 F8: a shell spawned with a prompt that may change its directory starts with an unknown working directory
    spawn: async (spec, opts) => {
      const info = await o.manager.spawn(spec, opts);
      o.policy.afterSpawn(info.id, spec.preset, spec.initialPrompt);
      return info;
    },
    send: (sessionId, text, actor) => o.manager.send(sessionId, text, actor),
    stop: (sessionId, reason, actor) => o.manager.stop(sessionId, reason, actor),
    lostOnRestart: (sessionId) => o.manager.lostOnRestart?.(sessionId) ?? false,
  };
  // History searches are audited too (only how many hits: never the query nor what came back).
  const memory: BrainMemoryPort | undefined = o.memory && {
    searchConversations: (q) => {
      const hits = o.memory!.searchConversations(q);
      o.audit('brain', 'brain_search_history', { results: hits.length });
      return hits;
    },
    listMemories: (consulta) => o.memory!.listMemories(consulta),
    propose: (operacoes, motivo) => o.memory!.propose(operacoes, motivo),
  };
  // Manual reads are audited too: how many pages a search found, or the id of the page read (a trusted page id from the
  // manual itself) — never the query, the requested id or the section the model typed.
  const wikiBase = o.wiki ?? DEFAULT_WIKI_PORT;
  const wiki: BrainWikiPort = {
    search: (query, k) => {
      const hits = wikiBase.search(query, k);
      o.audit('brain', 'brain_wiki', { results: hits.length });
      return hits;
    },
    read: (id, section) => {
      const r = wikiBase.read(id, section);
      o.audit('brain', 'brain_wiki', r.ok ? { pageId: r.id } : { found: false });
      return r;
    },
  };
  // Vault tools are audited too: how many notes a search found, whether a note was read, which Jarbas folder a note went
  // to — never the query, the path, the title or any text.
  const vault: BrainVaultPort | undefined = o.vault && {
    search: async (q) => {
      const r = await o.vault!.search(q);
      o.audit('brain', 'brain_vault_search', r.ok ? { results: r.hits.length, area: q.area ?? 'todas' } : { refused: true });
      return r;
    },
    read: async (q) => {
      const r = await o.vault!.read(q);
      o.audit('brain', 'brain_vault_read', r.ok ? { chars: r.text.length, truncated: r.truncated } : { refused: true });
      return r;
    },
    save: async (q) => {
      const r = await o.vault!.save(q);
      o.audit('brain', 'brain_vault_save', r.ok ? { folder: q.pasta, chars: q.conteudo.length, tainted: q.tainted } : { refused: true, folder: q.pasta });
      return r;
    },
  };
  const skills: BrainSkillPort | undefined = o.skills && {
    list: () => o.skills!.list(),
    get: (nome) => o.skills!.get(nome),
    run: async (q) => {
      try {
        const info = await o.skills!.run(q);
        o.audit('brain', 'skill_run', { via: 'cerebro', ok: true });
        return info;
      } catch (err) {
        o.audit('brain', 'skill_run', { via: 'cerebro', ok: false });
        throw err;
      }
    },
  };
  // Bounded, and never the arguments: they may hold anything the model typed.
  const toolLabel = (name: string) => (KNOWN_TOOLS.has(name) ? name : excerpt(name, MAX_TOOL_NAME));
  const recordRefusal = (name: string, code: string, taskCode?: string) => {
    const tool = toolLabel(name);
    // the TaskRepo code (3M-2 deferred): which daemon rule refused a task write; never task text
    o.audit('brain', 'brain_refused', { tool, code, ...(taskCode !== undefined ? { taskCode } : {}) });
    o.log('brain tool refused', { tool, code });
  };
  return async (name, args, signal) => {
    if (o.internalTurn?.() && !INTERNAL_TURN_TOOLS.has(name)) {
      // refused outside the policy: counted toward the refusal budget here
      o.policy.recordRefusal();
      recordRefusal(name, 'internal_turn');
      return {
        content: [{ type: 'text', text: `recusado: ${INTERNAL_TURN_REASON}` }],
        isError: true,
        refusal: { code: 'internal_turn', reason: INTERNAL_TURN_REASON },
      };
    }
    let blockedByPending = false;
    let result = await executeTool(name, args, {
      policy: o.policy,
      manager,
      ...(memory ? { memory } : {}),
      ...(o.tasks ? { tasks: o.tasks } : {}),
      wiki,
      ...(o.external ? { external: o.external } : {}),
      ...(o.hermes ? { hermes: o.hermes } : {}),
      ...(o.grok ? { grok: o.grok } : {}),
      ...(o.muse ? { muse: o.muse } : {}),
      ...(o.media ? { media: o.media } : {}),
      ...(vault ? { vault } : {}),
      ...(o.pc ? { pc: o.pc } : {}),
      ...(skills ? { skills } : {}),
      ...(o.git ? { git: o.git } : {}),
      ...(o.connections ? { connections: o.connections } : {}),
      ...(o.screens ? { screens: o.screens } : {}),
      ...(o.naming ? { naming: o.naming } : {}),
      ...(o.turn ? { turn: o.turn } : {}),
      ...(o.writeTainted ? { writeTainted: o.writeTainted } : {}),
      notify: (text) => {
        if (o.internalTurn?.()) throw new Error(INTERNAL_TURN_NOTIFY);
        o.broadcast({ type: 'brain_message', text, final: true });
      },
      // spec 3M §5.1: every action the level lets run without a confirmation is audited before it happens (ids and
      // codes only, never the text); a failure is logged (no text) and rethrown, so the executor asks as in "perguntar"
      onGrant: (grant, action) => {
        try {
          o.audit('brain', 'brain_autonomy_allowed', {
            tool: action.type,
            rule: grant.rule,
            level: grant.level,
            verdict: grant.verdict,
            ...('sessionId' in action ? { sessionId: action.sessionId } : {}),
            ...(action.type === 'spawn_session' ? { preset: action.preset } : {}),
            ...(action.type === 'retomar_sessao' ? { provider: action.provider } : {}),
          });
        } catch (err) {
          o.log('brain autonomy audit failed', { tool: toolLabel(name), level: grant.level });
          throw err;
        }
      },
      requestConfirmation: async (summary, action, risk, card) => {
        if (
          action.type !== 'send_to_session' &&
          action.type !== 'stop_session' &&
          action.type !== 'spawn_session' &&
          action.type !== 'retomar_sessao' &&
          action.type !== 'hermes_perguntar' &&
          action.type !== 'grok_enviar' &&
          action.type !== 'muse_perguntar' &&
          action.type !== 'rodar_skill' &&
          action.type !== 'executar_comando' &&
          action.type !== 'propor_conexao' &&
          action.type !== 'abrir_link'
        ) {
          return false;
        }
        // the brain's declared goal: untrusted text, cleaned to one short line; shown as "Segundo o Jarbas", apart from the risk
        const objetivo = action.type === 'stop_session' || action.type === 'abrir_link' || action.type === 'propor_conexao' ? undefined : cleanObjective(action.objetivo);
        try {
          return await o.requests.ask(
            {
              // the card names the protocol's action ("resume_session"); the tool is retomar_sessao
              action:
                action.type === 'retomar_sessao'
                  ? 'resume_session'
                  : action.type === 'hermes_perguntar'
                    ? 'hermes_ask'
                    : action.type === 'grok_enviar'
                    ? 'grok_send'
                    : action.type === 'muse_perguntar'
                    ? 'muse_ask'
                    : action.type === 'rodar_skill'
                      ? 'run_skill'
                      : action.type === 'executar_comando'
                      ? 'run_command'
                      : action.type === 'propor_conexao'
                      ? 'connect_mcp'
                      : action.type === 'abrir_link'
                        ? 'open_link'
                        : action.type,
              ...('sessionId' in action ? { sessionId: action.sessionId } : {}),
              summary,
              ...(risk !== undefined ? { risk } : {}),
              ...(objetivo !== undefined ? { objetivo } : {}),
              ...(card !== undefined ? card : {}),
            },
            signal,
          );
        } catch (err) {
          if (err instanceof ConfirmationPendingError) blockedByPending = true;
          else o.log('brain confirmation failed', { error: err instanceof Error ? err.message : String(err) });
          return false;
        }
      },
    });
    if (blockedByPending && result.refusal?.code === 'user_declined') {
      result = {
        content: [{ type: 'text', text: `recusado: ${PENDING_REASON}` }],
        isError: true,
        refusal: { code: 'confirmation_pending', reason: PENDING_REASON },
      };
    }
    if (result.refusal) {
      // the daemon's task and memory refusals happen outside the policy: they count toward the refusal budget too
      if (result.refusal.code === 'task_refused' || result.refusal.code === 'memory_refused') o.policy.recordRefusal();
      recordRefusal(name, result.refusal.code, result.refusal.taskCode);
    } else if (result.isError) {
      const tool = toolLabel(name);
      o.audit('brain', 'brain_tool_failed', { tool });
      o.log('brain tool failed', { tool });
    }
    if (result.linkFailure) {
      // the session exists but the daemon refused the link (3M-2 deferred): audited and counted like a task refusal
      o.policy.recordRefusal();
      o.audit('brain', 'brain_task_link_failed', {
        sessionId: result.linkFailure.sessionId,
        taskId: result.linkFailure.taskId,
        code: result.linkFailure.code,
      });
    }
    return result;
  };
}

export interface McpRouteContext {
  credential: BrainCredential;
  /** `127.0.0.1:<port>`: anything else is refused (DNS rebinding). */
  expectedHost(): string;
  callTool: BrainToolRunner;
  /**
   * The card tool of the user's MCP connections (`--permission-prompt-tool`): listed and served next to the brain tools only
   * while it is set. It is the Claude CLI that calls it, never advertised in the prompt.
   */
  approve?: (args: unknown, signal: AbortSignal) => Promise<ToolResult>;
  log: Logger;
  /** Default 10 s. */
  bodyTimeoutMs?: number;
}

function reply(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close', ...extra });
  res.end(JSON.stringify(body));
}

/**
 * `POST /mcp`: MCP Streamable HTTP in stateless JSON mode (a fresh server and transport per request, no MCP
 * session), authenticated by the brain credential before anything is read from the body. Returns false for any
 * other path.
 */
export function handleMcpRequest(req: http.IncomingMessage, res: http.ServerResponse, ctx: McpRouteContext): boolean {
  if (req.url !== MCP_PATH) return false;
  void serve(req, res, ctx).catch((err: unknown) => {
    ctx.log('mcp request failed', { error: err instanceof Error ? err.message : String(err) });
    reply(res, 500, { error: 'internal error' });
  });
  return true;
}

async function serve(req: http.IncomingMessage, res: http.ServerResponse, ctx: McpRouteContext): Promise<void> {
  const reject = (status: number, why: string, extra: Record<string, string> = {}) => {
    ctx.log('mcp request rejected', { why }); // never the token or the payload
    req.resume();
    reply(res, status, { error: why }, extra);
  };
  if (req.method !== 'POST') return reject(405, 'method not allowed', { allow: 'POST' });
  // Browsers always send Origin; Claude Code's MCP client never does.
  if (req.headers.origin !== undefined) return reject(403, 'origin header present');
  if (req.headers.host !== ctx.expectedHost()) return reject(403, 'unexpected host');
  const authorize = () => {
    const header = req.headers.authorization;
    return typeof header === 'string' && header.startsWith('Bearer ') && ctx.credential.verify(header.slice('Bearer '.length));
  };
  if (!authorize()) return reject(401, 'bad token');
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_DRAIN_BYTES) {
    reply(res, 413, { error: 'body too large' });
    req.destroy();
    return;
  }

  const body = await readBody(req, MAX_MCP_BODY, ctx.bodyTimeoutMs ?? BODY_TIMEOUT_MS);
  if (body === 'timeout') {
    ctx.log('mcp request rejected', { why: 'body read timed out' });
    reply(res, 408, { error: 'body read timed out' });
    res.once('finish', () => req.socket.destroy());
    return;
  }
  if (body === 'too_large') return reject(413, 'body too large');
  // Revoked while the body was arriving.
  if (!authorize()) return reject(401, 'bad token');
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    ctx.log('mcp request rejected', { why: 'invalid json' });
    reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  // Aborted when the client goes away: a pending confirmation is then cancelled (refused).
  const abort = new AbortController();
  const mcp = new McpServer({ name: 'jarbas', version: '1.0.0' }, { capabilities: { tools: {} } });
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      ...BRAIN_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as { type: 'object' } })),
      ...(ctx.approve ? [APPROVAL_TOOL_DEF] : []),
    ],
  }));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (ctx.approve && request.params.name === APPROVAL_TOOL_NAME) {
      const answer = await ctx.approve(request.params.arguments, abort.signal);
      return { content: answer.content };
    }
    const result = await ctx.callTool(request.params.name, request.params.arguments, abort.signal);
    // `refusal` is host-side metadata, never sent to the model.
    return { content: result.content, ...(result.isError ? { isError: true } : {}) };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    abort.abort();
    void transport.close().catch(() => {});
    void mcp.close().catch(() => {});
  });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, parsed);
}
