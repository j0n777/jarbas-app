import { randomUUID } from 'node:crypto';
import { redact } from '@jarbas/core';
import { type BrainLogger, sentenceEnd } from './claude-provider';
import { type BrainErrorReason, type BrainEvent, type BrainProvider, BrainStartError } from './provider';

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * The ONLY tools the API brain can use. In production this is the local `jarbas` MCP server, which enforces every
 * risk card and policy itself; the provider adds nothing of its own.
 */
export interface ToolBridge {
  list(): Promise<ToolSpec[]>;
  call(name: string, args: unknown, signal: AbortSignal): Promise<string>;
  /** Releases what the bridge holds (connections, child processes). Called once when the provider stops. */
  close?(): Promise<void>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface ConversationStore {
  load(id: string): Promise<ChatMessage[] | undefined>;
  /** Receives a private deep copy at a turn boundary (always well-formed: every tool call has its result). */
  save(id: string, messages: ChatMessage[]): Promise<void>;
}

export interface ApiBrainProviderOptions {
  /** `https://…` (or `http://` only for localhost / 127.0.0.1 / [::1]); `/chat/completions` is appended. */
  baseUrl: string;
  /**
   * Secret: only ever sent in the `Authorization: Bearer` header. May be empty ONLY for a local endpoint
   * (localhost / 127.0.0.1 / [::1], e.g. Ollama): then no Authorization header is sent. Any other host needs a key.
   */
  apiKey: string;
  /**
   * The origin the key was saved for (a Personalizado key is bound to it). When set and `baseUrl` is another origin the
   * provider refuses to start: the key is never sent anywhere else.
   */
  keyOrigin?: string;
  model: string;
  systemPrompt: string;
  tools: ToolBridge;
  fetch?: typeof fetch;
  log?: BrainLogger;
  /** Authorization, Content-Type, Host, Cookie and other transport headers are dropped: they can never be overridden. */
  extraHeaders?: Record<string, string>;
  /**
   * Name of a header that carries the stable conversation id (`x-opencode-session` for opencode Go): sent on every
   * request, same value for the whole conversation (and after a resume). Blocked transport headers are refused.
   */
  sessionHeader?: string;
  /** Default 24. */
  maxToolRounds?: number;
  /** Per request (connect + whole stream). Default 120 000. */
  requestTimeoutMs?: number;
  /** Per tool call. Default 330 000 (a jarbas tool may wait up to 4 min for the user's confirmation card). */
  toolTimeoutMs?: number;
  /**
   * Emits each complete sentence of the streamed text as a `streamed` text event (same contract as the Claude provider's
   * `partialMessages`). Default true: the SSE stream is always consumed incrementally.
   */
  partialMessages?: boolean;
  /** Optional; enables `start({ resumeId })`. */
  store?: ConversationStore;
}

export const API_MAX_SAY_CHARS = 100_000;
const MAX_TOOL_RESULT_CHARS = 100_000;
/** A block longer than this is no longer streamed (the whole block still arrives at its end), as in the Claude provider. */
const MAX_STREAM_BLOCK = 100_000;
const MAX_LOG_CHARS = 500;
const MAX_TOOL_NAME = 200;
const DEFAULT_MAX_TOOL_ROUNDS = 24;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_TOOL_TIMEOUT_MS = 330_000;
const CLOSE_TIMEOUT_MS = 5000;
/** Per-response caps (a hostile or broken provider must not exhaust memory). */
const MAX_SSE_LINE = 256 * 1024;
const MAX_TEXT_CHARS = 200_000;
const MAX_ARGS_CHARS = 64_000;
const MAX_TOOL_CALLS = 32;
/** The history kept in memory and persisted: oldest complete turns are dropped beyond this. */
const MAX_HISTORY_CHARS = 400_000;
const FN_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/;
const SESSION_HEADER = /^[A-Za-z0-9-]{1,64}$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Headers the caller can never set: ours always win, and none of these has a legitimate use here. */
const BLOCKED_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'content-type',
  'content-length',
  'host',
  'cookie',
  'set-cookie',
  'transfer-encoding',
  'connection',
]);

const HTTP_DETAILS: Record<number, string> = {
  401: 'chave da API recusada: confira a chave em Menu → Capacidades → Cérebro',
  403: 'chave da API recusada: confira a chave em Menu → Capacidades → Cérebro',
  402: 'sem crédito na conta do provedor',
  404: 'modelo não encontrado no provedor',
  429: 'limite de uso do provedor atingido; tente mais tarde',
};
const UNAVAILABLE = 'provedor indisponível; tente de novo em instantes';
const REJECTED = 'requisição recusada pelo provedor';
/** The request is larger than the model's context (llama.cpp: exceed_context_size_error; OpenAI: context_length_exceeded). */
const CONTEXT_FULL = 'a conversa não cabe no contexto do modelo';
const CONTEXT_FULL_BODY = /exceed_context_size|context_length_exceeded|context (size|length|window)/i;
const TOO_MANY_ROUNDS = 'o cérebro excedeu o limite de chamadas de ferramentas';
const TOO_MANY_CALLS = 'o cérebro pediu ferramentas demais de uma só vez';
const TOO_LARGE = 'a resposta do provedor passou do tamanho permitido';

class ApiFailure extends Error {
  constructor(
    readonly detail: string,
    readonly raw?: string,
  ) {
    super(detail);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function httpDetail(status: number, body = ''): string {
  const mapped = HTTP_DETAILS[status];
  if (mapped !== undefined) return mapped;
  if (status === 413 || (status === 400 && CONTEXT_FULL_BODY.test(body))) return CONTEXT_FULL;
  return status >= 500 ? UNAVAILABLE : REJECTED;
}

/** True for localhost, 127.0.0.1 and [::1]: the only endpoints that may run without a key (and over http). */
export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * The endpoint a base URL stands for (origin + path, no trailing slash). Throws a PT-BR Error for anything but
 * `https://`, or `http://` for localhost / 127.0.0.1 / [::1]; credentials in the URL are refused, and so is an `https://`
 * literal IP in a private range (see isPrivateIpLiteral).
 */
export function normalizeBaseUrl(baseUrl: string): string {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new Error('baseUrl inválida');
  }
  if (u.username !== '' || u.password !== '') throw new Error('baseUrl não pode conter credenciais');
  if (u.protocol === 'http:') {
    if (!LOCAL_HOSTS.has(u.hostname)) throw new Error('baseUrl http:// só é aceita para localhost');
  } else if (u.protocol !== 'https:') {
    throw new Error('baseUrl deve ser https://');
  } else if (isPrivateIpLiteral(u.hostname)) {
    throw new Error('baseUrl não pode apontar para um endereço de rede privado');
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
}

/** `a.b.c.d` (the WHATWG URL parser already turns 0x7f.1, 2130706433 and the like into this form) in a range that is not the public internet. */
function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** The eight 16-bit groups of an IPv6 literal (no brackets; the URL parser has already normalized it), or undefined. */
function ipv6Groups(host: string): number[] | undefined {
  if (!/^[0-9a-f:.]+$/i.test(host) || !host.includes(':')) return undefined;
  let h = host;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (tail) {
    const o = tail[1]!.split('.').map(Number);
    if (o.some((n) => n > 255)) return undefined;
    h = `${h.slice(0, -tail[1]!.length)}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return undefined;
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : Number.NaN)));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return undefined;
  const groups = [...head, ...Array<number>(halves.length === 2 ? fill : 0).fill(0), ...rest];
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : undefined;
}

/**
 * True when `hostname` (as `URL#hostname` gives it) is a literal IP in a private, loopback, link-local, CGNAT, unspecified or
 * unique-local range, IPv4-mapped IPv6 included. A NAME that resolves to such an address is NOT covered (no DNS pinning): the
 * endpoint is chosen by the user and the daemon only ever sends a model list request and chat turns to it.
 */
export function isPrivateIpLiteral(hostname: string): boolean {
  if (isPrivateIpv4(hostname)) return true;
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : undefined;
  const g = host === undefined ? undefined : ipv6Groups(host);
  if (g === undefined) return false;
  if (g.every((x) => x === 0) || (g.slice(0, 7).every((x) => x === 0) && g[7] === 1)) return true; // :: and ::1
  if ((g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80) return true; // fc00::/7, fe80::/10
  const v4 = `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  const mapped = g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0); // ::ffff:a.b.c.d and ::a.b.c.d
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
  return (mapped || nat64) && isPrivateIpv4(v4);
}

/** The origin (scheme + host + port) of a base URL, or undefined when it is not a usable one. */
export function baseUrlOrigin(baseUrl: string): string | undefined {
  try {
    return new URL(normalizeBaseUrl(baseUrl)).origin;
  } catch {
    return undefined;
  }
}

function validateOptions(o: ApiBrainProviderOptions): string {
  const fail = (m: string): never => {
    throw new BrainStartError(m, 'spawn_failed');
  };
  let endpoint = '';
  try {
    endpoint = normalizeBaseUrl(o.baseUrl);
  } catch (err) {
    fail((err as Error).message);
  }
  if (typeof o.model !== 'string' || !MODEL.test(o.model)) fail('modelo inválido');
  if (typeof o.apiKey !== 'string' || (o.apiKey.length === 0 && !isLocalBaseUrl(o.baseUrl))) fail('chave da API ausente');
  if (o.keyOrigin !== undefined && o.apiKey.length > 0 && baseUrlOrigin(o.baseUrl) !== o.keyOrigin) fail('a chave foi guardada para outro endereço: informe a chave de novo');
  if (o.sessionHeader !== undefined && (!SESSION_HEADER.test(o.sessionHeader) || BLOCKED_HEADERS.has(o.sessionHeader.toLowerCase()))) fail('cabeçalho de sessão inválido');
  if (typeof o.systemPrompt !== 'string' || o.systemPrompt.length === 0) fail('prompt do sistema inválido');
  return endpoint;
}

interface ToolCallAcc {
  id: string;
  name: string;
  args: string;
}

interface RoundResult {
  text: string;
  toolCalls: ToolCallAcc[];
  promptTokens: number | undefined;
  /** How much of `text` was already emitted as `streamed` sentences. */
  sent: number;
  /** A choice reported a `finish_reason`. */
  finished: boolean;
}

const messageSize = (m: ChatMessage): number =>
  (m.content?.length ?? 0) + (m.tool_calls?.reduce((n, c) => n + c.function.name.length + c.function.arguments.length, 0) ?? 0);

/**
 * A brain over any OpenAI-compatible Chat Completions API (streaming), confined to the tools of the injected
 * bridge. Event semantics mirror ClaudeBrainProvider: `thinking` when a turn starts, `text` (intermediate before
 * a tool round, final for the answer), `tool` per call, `usage`, then `idle`; a failed turn is a status `error`
 * with `turn_failed` and a FIXED PT-BR detail (provider bodies only reach `log`, redacted then truncated).
 * `say()` while a turn runs is queued (the Claude CLI queues stdin the same way) and processed in order.
 * After `stop()` nothing but the single `stopped` status is ever emitted.
 */
export class ApiBrainProvider implements BrainProvider {
  private readonly o: ApiBrainProviderOptions;
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly logFn: BrainLogger;
  private readonly maxRounds: number;
  private readonly timeoutMs: number;
  private readonly toolTimeoutMs: number;
  private readonly headers: Record<string, string>;
  private readonly listeners = new Set<(e: BrainEvent) => void>();
  private readonly ctrl = new AbortController();
  private state: 'new' | 'starting' | 'running' | 'stopped' = 'new';
  private sid: string | undefined;
  private history: ChatMessage[] = [];
  private toolDefs: unknown[] = [];
  /** OpenAI function name -> original bridge tool name (the only callable ones). */
  private readonly nameMap = new Map<string, string>();
  private readonly queue: string[] = [];
  private draining = false;
  private stopPromise: Promise<void> | undefined;

  constructor(opts: ApiBrainProviderOptions) {
    this.endpoint = `${validateOptions(opts)}/chat/completions`;
    this.o = opts;
    this.fetchFn = opts.fetch ?? fetch;
    this.maxRounds = opts.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
    this.timeoutMs = opts.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.toolTimeoutMs = opts.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.extraHeaders ?? {})) {
      if (typeof v === 'string' && !BLOCKED_HEADERS.has(k.trim().toLowerCase())) headers[k] = v;
    }
    this.headers = headers;
    const log = opts.log ?? (() => {});
    this.logFn = (msg, extra) => {
      try {
        log(this.clip(msg), extra === undefined ? undefined : (JSON.parse(this.scrub(JSON.stringify(extra))) as Record<string, unknown>));
      } catch {
        // a broken logger must never break the brain
      }
    };
  }

  async start(opts: { resumeId?: string }): Promise<void> {
    if (this.state !== 'new') throw new Error('o cérebro já foi iniciado');
    this.state = 'starting'; // before the first await: a concurrent start() is refused
    const stopped = (): never => {
      throw new Error('o cérebro foi parado durante a inicialização');
    };
    const isStopped = (): boolean => this.state === ('stopped' as string);
    const { resumeId } = opts;
    if (resumeId !== undefined) {
      let loaded: ChatMessage[] | undefined;
      try {
        loaded = await this.o.store?.load(resumeId);
      } catch (err) {
        this.logFn('brain(api): falha ao carregar a conversa', { error: this.clip(String(err)) });
      }
      if (isStopped()) return stopped();
      if (!Array.isArray(loaded)) {
        this.state = 'new';
        throw new BrainStartError('conversa para retomada não encontrada', 'exited_before_init');
      }
      this.history = structuredClone(loaded);
      this.trimHistory();
      this.sid = resumeId;
    } else {
      this.sid = randomUUID();
    }
    let specs: ToolSpec[];
    try {
      specs = await this.o.tools.list();
    } catch (err) {
      this.logFn('brain(api): falha ao listar as ferramentas', { error: this.clip(String(err)) });
      if (isStopped()) return stopped();
      this.state = 'new';
      throw new BrainStartError('ferramentas do cérebro indisponíveis', 'confinement', { cause: err });
    }
    if (isStopped()) return stopped();
    const used = new Set<string>();
    for (const spec of specs) {
      const fn = this.safeName(spec.name, used);
      if (fn === undefined) {
        this.logFn('brain(api): ferramenta com nome inutilizável ignorada', { name: this.clip(String(spec.name).slice(0, MAX_TOOL_NAME)) });
        continue;
      }
      used.add(fn);
      this.nameMap.set(fn, spec.name);
      this.toolDefs.push({
        type: 'function',
        function: { name: fn, description: spec.description, parameters: spec.inputSchema },
      });
    }
    this.state = 'running';
    this.emit({ type: 'status', status: 'idle' });
  }

  async say(text: string): Promise<void> {
    if (typeof text !== 'string') throw new Error('texto inválido');
    if (text.length > API_MAX_SAY_CHARS) throw new Error('texto longo demais para o cérebro');
    if (this.state !== 'running') throw new Error('o cérebro não está rodando');
    this.queue.push(text);
    if (!this.draining) void this.drain();
  }

  stop(): Promise<void> {
    this.stopPromise ??= (async () => {
      this.queue.length = 0;
      this.ctrl.abort();
      this.state = 'stopped';
      this.emit({ type: 'status', status: 'stopped' });
      await this.closeTools();
    })();
    return this.stopPromise;
  }

  /** The bridge's own cleanup: bounded, and a failure never keeps the provider from stopping. */
  private async closeTools(): Promise<void> {
    const close = this.o.tools.close;
    if (close === undefined) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([close.call(this.o.tools), new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_TIMEOUT_MS)))]);
    } catch (err) {
      this.logFn('brain(api): falha ao fechar as ferramentas', { error: this.clip(String(err)) });
    } finally {
      clearTimeout(timer);
    }
  }

  onEvent(l: (e: BrainEvent) => void): () => void {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  sessionId(): string | undefined {
    return this.sid;
  }

  private safeName(original: string, used: Set<string>): string | undefined {
    if (typeof original !== 'string') return undefined;
    let base = FN_NAME.test(original) ? original : original.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
    if (base.replace(/_/g, '').length === 0) return undefined;
    let fn = base;
    for (let i = 2; used.has(fn); i++) {
      const suffix = `_${i}`;
      base = base.slice(0, 64 - suffix.length);
      fn = `${base}${suffix}`;
    }
    return fn;
  }

  /** The key (and known secret shapes) removed from the WHOLE text. Always scrub before truncating. */
  private scrub(text: string): string {
    const key = this.o.apiKey;
    const noKey = key.length > 0 ? text.split(key).join('[REDACTED]') : text;
    return redact(noKey);
  }

  /** Scrub first, then truncate: a cut can never leave a recognizable part of the key. */
  private clip(text: string): string {
    return this.scrub(text).slice(0, MAX_LOG_CHARS);
  }

  private emit(e: BrainEvent): void {
    if (this.ctrl.signal.aborted && !(e.type === 'status' && e.status === 'stopped')) return;
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (err) {
        this.logFn('brain(api): listener de evento falhou', { error: this.clip(String(err)) });
      }
    }
  }

  /** Drops the oldest complete turns (up to the next user message: a tool round is never split) beyond the cap. */
  private trimHistory(): void {
    let total = this.history.reduce((n, m) => n + messageSize(m), 0);
    while (total > MAX_HISTORY_CHARS) {
      const next = this.history.findIndex((m, i) => i > 0 && m.role === 'user');
      if (next === -1) return;
      for (const m of this.history.splice(0, next)) total -= messageSize(m);
    }
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.queue.length > 0 && this.state === 'running') {
        const text = this.queue.shift() as string;
        await this.runTurn(text);
      }
    } finally {
      this.draining = false;
    }
  }

  private async runTurn(text: string): Promise<void> {
    const mark = this.history.length;
    this.history.push({ role: 'user', content: text });
    this.trimHistory();
    const base = this.history.length - 1; // index of this turn's user message after trimming
    this.emit({ type: 'status', status: 'thinking' });
    try {
      let lastTokens: number | undefined;
      for (let round = 0; ; round++) {
        const r = await this.request();
        if (this.ctrl.signal.aborted) return;
        if (r.promptTokens !== undefined) lastTokens = r.promptTokens;
        const calls = r.toolCalls.filter((c) => c !== undefined && c.name.length > 0);
        if (calls.length === 0) {
          if (r.text.length > 0) {
            this.history.push({ role: 'assistant', content: r.text });
            this.emit({ type: 'text', text: r.text, final: true });
          }
          if (lastTokens !== undefined) this.emit({ type: 'usage', contextTokens: lastTokens, model: this.o.model });
          break;
        }
        if (round >= this.maxRounds) throw new ApiFailure(TOO_MANY_ROUNDS);
        // Normalize the round: unique non-empty ids, arguments stored as valid JSON, duplicates never executed.
        const seen = new Set<string>();
        const plan = calls.map((c, i) => {
          let id = c.id;
          let duplicate = false;
          if (id === '') id = `call_${round}_${i}`;
          if (seen.has(id)) duplicate = true;
          if (duplicate) {
            id = `dup_${round}_${i}`;
            while (seen.has(id)) id += '_';
          }
          seen.add(id);
          let args: unknown;
          let argError: string | undefined;
          try {
            args = c.args.trim() === '' ? {} : JSON.parse(c.args);
            if (!isObj(args)) argError = 'erro: os argumentos da ferramenta devem ser um objeto JSON';
          } catch {
            argError = 'erro: os argumentos da ferramenta não são um JSON válido';
          }
          if (argError !== undefined) args = {};
          return { id, name: c.name, args, argError, duplicate };
        });
        this.history.push({
          role: 'assistant',
          content: r.text.length > 0 ? r.text : null,
          tool_calls: plan.map((p) => ({ id: p.id, type: 'function', function: { name: p.name, arguments: JSON.stringify(p.args) } })),
        });
        if (r.text.length > 0) this.emit({ type: 'text', text: r.text, final: false });
        const results: ChatMessage[] = [];
        for (const p of plan) {
          let result: string;
          if (p.duplicate) result = 'erro: chamada duplicada ignorada (id repetido)';
          else if (p.argError !== undefined) result = p.argError;
          else result = await this.runTool(p.name, p.args);
          if (this.ctrl.signal.aborted) return;
          results.push({ role: 'tool', tool_call_id: p.id, content: result });
        }
        this.history.push(...results);
        if (this.history.slice(base).reduce((n, m) => n + messageSize(m), 0) > MAX_HISTORY_CHARS * 2) throw new ApiFailure(TOO_LARGE);
      }
      await this.persist();
      if (this.ctrl.signal.aborted) return;
      this.emit({ type: 'status', status: 'idle' });
    } catch (err) {
      if (this.ctrl.signal.aborted) return;
      this.history.length = mark; // never leave an assistant tool_calls without its results
      const detail = err instanceof ApiFailure ? err.detail : UNAVAILABLE;
      if (err instanceof ApiFailure && err.raw !== undefined) this.logFn('brain(api): erro do provedor', { body: this.clip(err.raw) });
      else if (!(err instanceof ApiFailure)) this.logFn('brain(api): falha de rede', { error: this.clip(String(err)) });
      this.emit({ type: 'status', status: 'error', reason: 'turn_failed' satisfies BrainErrorReason, detail });
    }
  }

  /** Called only at turn boundaries, so the snapshot is always well-formed; the store gets a private deep copy. */
  private async persist(): Promise<void> {
    const store = this.o.store;
    if (!store || this.sid === undefined) return;
    try {
      this.trimHistory();
      await store.save(this.sid, structuredClone(this.history));
    } catch (err) {
      this.logFn('brain(api): falha ao gravar a conversa', { error: this.clip(String(err)) });
    }
  }

  /** `name` is the OpenAI function name; only names mapped from the bridge list are ever executed. */
  private async runTool(name: string, args: unknown): Promise<string> {
    const original = this.nameMap.get(name);
    if (original === undefined) {
      this.logFn('brain(api): ferramenta fora da lista recusada', { name: this.clip(name.slice(0, MAX_TOOL_NAME)) });
      return 'erro: ferramenta desconhecida; use apenas as ferramentas disponíveis';
    }
    this.emit({ type: 'tool', name: original.slice(0, MAX_TOOL_NAME) });
    const tc = new AbortController();
    const onStop = () => tc.abort();
    this.ctrl.signal.addEventListener('abort', onStop, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      tc.abort();
    }, this.toolTimeoutMs);
    try {
      const aborted = new Promise<never>((_, reject) => {
        tc.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      const out = await Promise.race([this.o.tools.call(original, args, tc.signal), aborted]);
      return String(out).slice(0, MAX_TOOL_RESULT_CHARS);
    } catch (err) {
      if (this.ctrl.signal.aborted) return '';
      if (timedOut) return 'erro: a ferramenta excedeu o tempo limite';
      this.logFn('brain(api): ferramenta falhou', { name: this.clip(original.slice(0, MAX_TOOL_NAME)), error: this.clip(String(err)) });
      return 'erro: a ferramenta falhou';
    } finally {
      clearTimeout(timer);
      this.ctrl.signal.removeEventListener('abort', onStop);
    }
  }

  /** One streamed Chat Completions call. */
  private async request(): Promise<RoundResult> {
    const rc = new AbortController(); // aborts the request when a cap is exceeded
    const signal = AbortSignal.any([this.ctrl.signal, rc.signal, AbortSignal.timeout(this.timeoutMs)]);
    const body: Record<string, unknown> = {
      model: this.o.model,
      messages: [{ role: 'system', content: this.o.systemPrompt }, ...this.history],
      stream: true,
      stream_options: { include_usage: true },
    };
    if (this.toolDefs.length > 0) body.tools = this.toolDefs;
    try {
      const res = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: {
          ...this.headers,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(this.o.apiKey.length > 0 ? { Authorization: `Bearer ${this.o.apiKey}` } : {}),
          ...(this.o.sessionHeader !== undefined && this.sid !== undefined ? { [this.o.sessionHeader]: this.sid } : {}),
        },
        body: JSON.stringify(body),
        signal,
        redirect: 'error',
      });
      if (!res.ok) {
        let raw = '';
        try {
          raw = (await res.text()).slice(0, 100_000);
        } catch {
          // body unreadable: the status alone decides
        }
        throw new ApiFailure(httpDetail(res.status, raw), `HTTP ${res.status}: ${raw}`);
      }
      if (!res.body) throw new ApiFailure(UNAVAILABLE, 'resposta sem corpo');
      return await this.readStream(res.body, rc);
    } finally {
      rc.abort(); // also cancels the body if a cap or an error ended the read early
    }
  }

  private async readStream(stream: ReadableStream<Uint8Array>, rc: AbortController): Promise<RoundResult> {
    const out: RoundResult = { text: '', toolCalls: [], promptTokens: undefined, sent: 0, finished: false };
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let done = false;
    const onLine = (line: string) => {
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (data === '') return;
      if (data === '[DONE]') {
        done = true;
        return;
      }
      let chunk: unknown;
      try {
        chunk = JSON.parse(data);
      } catch {
        return;
      }
      this.applyChunk(chunk, out);
    };
    try {
      while (!done) {
        const { value, done: eof } = await reader.read();
        if (eof) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf('\n');
        while (nl !== -1 && !done) {
          onLine(buf.slice(0, nl).replace(/\r$/, ''));
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
        }
        if (buf.length > MAX_SSE_LINE) throw new ApiFailure(TOO_LARGE);
      }
      buf += decoder.decode();
      if (!done && buf.length > 0) onLine(buf.replace(/\r$/, ''));
    } finally {
      rc.abort();
      reader.cancel().catch(() => {});
    }
    // a stream that just stops (no [DONE], no finish_reason) was cut off: never a successful turn
    if (!done && !out.finished) throw new ApiFailure(UNAVAILABLE, 'stream encerrado sem [DONE] nem finish_reason');
    return out;
  }

  /**
   * Accumulates the model's text and emits one `streamed` event per complete sentence. Text that opens with `<` (the
   * silence token, markup) is held back until the whole block arrives, and a block past MAX_STREAM_BLOCK stops streaming.
   */
  private streamText(out: RoundResult, delta: string): void {
    if (out.text.length + delta.length > MAX_TEXT_CHARS) throw new ApiFailure(TOO_LARGE);
    const tooLong = out.text.length + delta.length > MAX_STREAM_BLOCK;
    out.text += delta;
    if (this.o.partialMessages === false || tooLong || this.ctrl.signal.aborted) return;
    if (out.text.trimStart().startsWith('<')) return;
    for (let end = sentenceEnd(out.text, out.sent); end !== -1; end = sentenceEnd(out.text, out.sent)) {
      const text = out.text.slice(out.sent, end);
      out.sent = end;
      this.emit({ type: 'text', text, final: false, streamed: true });
    }
  }

  private applyChunk(chunk: unknown, out: RoundResult): void {
    if (!isObj(chunk)) return;
    if (chunk.error !== undefined && chunk.error !== null && chunk.error !== false) {
      // string or object, any shape: the turn failed (raw text only reaches the log)
      throw new ApiFailure(UNAVAILABLE, typeof chunk.error === 'string' ? chunk.error : JSON.stringify(chunk.error));
    }
    if (isObj(chunk.usage) && typeof chunk.usage.prompt_tokens === 'number' && Number.isFinite(chunk.usage.prompt_tokens)) {
      out.promptTokens = Math.max(0, Math.round(chunk.usage.prompt_tokens));
    }
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    if (isObj(choice) && typeof choice.finish_reason === 'string') out.finished = true;
    if (!isObj(choice) || !isObj(choice.delta)) return;
    const delta = choice.delta;
    if (typeof delta.content === 'string') this.streamText(out, delta.content);
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!isObj(tc)) continue;
        const idx = typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0 ? tc.index : out.toolCalls.length;
        if (idx >= MAX_TOOL_CALLS) throw new ApiFailure(TOO_MANY_CALLS);
        const acc = (out.toolCalls[idx] ??= { id: '', name: '', args: '' });
        if (typeof tc.id === 'string' && tc.id.length <= 200) acc.id = tc.id;
        if (isObj(tc.function)) {
          const frag = tc.function.name;
          if (typeof frag === 'string' && frag !== '') {
            // OpenAI streams the name whole once; some providers repeat it on every chunk
            if (acc.name === '') acc.name = frag;
            else if (frag !== acc.name) acc.name += frag;
            if (acc.name.length > 256) throw new ApiFailure(TOO_LARGE);
          }
          if (typeof tc.function.arguments === 'string') {
            if (acc.args.length + tc.function.arguments.length > MAX_ARGS_CHARS) throw new ApiFailure(TOO_LARGE);
            acc.args += tc.function.arguments;
          }
        }
      }
      for (let i = 0; i < out.toolCalls.length; i++) out.toolCalls[i] ??= { id: '', name: '', args: '' };
    }
  }
}
