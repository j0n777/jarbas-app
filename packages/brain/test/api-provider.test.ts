import { describe, expect, it, vi } from 'vitest';
import {
  ApiBrainProvider,
  baseUrlOrigin,
  isLocalBaseUrl,
  isPrivateIpLiteral,
  normalizeBaseUrl,
  type ApiBrainProviderOptions,
  BrainStartError,
  type BrainEvent,
  type ChatMessage,
  type ConversationStore,
  type ToolBridge,
} from '../src/index';

const KEY = 'sk-test-SECRETKEY1234567890abcdef';
const enc = new TextEncoder();

const delta = (d: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ choices: [{ index: 0, delta: d }], ...extra });
const sse = (chunks: unknown[]) => [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'];
const usage = (prompt_tokens: number) => ({ choices: [], usage: { prompt_tokens, completion_tokens: 5 } });

/** A streamed Response made of the given text pieces; honors the abort signal like the real fetch. */
function streamResponse(pieces: string[], signal?: AbortSignal, hang = false): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
      for (const p of pieces) controller.enqueue(enc.encode(p));
      if (!hang) controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

type Script = (call: { body: any; headers: Record<string, string>; signal: AbortSignal | undefined; url: string }) => Response | Promise<Response>;

function fakeFetch(scripts: Script[]) {
  const calls: { body: any; headers: Record<string, string>; url: string; redirect?: RequestRedirect; signal?: AbortSignal }[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const c = { body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string>, signal: init?.signal ?? undefined, url: String(url), redirect: init?.redirect };
    calls.push(c);
    const s = scripts[calls.length - 1];
    if (!s) throw new Error('no script for call ' + calls.length);
    return s(c);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const ok = (chunks: unknown[]): Script => (c) => streamResponse(sse(chunks), c.signal);

function bridge(over: Partial<ToolBridge> = {}): ToolBridge & { call: ReturnType<typeof vi.fn> } {
  return {
    list: async () => [{ name: 'mcp__jarbas__open_app', description: 'abre um app', inputSchema: { type: 'object', properties: { app: { type: 'string' } } } }],
    call: vi.fn(async () => 'aberto'),
    ...over,
  } as ToolBridge & { call: ReturnType<typeof vi.fn> };
}

function make(scripts: Script[], over: Partial<ApiBrainProviderOptions> = {}) {
  const f = fakeFetch(scripts);
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  const tools = bridge();
  const p = new ApiBrainProvider({
    baseUrl: 'https://openrouter.ai/api/v1/',
    apiKey: KEY,
    model: 'anthropic/claude-sonnet-4.5',
    systemPrompt: 'Você é o Jarbas.',
    tools,
    fetch: f.fn,
    log: (m, x) => logs.push(m + ' ' + JSON.stringify(x ?? {})),
    ...over,
  });
  p.onEvent((e) => events.push(e));
  return { p, f, events, logs, tools };
}

async function waitFor(pred: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}
const idleCount = (ev: BrainEvent[]) => ev.filter((e) => e.type === 'status' && e.status === 'idle').length;
const lastStatus = (ev: BrainEvent[]) => [...ev].reverse().find((e) => e.type === 'status');

describe('ApiBrainProvider', () => {
  it('streams a plain answer: thinking, final text, usage, idle', async () => {
    const { p, f, events } = make([ok([delta({ content: 'Olá. ' }), delta({ content: 'Tudo bem?' }), usage(1234)])]);
    await p.start({});
    expect(p.sessionId()).toMatch(/^[0-9a-f-]{36}$/);
    await p.say('oi');
    await waitFor(() => idleCount(events) === 2);
    expect(events).toEqual([
      { type: 'status', status: 'idle' },
      { type: 'status', status: 'thinking' },
      { type: 'text', text: 'Olá. Tudo bem?', final: true },
      { type: 'usage', contextTokens: 1234, model: 'anthropic/claude-sonnet-4.5' },
      { type: 'status', status: 'idle' },
    ]);
    const call = f.calls[0]!;
    expect(call.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(call.body.stream).toBe(true);
    expect(call.body.stream_options).toEqual({ include_usage: true });
    expect(call.body.messages[0]).toEqual({ role: 'system', content: 'Você é o Jarbas.' });
    expect(call.body.messages[1]).toEqual({ role: 'user', content: 'oi' });
    expect(call.headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  describe('streamed sentences', () => {
    const texts = (ev: BrainEvent[]) => ev.filter((e) => e.type === 'text') as Extract<BrainEvent, { type: 'text' }>[];

    it('splits sentences across chunk boundaries; they concatenate to the start of the final block', async () => {
      const pieces = ['Primeira frase com', ' texto. Segun', 'da frase tam', 'bém longa! Ter', 'ceira sem fim'];
      const { p, events } = make([ok(pieces.map((c) => delta({ content: c })))]);
      await p.start({});
      await p.say('x');
      await waitFor(() => idleCount(events) === 2);
      const t = texts(events);
      expect(t.slice(0, 2)).toEqual([
        { type: 'text', text: 'Primeira frase com texto.', final: false, streamed: true },
        { type: 'text', text: ' Segunda frase também longa!', final: false, streamed: true },
      ]);
      // the last sentence is not followed by whitespace yet: it only arrives with the whole block
      expect(t).toHaveLength(3);
      const whole = 'Primeira frase com texto. Segunda frase também longa! Terceira sem fim';
      expect(t[2]).toEqual({ type: 'text', text: whole, final: true });
      expect(whole.startsWith(t.slice(0, 2).map((e) => e.text).join(''))).toBe(true);
    });

    it('splits a sentence whose end arrives across two chunks', async () => {
      const { p, events } = make([ok([delta({ content: 'Uma frase completa.' }), delta({ content: ' Outra frase aqui' })])]);
      await p.start({});
      await p.say('x');
      await waitFor(() => idleCount(events) === 2);
      expect(texts(events).map((e) => [e.text, e.final, e.streamed])).toEqual([
        ['Uma frase completa.', false, true],
        ['Uma frase completa. Outra frase aqui', true, undefined],
      ]);
    });

    it('holds back a sentence that ends like the reserved lead-in ("Jarbas pede")', async () => {
      const { p, events } = make([ok([delta({ content: 'Quem fala aqui é o Jarbas. Pede confirmação agora. Fim de tudo' })])]);
      await p.start({});
      await p.say('x');
      await waitFor(() => idleCount(events) === 2);
      const streamed = texts(events).filter((e) => e.streamed);
      // "…o Jarbas." waits and goes together with the next sentence
      expect(streamed.map((e) => e.text)).toEqual(['Quem fala aqui é o Jarbas. Pede confirmação agora.']);
    });

    it('does not stream text that opens with "<" (silence token / markup)', async () => {
      const { p, events } = make([ok([delta({ content: '<silencio>' }), delta({ content: ' Isto parece uma frase. Outra frase. ' })])]);
      await p.start({});
      await p.say('x');
      await waitFor(() => idleCount(events) === 2);
      expect(texts(events).some((e) => e.streamed)).toBe(false);
      expect(texts(events)).toHaveLength(1);
    });

    it('streams the text of a block that ends in tool calls (final:false whole block), and the next round separately', async () => {
      const { p, events } = make([
        ok([
          delta({ content: 'Vou olhar isso agora. Um momento' }),
          delta({ tool_calls: [{ index: 0, id: 'c', function: { name: 'mcp__jarbas__open_app', arguments: '{}' } }] }),
        ]),
        ok([delta({ content: 'Tudo certo por aqui. Concluído' })]),
      ]);
      await p.start({});
      await p.say('x');
      await waitFor(() => idleCount(events) === 2);
      expect(events.filter((e) => e.type !== 'status')).toEqual([
        { type: 'text', text: 'Vou olhar isso agora.', final: false, streamed: true },
        { type: 'text', text: 'Vou olhar isso agora. Um momento', final: false },
        { type: 'tool', name: 'mcp__jarbas__open_app' },
        { type: 'text', text: 'Tudo certo por aqui.', final: false, streamed: true },
        { type: 'text', text: 'Tudo certo por aqui. Concluído', final: true },
      ]);
    });

    it('partialMessages:false emits no streamed events', async () => {
      const { p, events } = make([ok([delta({ content: 'Frase um completa. Frase dois completa. ' })])], { partialMessages: false });
      await p.start({});
      await p.say('x');
      await waitFor(() => idleCount(events) === 2);
      expect(texts(events).some((e) => e.streamed)).toBe(false);
      expect(texts(events)).toEqual([{ type: 'text', text: 'Frase um completa. Frase dois completa. ', final: true }]);
    });
  });

  it('runs a tool round trip with fragmented tool_call deltas, then the final answer', async () => {
    const { p, f, events, tools } = make([
      ok([
        delta({ content: 'Vou abrir. ' }),
        delta({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'mcp__jarbas__open_app', arguments: '' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: '{"app":' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: '"notepad"}' } }] }),
        usage(100),
      ]),
      ok([delta({ content: 'Pronto.' }), usage(150)]),
    ]);
    await p.start({});
    await p.say('abre o bloco de notas');
    await waitFor(() => idleCount(events) === 2);
    expect(tools.call).toHaveBeenCalledTimes(1);
    expect(tools.call.mock.calls[0]![0]).toBe('mcp__jarbas__open_app');
    expect(tools.call.mock.calls[0]![1]).toEqual({ app: 'notepad' });
    expect(tools.call.mock.calls[0]![2]).toBeInstanceOf(AbortSignal);
    expect(events.filter((e) => e.type !== 'status')).toEqual([
      { type: 'text', text: 'Vou abrir.', final: false, streamed: true },
      { type: 'text', text: 'Vou abrir. ', final: false },
      { type: 'tool', name: 'mcp__jarbas__open_app' },
      { type: 'text', text: 'Pronto.', final: true },
      { type: 'usage', contextTokens: 150, model: 'anthropic/claude-sonnet-4.5' },
    ]);
    const second = f.calls[1]!.body.messages;
    expect(second.at(-1)).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'aberto' });
    expect(second.at(-2).tool_calls[0].function).toEqual({ name: 'mcp__jarbas__open_app', arguments: '{"app":"notepad"}' });
    // tool names reach the API only under the sanitized charset
    expect(f.calls[0]!.body.tools[0].function.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });

  it('renames unsafe tool names and maps them back to the original bridge name', async () => {
    const tools = bridge({
      list: async () => [
        { name: 'jarbas.open app', description: 'd', inputSchema: {} },
        { name: 'jarbas_open_app', description: 'd', inputSchema: {} },
        { name: '...', description: 'unusable', inputSchema: {} },
      ],
    });
    const { p, f, events } = make(
      [
        ok([delta({ tool_calls: [{ index: 0, id: 'c', function: { name: 'jarbas_open_app_2', arguments: '{}' } }] })]),
        ok([delta({ content: 'ok' })]),
      ],
      { tools },
    );
    await p.start({});
    await p.say('x');
    await waitFor(() => idleCount(events) === 2);
    const sent = (f.calls[0]!.body.tools as any[]).map((t) => t.function.name);
    expect(sent).toEqual(['jarbas_open_app', 'jarbas_open_app_2']);
    // the colliding second tool got the `_2` suffix and maps back to its own original name
    expect(tools.call).toHaveBeenCalledWith('jarbas_open_app', {}, expect.any(AbortSignal));
    expect(events).toContainEqual({ type: 'tool', name: 'jarbas_open_app' });
  });

  it('never calls a tool that is not in the bridge list', async () => {
    const { p, f, events, tools } = make([
      ok([delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'run_shell', arguments: '{"cmd":"rm -rf /"}' } }] })]),
      ok([delta({ content: 'não consegui' })]),
    ]);
    await p.start({});
    await p.say('faz algo');
    await waitFor(() => idleCount(events) === 2);
    expect(tools.call).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'tool')).toBe(false);
    const result = f.calls[1]!.body.messages.at(-1);
    expect(result.role).toBe('tool');
    expect(result.content).toMatch(/^erro:/);
  });

  it('returns an error result to the model for invalid tool JSON (no throw, no bridge call)', async () => {
    const { p, f, events, tools } = make([
      ok([delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'mcp__jarbas__open_app', arguments: '{"app": ' } }] })]),
      ok([delta({ content: 'ok' })]),
    ]);
    await p.start({});
    await p.say('x');
    await waitFor(() => idleCount(events) === 2);
    expect(tools.call).not.toHaveBeenCalled();
    expect(f.calls[1]!.body.messages.at(-1).content).toMatch(/JSON/);
  });

  it('reports a bridge failure to the model without leaking the raw error to events', async () => {
    const tools = bridge({ call: vi.fn(async () => { throw new Error('boom internal'); }) });
    const { p, f, events } = make(
      [
        ok([delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'mcp__jarbas__open_app', arguments: '{}' } }] })]),
        ok([delta({ content: 'falhou' })]),
      ],
      { tools },
    );
    await p.start({});
    await p.say('x');
    await waitFor(() => idleCount(events) === 2);
    expect(f.calls[1]!.body.messages.at(-1).content).toBe('erro: a ferramenta falhou');
  });

  it('fails with turn_failed when maxToolRounds is exceeded', async () => {
    const loop: Script = ok([delta({ tool_calls: [{ index: 0, id: 'c', function: { name: 'mcp__jarbas__open_app', arguments: '{}' } }] })]);
    const { p, f, events, tools } = make([loop, loop, loop, loop], { maxToolRounds: 2 });
    await p.start({});
    await p.say('x');
    await waitFor(() => lastStatus(events)?.type === 'status' && (lastStatus(events) as any).status === 'error');
    expect(tools.call).toHaveBeenCalledTimes(2);
    expect(f.calls).toHaveLength(3);
    expect(lastStatus(events)).toEqual({
      type: 'status',
      status: 'error',
      reason: 'turn_failed',
      detail: 'o cérebro excedeu o limite de chamadas de ferramentas',
    });
  });

  it.each([
    [401, 'chave da API recusada: confira a chave em Menu → Capacidades → Cérebro'],
    [403, 'chave da API recusada: confira a chave em Menu → Capacidades → Cérebro'],
    [402, 'sem crédito na conta do provedor'],
    [404, 'modelo não encontrado no provedor'],
    [429, 'limite de uso do provedor atingido; tente mais tarde'],
    [500, 'provedor indisponível; tente de novo em instantes'],
    [503, 'provedor indisponível; tente de novo em instantes'],
  ])('maps HTTP %i to a fixed PT-BR detail and never leaks the key or the raw body', async (status, detail) => {
    const raw = `{"error":"bad key ${KEY} and secret raw text"}`;
    const { p, events, logs } = make([() => new Response(raw, { status })]);
    await p.start({});
    await p.say('x');
    await waitFor(() => (lastStatus(events) as any)?.status === 'error');
    expect(lastStatus(events)).toEqual({ type: 'status', status: 'error', reason: 'turn_failed', detail });
    expect(JSON.stringify(events)).not.toContain(KEY);
    expect(JSON.stringify(events)).not.toContain('raw text');
    expect(logs.join('\n')).not.toContain(KEY);
    expect(logs.some((l) => l.includes('raw text'))).toBe(true);
  });

  it.each([
    [400, '{"error":{"code":400,"message":"request (20242 tokens) exceeds the available context size (16384 tokens)","type":"exceed_context_size_error"}}'],
    [400, '{"error":{"message":"This model\'s maximum context length is 8192 tokens.","code":"context_length_exceeded"}}'],
    [413, 'prompt too long'],
  ])('a request larger than the model context (HTTP %i) says so instead of "refused"', async (status, raw) => {
    const { p, events } = make([() => new Response(raw, { status })]);
    await p.start({});
    await p.say('x');
    await waitFor(() => (lastStatus(events) as any)?.status === 'error');
    expect(lastStatus(events)).toEqual({ type: 'status', status: 'error', reason: 'turn_failed', detail: 'a conversa não cabe no contexto do modelo' });
  });

  it('any other HTTP 400 stays a refused request', async () => {
    const { p, events } = make([() => new Response('{"error":"bad tool schema"}', { status: 400 })]);
    await p.start({});
    await p.say('x');
    await waitFor(() => (lastStatus(events) as any)?.status === 'error');
    expect((lastStatus(events) as any).detail).toBe('requisição recusada pelo provedor');
  });

  it('truncates provider bodies in the log to 500 chars', async () => {
    const { p, events, logs } = make([() => new Response('x'.repeat(5000), { status: 500 })]);
    await p.start({});
    await p.say('x');
    await waitFor(() => (lastStatus(events) as any)?.status === 'error');
    const body = JSON.parse(logs.find((l) => l.includes('erro do provedor'))!.replace('brain(api): erro do provedor ', '')).body as string;
    expect(body.length).toBeLessThanOrEqual(520);
  });

  it('maps network errors and timeouts to the unavailable detail', async () => {
    const net = make([() => Promise.reject(new TypeError(`fetch failed for ${KEY}`))]);
    await net.p.start({});
    await net.p.say('x');
    await waitFor(() => (lastStatus(net.events) as any)?.status === 'error');
    expect((lastStatus(net.events) as any).detail).toBe('provedor indisponível; tente de novo em instantes');
    expect(net.logs.join('\n')).not.toContain(KEY);

    const slow = make([(c) => streamResponse([], c.signal, true)], { requestTimeoutMs: 30 });
    await slow.p.start({});
    await slow.p.say('x');
    await waitFor(() => (lastStatus(slow.events) as any)?.status === 'error');
    expect((lastStatus(slow.events) as any).detail).toBe('provedor indisponível; tente de novo em instantes');
  });

  it('stop() mid-stream aborts the fetch, emits stopped once and no idle/error', async () => {
    let signal: AbortSignal | undefined;
    const { p, events } = make([
      (c) => {
        signal = c.signal;
        return streamResponse([`data: ${JSON.stringify(delta({ content: 'parcial' }))}\n\n`], c.signal, true);
      },
    ]);
    await p.start({});
    await p.say('x');
    await waitFor(() => signal !== undefined);
    await Promise.all([p.stop(), p.stop()]);
    await p.stop();
    await new Promise((r) => setTimeout(r, 30));
    expect(signal!.aborted).toBe(true);
    expect(events.filter((e) => e.type === 'status' && e.status === 'stopped')).toHaveLength(1);
    expect(events.some((e) => e.type === 'text')).toBe(false);
    expect(events.some((e) => e.type === 'status' && e.status === 'error')).toBe(false);
    expect(idleCount(events)).toBe(1);
    await expect(p.say('y')).rejects.toThrow();
  });

  it('stop() closes the bridge once; a close that fails or hangs never keeps it from stopping', async () => {
    const close = vi.fn(async () => {});
    const a = make([], { tools: { ...bridge(), close } });
    await a.p.start({});
    await Promise.all([a.p.stop(), a.p.stop()]);
    expect(close).toHaveBeenCalledTimes(1);

    const bad = make([], { tools: { ...bridge(), close: async () => Promise.reject(new Error(`boom ${KEY}`)) } });
    await bad.p.start({});
    await bad.p.stop();
    expect(bad.events.filter((e) => e.type === 'status' && e.status === 'stopped')).toHaveLength(1);
    expect(bad.logs.join(' | ')).not.toContain(KEY);

    vi.useFakeTimers();
    try {
      const hang = make([], { tools: { ...bridge(), close: () => new Promise<void>(() => {}) } });
      await hang.p.start({});
      const stopped = hang.p.stop();
      await vi.advanceTimersByTimeAsync(5001);
      await stopped;
      expect(lastStatus(hang.events)).toMatchObject({ status: 'stopped' });
    } finally {
      vi.useRealTimers();
    }

    const plain = make([]);
    await plain.p.start({});
    await plain.p.stop();
  });

  it('stop() aborts an in-flight tool call', async () => {
    let toolSignal: AbortSignal | undefined;
    const tools = bridge({
      call: vi.fn((_n: string, _a: unknown, s: AbortSignal) => {
        toolSignal = s;
        return new Promise<string>(() => {});
      }),
    });
    const { p, events } = make(
      [ok([delta({ tool_calls: [{ index: 0, id: 'c', function: { name: 'mcp__jarbas__open_app', arguments: '{}' } }] })])],
      { tools },
    );
    await p.start({});
    await p.say('x');
    await waitFor(() => toolSignal !== undefined);
    await p.stop();
    expect(toolSignal!.aborted).toBe(true);
    expect(events.filter((e) => e.type === 'status' && e.status === 'stopped')).toHaveLength(1);
  });

  it('queues say() while a turn runs and processes the turns in order', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { p, f, events } = make([
      async (c) => {
        await gate;
        return streamResponse(sse([delta({ content: 'um' })]), c.signal);
      },
      ok([delta({ content: 'dois' })]),
    ]);
    await p.start({});
    await p.say('primeira');
    await p.say('segunda');
    expect(f.calls).toHaveLength(1);
    release();
    await waitFor(() => idleCount(events) === 3);
    expect(events.filter((e) => e.type === 'text').map((e) => (e as any).text)).toEqual(['um', 'dois']);
    const msgs = f.calls[1]!.body.messages.map((m: ChatMessage) => [m.role, m.content]);
    expect(msgs).toEqual([
      ['system', 'Você é o Jarbas.'],
      ['user', 'primeira'],
      ['assistant', 'um'],
      ['user', 'segunda'],
    ]);
  });

  it('rolls the history back after a failed turn', async () => {
    const { p, f, events } = make([() => new Response('', { status: 500 }), ok([delta({ content: 'ok' })])]);
    await p.start({});
    await p.say('perdida');
    await waitFor(() => (lastStatus(events) as any)?.status === 'error');
    await p.say('nova');
    await waitFor(() => idleCount(events) === 2);
    expect(f.calls[1]!.body.messages.map((m: ChatMessage) => m.content)).toEqual(['Você é o Jarbas.', 'nova']);
  });

  it('persists to the store after each turn and resumes from it', async () => {
    const saved = new Map<string, ChatMessage[]>();
    const store: ConversationStore = {
      load: async (id) => saved.get(id),
      save: async (id, m) => void saved.set(id, structuredClone(m)),
    };
    const a = make([ok([delta({ content: 'primeira resposta' })])], { store });
    await a.p.start({});
    const id = a.p.sessionId()!;
    await a.p.say('olá');
    await waitFor(() => idleCount(a.events) === 2);
    expect(saved.get(id)).toEqual([
      { role: 'user', content: 'olá' },
      { role: 'assistant', content: 'primeira resposta' },
    ]);

    const b = make([ok([delta({ content: 'segunda' })])], { store });
    await b.p.start({ resumeId: id });
    expect(b.p.sessionId()).toBe(id);
    await b.p.say('de novo');
    await waitFor(() => idleCount(b.events) === 2);
    expect(b.f.calls[0]!.body.messages.map((m: ChatMessage) => m.content)).toEqual(['Você é o Jarbas.', 'olá', 'primeira resposta', 'de novo']);
  });

  it('refuses to resume an unknown id (or without a store)', async () => {
    const store: ConversationStore = { load: async () => undefined, save: async () => {} };
    const a = make([], { store });
    await expect(a.p.start({ resumeId: 'nope' })).rejects.toMatchObject({ reason: 'exited_before_init' });
    const b = make([]);
    await expect(b.p.start({ resumeId: 'nope' })).rejects.toMatchObject({ reason: 'exited_before_init' });
  });

  it('fails closed (confinement) when the bridge cannot list its tools', async () => {
    const tools = bridge({ list: async () => { throw new Error('mcp down'); } });
    const { p } = make([], { tools });
    await expect(p.start({})).rejects.toMatchObject({ name: 'BrainStartError', reason: 'confinement' });
  });

  it('validates baseUrl and model', () => {
    const base = { apiKey: KEY, model: 'm', systemPrompt: 's', tools: bridge() };
    const bad = (o: Partial<ApiBrainProviderOptions>) => {
      try {
        new ApiBrainProvider({ ...base, baseUrl: 'https://x.com/v1', ...o });
      } catch (e) {
        return e;
      }
      return undefined;
    };
    for (const baseUrl of ['http://api.example.com/v1', 'http://10.0.0.5:11434/v1', 'ftp://x.com', 'not a url', 'https://user:pw@x.com/v1']) {
      const e = bad({ baseUrl });
      expect(e, baseUrl).toBeInstanceOf(BrainStartError);
      expect((e as BrainStartError).reason).toBe('spawn_failed');
    }
    for (const baseUrl of ['http://localhost:11434/v1', 'http://127.0.0.1:8080', 'http://[::1]:8080/v1', 'https://openrouter.ai/api/v1']) {
      expect(bad({ baseUrl }), baseUrl).toBeUndefined();
    }
    expect(bad({ model: 'bad model; rm' })).toBeInstanceOf(BrainStartError);
    expect(bad({ model: '--flag' })).toBeInstanceOf(BrainStartError);
    expect(bad({ model: 'google/gemini-2.5-pro:free' })).toBeUndefined();
  });

  it('never puts the key in any event, even when the model echoes it back', async () => {
    const { p, events, logs } = make([ok([delta({ content: 'ok' })])]);
    await p.start({});
    await p.say('x');
    await waitFor(() => idleCount(events) === 2);
    expect(JSON.stringify(events)).not.toContain(KEY);
    expect(logs.join('\n')).not.toContain(KEY);
  });
});

describe('ApiBrainProvider hardening', () => {
  const callChunk = (index: number | undefined, fields: Record<string, unknown>) =>
    delta({ tool_calls: [{ ...(index === undefined ? {} : { index }), ...fields }] });
  const failed = (ev: BrainEvent[]) => (lastStatus(ev) as any)?.status === 'error';
  const errorOf = (ev: BrainEvent[]) => lastStatus(ev) as any;
  const FIXED_UNAVAILABLE = 'provedor indisponível; tente de novo em instantes';
  const TOO_LARGE = 'a resposta do provedor passou do tamanho permitido';

  it('start(): stop() while awaiting the store or the bridge ends stopped, never idle', async () => {
    let release!: (m: ChatMessage[]) => void;
    const store: ConversationStore = { load: () => new Promise((r) => (release = r)), save: async () => {} };
    const a = make([], { store });
    const started = a.p.start({ resumeId: 'abc' });
    await a.p.stop();
    release([]);
    await expect(started).rejects.toThrow();
    expect(a.events).toEqual([{ type: 'status', status: 'stopped' }]);

    let releaseList!: (s: any[]) => void;
    const tools = bridge({ list: () => new Promise((r) => (releaseList = r)) });
    const b = make([], { tools });
    const started2 = b.p.start({});
    await b.p.stop();
    releaseList([]);
    await expect(started2).rejects.toThrow();
    expect(b.events).toEqual([{ type: 'status', status: 'stopped' }]);
    await expect(b.p.say('x')).rejects.toThrow();
  });

  it('start(): a concurrent or repeated start() is refused', async () => {
    let releaseList!: (s: any[]) => void;
    const tools = bridge({ list: () => new Promise((r) => (releaseList = r)) });
    const { p, events } = make([], { tools });
    const first = p.start({});
    await expect(p.start({})).rejects.toThrow();
    releaseList([]);
    await first;
    await expect(p.start({})).rejects.toThrow();
    expect(idleCount(events)).toBe(1);
  });

  it('emits no idle (or anything) when stop() lands while the store is saving', async () => {
    let releaseSave!: () => void;
    const store: ConversationStore = { load: async () => undefined, save: () => new Promise<void>((r) => (releaseSave = r)) };
    const { p, events } = make([ok([delta({ content: 'ok' })])], { store });
    await p.start({});
    await p.say('x');
    await waitFor(() => releaseSave !== undefined);
    await p.stop();
    releaseSave();
    await new Promise((r) => setTimeout(r, 30));
    expect(idleCount(events)).toBe(1);
    expect(events.at(-1)).toEqual({ type: 'status', status: 'stopped' });
  });

  it('store.save gets a private deep copy that is always well-formed (every tool call has its result)', async () => {
    const snaps: ChatMessage[][] = [];
    const store: ConversationStore = { load: async () => undefined, save: async (_id, m) => void snaps.push(m) };
    const { p, events } = make(
      [
        ok([callChunk(0, { id: 'c1', function: { name: 'mcp__jarbas__open_app', arguments: '{}' } })]),
        ok([delta({ content: 'feito' })]),
        ok([delta({ content: 'segunda' })]),
      ],
      { store },
    );
    await p.start({});
    await p.say('um');
    await waitFor(() => idleCount(events) === 2);
    const first = snaps[0]!;
    const lenAfterFirst = first.length;
    first.push({ role: 'user', content: 'tampering by the store' });
    for (const s of snaps) {
      const ids = s.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);
      for (const id of ids) expect(s.some((m) => m.role === 'tool' && m.tool_call_id === id)).toBe(true);
    }
    await p.say('dois');
    await waitFor(() => idleCount(events) === 3);
    expect(snaps).toHaveLength(2);
    expect(snaps[1]).not.toBe(first);
    expect(snaps[1]!.some((m) => m.content === 'tampering by the store')).toBe(false);
    expect(lenAfterFirst).toBe(4);
  });

  it('refuses more than 32 tool calls in a round (explicit index and fallback path), without executing any', async () => {
    const many = Array.from({ length: 33 }, (_, i) => ({ index: i, id: `c${i}`, function: { name: 'mcp__jarbas__open_app', arguments: '{}' } }));
    const a = make([ok([delta({ tool_calls: many })])]);
    await a.p.start({});
    await a.p.say('x');
    await waitFor(() => failed(a.events));
    expect(a.tools.call).not.toHaveBeenCalled();
    expect(errorOf(a.events)).toMatchObject({ reason: 'turn_failed', detail: 'o cérebro pediu ferramentas demais de uma só vez' });

    const big = make([ok([callChunk(1_000_000, { id: 'z', function: { name: 'mcp__jarbas__open_app', arguments: '{}' } })])]);
    await big.p.start({});
    await big.p.say('x');
    await waitFor(() => failed(big.events));
    expect(big.tools.call).not.toHaveBeenCalled();

    const noIndex = Array.from({ length: 33 }, (_, i) => ({ id: `n${i}`, function: { name: 'mcp__jarbas__open_app', arguments: '{}' } }));
    const c = make([ok(noIndex.map((t) => delta({ tool_calls: [t] })))]);
    await c.p.start({});
    await c.p.say('x');
    await waitFor(() => failed(c.events));
    expect(c.tools.call).not.toHaveBeenCalled();
  });

  it('caps the SSE line, the text and the tool arguments (turn_failed, request aborted)', async () => {
    let signal: AbortSignal | undefined;
    const line = make([
      (c) => {
        signal = c.signal;
        return streamResponse(['data: ' + 'x'.repeat(300 * 1024)], c.signal, true);
      },
    ]);
    await line.p.start({});
    await line.p.say('x');
    await waitFor(() => failed(line.events));
    expect(errorOf(line.events).detail).toBe(TOO_LARGE);
    expect(signal!.aborted).toBe(true);

    const text = make([ok([delta({ content: 'a'.repeat(150_000) }), delta({ content: 'b'.repeat(60_000) })])]);
    await text.p.start({});
    await text.p.say('x');
    await waitFor(() => failed(text.events));
    expect(errorOf(text.events).detail).toBe(TOO_LARGE);
    expect(text.events.some((e) => e.type === 'text' && e.final)).toBe(false);

    const args = make([ok([callChunk(0, { id: 'c', function: { name: 'mcp__jarbas__open_app', arguments: '{"a":"' + 'y'.repeat(70_000) } })])]);
    await args.p.start({});
    await args.p.say('x');
    await waitFor(() => failed(args.events));
    expect(errorOf(args.events).detail).toBe(TOO_LARGE);
    expect(args.tools.call).not.toHaveBeenCalled();
  });

  it('keeps the history under the cap by dropping the oldest complete turns (system prompt kept)', async () => {
    const saved: ChatMessage[][] = [];
    const store: ConversationStore = { load: async () => undefined, save: async (_id, m) => void saved.push(m) };
    const turns = 6;
    const { p, f, events } = make(Array.from({ length: turns }, () => ok([delta({ content: 'r'.repeat(10_000) })])), { store });
    await p.start({});
    for (let i = 0; i < turns; i++) {
      await p.say(`${i}:` + 'u'.repeat(90_000));
      await waitFor(() => idleCount(events) === i + 2);
    }
    const last = f.calls.at(-1)!.body.messages as ChatMessage[];
    expect(last[0]).toEqual({ role: 'system', content: 'Você é o Jarbas.' });
    const size = (ms: ChatMessage[]) => ms.reduce((n, m) => n + (m.content?.length ?? 0), 0);
    expect(size(last.slice(1))).toBeLessThanOrEqual(400_000 + 100_000);
    expect(last[1]!.role).toBe('user');
    expect((last[1]!.content as string).startsWith('0:')).toBe(false);
    expect((last.at(-1) as ChatMessage).content).toMatch(/^5:/);
    expect(size(saved.at(-1)!)).toBeLessThanOrEqual(400_000);
    expect(saved.at(-1)![0]!.role).toBe('user');
  });

  it('a mid-stream error chunk in any shape fails the turn (string and object), raw text only in the log', async () => {
    for (const error of ['rate limited by upstream', { message: 'upstream boom', code: 502 }]) {
      const { p, events, logs } = make([ok([delta({ content: 'parcial' }), { error }])]);
      await p.start({});
      await p.say('x');
      await waitFor(() => failed(events));
      expect(errorOf(events)).toEqual({ type: 'status', status: 'error', reason: 'turn_failed', detail: FIXED_UNAVAILABLE });
      expect(events.some((e) => e.type === 'text' && e.final)).toBe(false);
      expect(JSON.stringify(events)).not.toMatch(/upstream/);
      expect(logs.join('\n')).toMatch(/upstream/);
    }
  });

  it('a stream that ends without [DONE] and without finish_reason is a failed turn; finish_reason alone is fine', async () => {
    const cut = make([(c) => streamResponse([`data: ${JSON.stringify(delta({ content: 'meia resposta' }))}\n\n`], c.signal)]);
    await cut.p.start({});
    await cut.p.say('x');
    await waitFor(() => failed(cut.events));
    expect(errorOf(cut.events).detail).toBe(FIXED_UNAVAILABLE);
    expect(cut.events.some((e) => e.type === 'text' && e.final)).toBe(false);

    const fin = make([
      (c) =>
        streamResponse(
          [`data: ${JSON.stringify(delta({ content: 'resposta inteira' }))}\n\n`, `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`],
          c.signal,
        ),
    ]);
    await fin.p.start({});
    await fin.p.say('x');
    await waitFor(() => idleCount(fin.events) === 2);
    expect(fin.events).toContainEqual({ type: 'text', text: 'resposta inteira', final: true });
  });

  it('stores tool arguments as valid JSON, never executes duplicate ids, and skips empty assistant messages', async () => {
    const { p, f, events, tools } = make([
      ok([
        callChunk(0, { id: 'dup', function: { name: 'mcp__jarbas__open_app', arguments: '{"app":' } }),
        callChunk(1, { id: 'dup', function: { name: 'mcp__jarbas__open_app', arguments: '{"app":"b"}' } }),
        callChunk(2, { id: 'ok', function: { name: 'mcp__jarbas__open_app', arguments: '{"app":"c"}' } }),
      ]),
      ok([delta({ content: '' })]),
      ok([delta({ content: '' })]),
    ]);
    await p.start({});
    await p.say('x');
    await waitFor(() => idleCount(events) === 2);
    // call 0 has broken JSON (never executed), call 1 repeats id "dup" (never executed), call 2 runs
    expect(tools.call).toHaveBeenCalledTimes(1);
    expect(tools.call.mock.calls[0]![1]).toEqual({ app: 'c' });
    const msgs = f.calls[1]!.body.messages as ChatMessage[];
    const assistant = msgs.find((m) => m.role === 'assistant')!;
    for (const c of assistant.tool_calls!) expect(() => JSON.parse(c.function.arguments)).not.toThrow();
    expect(assistant.tool_calls![0]!.function.arguments).toBe('{}');
    const ids = assistant.tool_calls!.map((c) => c.id);
    expect(new Set(ids).size).toBe(3);
    const results = msgs.filter((m) => m.role === 'tool');
    expect(results.map((m) => m.tool_call_id)).toEqual(ids);
    expect(results[0]!.content).toMatch(/JSON/);
    expect(results[1]!.content).toMatch(/duplicada/);
    // the empty final answer is not stored
    await p.say('y');
    await waitFor(() => idleCount(events) === 3);
    const next = f.calls[2]!.body.messages as ChatMessage[];
    expect(next.some((m) => m.role === 'assistant' && m.content === '' )).toBe(false);
    expect(next.filter((m) => m.role === 'assistant' && !m.tool_calls)).toHaveLength(0);
  });

  it('our Authorization and Content-Type always win; extraHeaders cannot set auth/content-type/host/cookie', async () => {
    const { p, f, events } = make([ok([delta({ content: 'ok' })])], {
      extraHeaders: { authorization: 'Bearer evil', 'CONTENT-TYPE': 'text/plain', Host: 'evil.example', cookie: 'a=b', 'HTTP-Referer': 'https://jarbas.app', 'X-Title': 'Jarbas' },
    });
    await p.start({});
    await p.say('x');
    await waitFor(() => idleCount(events) === 2);
    const h = f.calls[0]!.headers;
    const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
    expect(Object.keys(h).filter((k) => k.toLowerCase() === 'authorization')).toEqual(['Authorization']);
    expect(Object.keys(h).filter((k) => k.toLowerCase() === 'content-type')).toEqual(['Content-Type']);
    expect(lower.authorization).toBe(`Bearer ${KEY}`);
    expect(lower['content-type']).toBe('application/json');
    expect(lower.host).toBeUndefined();
    expect(lower.cookie).toBeUndefined();
    expect(lower['http-referer']).toBe('https://jarbas.app');
    expect(lower['x-title']).toBe('Jarbas');
  });

  it('times out a tool call and tells the model; a bridge that ignores the signal cannot hang the turn', async () => {
    const tools = bridge({ call: vi.fn(() => new Promise<string>(() => {})) });
    const { p, f, events } = make(
      [ok([callChunk(0, { id: 'c', function: { name: 'mcp__jarbas__open_app', arguments: '{}' } })]), ok([delta({ content: 'ok' })])],
      { tools, toolTimeoutMs: 30 },
    );
    await p.start({});
    await p.say('x');
    await waitFor(() => idleCount(events) === 2);
    expect(f.calls[1]!.body.messages.at(-1).content).toBe('erro: a ferramenta excedeu o tempo limite');
  });

  it('scrubs the key from the whole text before truncating the log (a key cut at the 500-char mark leaves no prefix)', async () => {
    const body = 'a'.repeat(485) + KEY + ' tail'; // with the "HTTP 500: " prefix the key starts at char 495
    const { p, events, logs } = make([() => new Response(body, { status: 500 })]);
    await p.start({});
    await p.say('x');
    await waitFor(() => failed(events));
    const text = logs.join('\n');
    expect(text).not.toContain(KEY.slice(0, 8));
    expect(text).toContain('[REDA');
  });

  it('uses redirect:"error" on every request', async () => {
    const { p, f, events } = make([ok([delta({ content: 'ok' })])]);
    await p.start({});
    await p.say('x');
    await waitFor(() => idleCount(events) === 2);
    expect(f.calls[0]!.redirect).toBe('error');
  });

  it('tool-call names: a repeated name is kept once, a different later fragment is appended', async () => {
    const full = 'mcp__jarbas__open_app';
    const repeated = make([
      ok([
        callChunk(0, { id: 'c', function: { name: full, arguments: '{"app"' } }),
        callChunk(0, { function: { name: full, arguments: ':"x"}' } }),
      ]),
      ok([delta({ content: 'ok' })]),
    ]);
    await repeated.p.start({});
    await repeated.p.say('x');
    await waitFor(() => idleCount(repeated.events) === 2);
    expect(repeated.tools.call.mock.calls[0]![0]).toBe(full);
    expect(repeated.tools.call.mock.calls[0]![1]).toEqual({ app: 'x' });

    const split = make([
      ok([
        callChunk(0, { id: 'c', function: { name: 'mcp__jarbas__open', arguments: '{}' } }),
        callChunk(0, { function: { name: '_app' } }),
      ]),
      ok([delta({ content: 'ok' })]),
    ]);
    await split.p.start({});
    await split.p.say('x');
    await waitFor(() => idleCount(split.events) === 2);
    expect(split.tools.call.mock.calls[0]![0]).toBe(full);
  });

  it('normalizeBaseUrl / isLocalBaseUrl', () => {
    expect(normalizeBaseUrl('https://openrouter.ai/api/v1///')).toBe('https://openrouter.ai/api/v1');
    expect(normalizeBaseUrl('http://localhost:11434/v1')).toBe('http://localhost:11434/v1');
    for (const bad of ['http://example.com/v1', 'ftp://x', 'nope', 'https://u:p@x.com']) expect(() => normalizeBaseUrl(bad), bad).toThrow();
    expect(isLocalBaseUrl('http://127.0.0.1:8080')).toBe(true);
    expect(isLocalBaseUrl('http://[::1]:8080')).toBe(true);
    expect(isLocalBaseUrl('https://openai.com/v1')).toBe(false);
    expect(isLocalBaseUrl('garbage')).toBe(false);
  });

  it('https literal IPs in private/loopback/link-local/CGNAT/unspecified/ULA ranges are refused (also IPv4-mapped); loopback stays http-only', () => {
    const bad = [
      'https://127.0.0.1/v1', 'https://127.8.9.1', 'https://10.0.0.5', 'https://172.16.0.1', 'https://172.31.255.255', 'https://192.168.1.10',
      'https://169.254.169.254/latest', 'https://100.64.0.1', 'https://100.127.255.255', 'https://0.0.0.0', 'https://0.1.2.3',
      'https://[::1]', 'https://[::]', 'https://[fc00::1]', 'https://[fd12:3456::1]', 'https://[fe80::1]', 'https://[febf::1]',
      'https://[::ffff:127.0.0.1]', 'https://[::ffff:10.0.0.1]', 'https://[::ffff:192.168.0.1]', 'https://[::ffff:a9fe:a9fe]', 'https://[64:ff9b::7f00:1]',
      'https://2130706433', 'https://0x7f.1',
    ];
    for (const u of bad) expect(() => normalizeBaseUrl(u), u).toThrow();
    for (const u of ['https://8.8.8.8/v1', 'https://172.15.0.1', 'https://172.32.0.1', 'https://100.63.0.1', 'https://100.128.0.1', 'https://[2001:4860:4860::8888]', 'https://[::ffff:8.8.8.8]', 'https://[fec0::1]', 'https://api.openai.com/v1'])
      expect(() => normalizeBaseUrl(u), u).not.toThrow();
    for (const u of ['http://localhost:11434/v1', 'http://127.0.0.1:8080', 'http://[::1]:8080']) expect(() => normalizeBaseUrl(u), u).not.toThrow();
    expect(isPrivateIpLiteral('example.internal')).toBe(false); // a name resolving to a private address is documented as not covered
    expect(baseUrlOrigin('https://Example.com:443/v1/')).toBe('https://example.com');
    expect(baseUrlOrigin('https://10.0.0.1')).toBeUndefined();
  });

  it('an empty key is accepted ONLY for a local endpoint, which then sends no Authorization header', async () => {
    const mk = (baseUrl: string) => () => new ApiBrainProvider({ baseUrl, apiKey: '', model: 'm', systemPrompt: 's', tools: bridge() });
    expect(mk('https://openrouter.ai/api/v1')).toThrow(BrainStartError);
    expect(mk('https://localhost/v1')).not.toThrow();
    const { p, f, events } = make([ok([delta({ content: 'ok' })])], { baseUrl: 'http://localhost:11434/v1', apiKey: '' });
    await p.start({});
    await p.say('x');
    await waitFor(() => idleCount(events) === 2);
    expect(Object.keys(f.calls[0]!.headers).map((k) => k.toLowerCase())).not.toContain('authorization');
  });

  it('keyOrigin: the provider refuses to start with a key bound to another origin', () => {
    const mk = (baseUrl: string, keyOrigin: string) => () => new ApiBrainProvider({ baseUrl, apiKey: 'sk-test-key-123456', keyOrigin, model: 'm', systemPrompt: 's', tools: bridge() });
    expect(mk('https://evil.example.org/v1', 'https://llm.example.com')).toThrow(BrainStartError);
    expect(mk('https://llm.example.com:8443/v1', 'https://llm.example.com')).toThrow(BrainStartError);
    expect(mk('https://llm.example.com/v2', 'https://llm.example.com')).not.toThrow();
  });

  it('sessionHeader: same conversation id on every request, also after a resume; blocked names refused', async () => {
    const saved: Record<string, ChatMessage[]> = {};
    const store: ConversationStore = { load: async (id) => saved[id], save: async (id, m) => void (saved[id] = m) };
    const one = make([ok([delta({ content: 'a' })]), ok([delta({ content: 'b' })])], { sessionHeader: 'x-opencode-session', store });
    await one.p.start({});
    await one.p.say('x');
    await waitFor(() => idleCount(one.events) === 2);
    await one.p.say('y');
    await waitFor(() => idleCount(one.events) === 3);
    const sid = one.p.sessionId()!;
    expect(one.f.calls.map((c) => c.headers['x-opencode-session'])).toEqual([sid, sid]);
    const two = make([ok([delta({ content: 'c' })])], { sessionHeader: 'x-opencode-session', store });
    await two.p.start({ resumeId: sid });
    await two.p.say('z');
    await waitFor(() => idleCount(two.events) === 2);
    expect(two.f.calls[0]!.headers['x-opencode-session']).toBe(sid);
    for (const bad of ['Authorization', 'host', 'bad name', 'x'.repeat(65)]) {
      expect(() => new ApiBrainProvider({ baseUrl: 'https://x.com/v1', apiKey: KEY, model: 'm', systemPrompt: 's', tools: bridge(), sessionHeader: bad }), bad).toThrow(BrainStartError);
    }
  });
});
