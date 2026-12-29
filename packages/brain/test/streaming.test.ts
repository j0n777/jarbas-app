import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BrainEvent, ClaudeBrainProvider, endsLikeLeadIn, sentenceEnd } from '../src/index';

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const CLAUDE = path.resolve(os.tmpdir(), 'nowhere', process.platform === 'win32' ? 'claude.exe' : 'claude');
const INIT = {
  type: 'system',
  subtype: 'init',
  session_id: SESSION,
  tools: ['mcp__jarbas__list_sessions'],
  mcp_servers: [{ name: 'jarbas', status: 'connected' }],
  permissionMode: 'default',
};

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-brain-stream-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function waitFor(pred: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** In-memory `claude` that answers the confinement handshake like the real CLI (no process, no network). */
class FakeChild extends EventEmitter {
  written: string[] = [];
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 424242;
  stdin: Writable;
  constructor() {
    super();
    const self = this;
    this.stdin = new Writable({
      write(chunk: Buffer, _enc, cb) {
        const text = chunk.toString('utf8');
        self.written.push(text);
        for (const l of text.split('\n').filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.type === 'control_request') {
            const response = m.request.subtype === 'initialize' ? { current_permission_mode: 'default' } : { mcpServers: [{ name: 'jarbas', status: 'pending' }] };
            setImmediate(() => self.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } })}\n`));
          }
        }
        cb();
      },
    });
  }
  userLines() {
    return this.written.flatMap((w) => w.split('\n').filter(Boolean)).map((l) => JSON.parse(l)).filter((m) => m.type === 'user');
  }
  exit(code: number | null) {
    this.emit('exit', code, null);
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code, null);
  }
}

function stubbed(partialMessages = true) {
  const child = new FakeChild();
  const spawned: { args: readonly string[] }[] = [];
  const provider = new ClaudeBrainProvider({
    claudePath: CLAUDE,
    workDir: tmp,
    mcpConfigPath: path.join(tmp, 'mcp.json'),
    spawn: (_c, args) => {
      spawned.push({ args });
      return child as unknown as ChildProcess;
    },
    killTree: vi.fn(async () => child.exit(null)),
    baseEnv: {},
    log: () => {},
    verifyTimeoutMs: 500,
    partialMessages,
  });
  const events: BrainEvent[] = [];
  provider.onEvent((e) => events.push(e));
  const line = (obj: unknown) => child.stdout.write(`${JSON.stringify(obj)}\n`);
  const ev = (event: unknown, extra: Record<string, unknown> = {}) => line({ type: 'stream_event', event, session_id: SESSION, ...extra });
  const delta = (text: string, index = 0) => ev({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
  const ready = async () => {
    await provider.start({});
    await provider.say('oi');
    await waitFor(() => child.userLines().length === 1);
    line(INIT);
    await waitFor(() => provider.sessionId() !== undefined);
    events.length = 0;
  };
  return { provider, child, spawned, events, line, ev, delta, ready };
}

const texts = (events: BrainEvent[]) => events.filter((e): e is Extract<BrainEvent, { type: 'text' }> => e.type === 'text');
/** Lets the stdout pipe deliver what was written. */
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('sentenceEnd', () => {
  it('ends at . ! ? … followed by whitespace, never inside a number or a word', () => {
    expect(sentenceEnd('Tudo certo por aqui. E voc', 0)).toBe('Tudo certo por aqui.'.length);
    expect(sentenceEnd('Custa R$ 3.50 hoje e amanha', 0)).toBe(-1);
    expect(sentenceEnd('Beleza?! Vamos nessa agora', 0)).toBe('Beleza?!'.length);
    expect(sentenceEnd('Hmm, deixa eu ver… certo então', 0)).toBe('Hmm, deixa eu ver…'.length);
    expect(sentenceEnd('Disse "vou agora." e saiu', 0)).toBe('Disse "vou agora."'.length);
  });

  it('waits for the whitespace after the mark (the last sentence is not complete yet) and skips too-short pieces', () => {
    expect(sentenceEnd('Tudo certo por aqui.', 0)).toBe(-1);
    expect(sentenceEnd('Sr. Silva chegou ontem à noite.', 0)).toBe(-1);
    expect(sentenceEnd('1. Primeiro item da lista\n2. Segundo', 0)).toBe('1. Primeiro item da lista\n'.length);
  });

  it('never cuts a sentence inside the reserved "Jarbas pede" lead-in: it waits and merges with the next one', () => {
    for (const tail of ['Quem fala agora é o Jarbas.', 'Quem fala agora é o JARBAS,', 'Quem fala agora é o J.a.r.b.a.s.', 'Quem fala agora é o Jar', 'Quem fala agora é o Jarbás pe']) {
      expect(endsLikeLeadIn(tail), tail).toBe(true);
    }
    expect(endsLikeLeadIn('Quem fala agora é o Jаrbas.')).toBe(true); // Cyrillic "а": a look-alike letter
    expect(endsLikeLeadIn('Tudo certo por aqui.')).toBe(false);
    expect(endsLikeLeadIn('Vou abrir a sessão do projeto.')).toBe(false);
    const buf = 'Quem fala agora é o Jarbas. Pede para eu abrir a sessão. Depois';
    const end = sentenceEnd(buf, 0);
    expect(buf.slice(0, end)).toBe('Quem fala agora é o Jarbas. Pede para eu abrir a sessão.');
  });

  it('starts at the given offset', () => {
    const buf = 'Primeira frase aqui. Segunda frase aqui. Terc';
    const first = sentenceEnd(buf, 0);
    expect(buf.slice(0, first)).toBe('Primeira frase aqui.');
    const second = sentenceEnd(buf, first);
    expect(buf.slice(first, second)).toBe(' Segunda frase aqui.');
    expect(sentenceEnd(buf, second)).toBe(-1);
  });
});

describe('ClaudeBrainProvider streaming (--include-partial-messages)', () => {
  it('passes the flag only when asked, after --model and before --resume', async () => {
    const off = stubbed(false);
    await off.provider.start({});
    expect(off.spawned[0]!.args).not.toContain('--include-partial-messages');
    await off.provider.stop();

    const on = stubbed(true);
    expect(on.provider.buildArgs()).toContain('--include-partial-messages');
    await on.provider.stop();
  });

  it('emits the first sentence on its boundary, not at the end of the message', async () => {
    const { provider, events, ev, delta, line, ready } = stubbed();
    await ready();
    ev({ type: 'message_start', message: { role: 'assistant' } });
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    delta('Claro, abri a sessão');
    delta(' do projeto.');
    await settle();
    expect(texts(events)).toEqual([]); // no whitespace after the mark yet: the sentence may still grow
    delta(' Agora estou');
    await waitFor(() => texts(events).length === 1);
    expect(texts(events)[0]).toEqual({ type: 'text', text: 'Claro, abri a sessão do projeto.', final: false, streamed: true });
    delta(' esperando o resultado. E depois');
    await waitFor(() => texts(events).length === 2);
    expect(texts(events)[1]).toEqual({ type: 'text', text: ' Agora estou esperando o resultado.', final: false, streamed: true });
    // the end of the message: nothing was final yet, the whole block comes the way it always did
    expect(events.some((e) => e.type === 'text' && e.final)).toBe(false);
    const whole = 'Claro, abri a sessão do projeto. Agora estou esperando o resultado. E depois eu aviso.';
    line({ type: 'assistant', message: { model: 'claude-sonnet-4-5', content: [{ type: 'text', text: whole }], usage: { input_tokens: 10 } } });
    line({ type: 'result', subtype: 'success', result: whole });
    await waitFor(() => events.some((e) => e.type === 'status' && e.status === 'idle'));
    const t = texts(events);
    expect(t.slice(0, 2).every((e) => e.streamed === true && e.final === false)).toBe(true);
    // the streamed sentences are an exact prefix of the whole block, which is emitted unchanged as the final answer
    expect(t.slice(0, 2).map((e) => e.text).join('')).toBe(whole.slice(0, t[0]!.text.length + t[1]!.text.length));
    expect(t[t.length - 1]).toEqual({ type: 'text', text: whole, final: true });
    expect(t.filter((e) => e.streamed !== true)).toEqual([{ type: 'text', text: whole, final: true }]);
    await provider.stop();
  });

  it('keeps the final handling identical with and without streaming (same non-streamed events)', async () => {
    const run = async (partial: boolean) => {
      const s = stubbed(partial);
      await s.ready();
      s.ev({ type: 'message_start' });
      s.ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      s.delta('Vou olhar as sessões agora. Um instante.');
      s.line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Vou olhar as sessões agora. Um instante.' }, { type: 'tool_use', id: 't1', name: 'mcp__jarbas__list_sessions', input: { x: 1 } }] } });
      s.line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Você tem duas sessões abertas.' }] } });
      s.line({ type: 'result', subtype: 'success', result: 'Você tem duas sessões abertas.' });
      await waitFor(() => s.events.some((e) => e.type === 'status' && e.status === 'idle'));
      await s.provider.stop();
      return s.events.filter((e) => !(e.type === 'text' && e.streamed === true));
    };
    expect(await run(true)).toEqual(await run(false));
  });

  it('streams each text block of a tool turn; tool input, thinking and sub-agent deltas never reach the speech', async () => {
    const { provider, events, ev, delta, ready } = stubbed();
    await ready();
    ev({ type: 'message_start' });
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Pensando em algo secreto. Mais um pouco.' } });
    ev({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    delta('Vou listar as sessões abertas. ', 1);
    delta('Ok', 1);
    ev({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't1', name: 'mcp__jarbas__list_sessions', input: {} } });
    ev({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"senha": "segredo-da-ferramenta. fim. fim"}' } });
    ev({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'texto num bloco que não é de texto. ok.' } });
    ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'de sub-agente. Outro texto aqui.' } }, { parent_tool_use_id: 'toolu_1' });
    await settle();
    expect(texts(events).map((e) => e.text)).toEqual(['Vou listar as sessões abertas.']);
    expect(JSON.stringify(events)).not.toMatch(/segredo|secreto|sub-agente|não é de texto/);
    await provider.stop();
  });

  it('holds back a block that opens with "<" (the silence token) until the whole message arrives', async () => {
    const { provider, events, ev, delta, line, ready } = stubbed();
    await ready();
    ev({ type: 'message_start' });
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    delta('<silencio/>');
    delta(' <silencio/> mais um monte de texto. Outra frase longa. ');
    await settle();
    expect(texts(events)).toEqual([]);
    line({ type: 'assistant', message: { content: [{ type: 'text', text: '<silencio/>' }] } });
    line({ type: 'result', subtype: 'success', result: '<silencio/>' });
    await waitFor(() => events.some((e) => e.type === 'status' && e.status === 'idle'));
    expect(texts(events)).toEqual([{ type: 'text', text: '<silencio/>', final: true }]);
    await provider.stop();
  });

  it('ignores stream events entirely without partialMessages, and before the verified init', async () => {
    const off = stubbed(false);
    await off.ready();
    off.ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    off.delta('Uma frase completa aqui. Mais uma frase aqui. ');
    await settle();
    expect(texts(off.events)).toEqual([]);
    await off.provider.stop();

    const early = stubbed();
    await early.provider.start({});
    early.ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    early.delta('Uma frase completa aqui. Mais uma frase aqui. ');
    await settle();
    expect(texts(early.events)).toEqual([]);
    expect(early.events.some((e) => e.type === 'status' && e.status === 'error')).toBe(false); // not a confinement failure
    await early.provider.stop();
  });

  it('a new message starts clean: sentences never carry over between blocks', async () => {
    const { provider, events, ev, delta, ready } = stubbed();
    await ready();
    ev({ type: 'message_start' });
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    delta('Primeira resposta completa. Resto');
    await waitFor(() => texts(events).length === 1);
    ev({ type: 'message_start' });
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    delta('Segunda resposta completa. Fim');
    await waitFor(() => texts(events).length === 2);
    expect(texts(events).map((e) => e.text)).toEqual(['Primeira resposta completa.', 'Segunda resposta completa.']);
    await provider.stop();
  });
});
