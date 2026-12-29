import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createMuseBridge, MUSE_REASON, MUSE_REPLY_MAX, MUSE_TEXT_MAX, type MuseBridgeOptions, MuseError } from '../src/muse-bridge';

// Everything here runs a FAKE muse-assistant (fixtures/fake-muse-mcp.mjs under this very Node); the real tool is never touched.
const FAKE = fileURLToPath(new URL('./fixtures/fake-muse-mcp.mjs', import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-muse-test-'));
afterAll(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 }));

interface Entry {
  start?: boolean;
  argv?: string[];
  env?: string[];
  pid?: number;
  call?: string;
  arguments?: Record<string, unknown>;
}

let seq = 0;
function setup(variant = 'prompt', over: Partial<MuseBridgeOptions> = {}) {
  const log = path.join(work, `calls-${++seq}.jsonl`);
  const args = [FAKE, `--fake-log=${log}`, `--variant=${variant}`];
  const bridge = createMuseBridge({ enabled: () => true, binary: { file: process.execPath, args }, ...over });
  const entries = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Entry) : []);
  const chats = () => entries().filter((e) => e.call === 'muse_chat').map((e) => e.arguments);
  return { bridge, log, args, entries, chats };
}
const fail = async (p: Promise<unknown>): Promise<MuseError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof MuseError) return e;
    throw e;
  }
  throw new Error('expected a MuseError');
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('ask', () => {
  it('sends the prompt as JSON, keeping line breaks, and reads the reply', async () => {
    const { bridge, chats } = setup();
    await expect(bridge.ask('  olá\r\nmundo "%PATH%" & calc  ')).resolves.toEqual({ reply: 'echo: olá\nmundo "%PATH%" & calc' });
    expect(chats()).toEqual([{ prompt: 'olá\nmundo "%PATH%" & calc' }]);
  });

  it('maps a `message` + `session` schema', async () => {
    const { bridge, chats } = setup('message');
    await expect(bridge.ask('oi', { thread: 'abc-1' })).resolves.toEqual({ reply: 'echo: oi', thread: 'abc-1' });
    expect(chats()).toEqual([{ message: 'oi', session: 'abc-1' }]);
  });

  it('uses the single required string property', async () => {
    const { bridge, chats } = setup('required');
    await bridge.ask('oi', { thread: 'abc' });
    expect(chats()).toEqual([{ input: 'oi', sessionId: 'abc' }]);
  });

  it('passes newThread only when the schema has it', async () => {
    const yes = setup('prompt');
    await yes.bridge.ask('oi', { newThread: true });
    expect(yes.chats()).toEqual([{ prompt: 'oi', newThread: true }]);
    const no = setup('message');
    expect((await fail(no.bridge.ask('oi', { newThread: true }))).code).toBe('bad_tool_shape');
    expect(no.chats()).toEqual([]);
  });

  it('returns the thread the tool reports', async () => {
    await expect(setup('thread').bridge.ask('oi')).resolves.toEqual({ reply: 'ok', thread: 'th-99' });
  });

  it.each(['unusable', 'extra', 'no-tool'])('refuses a tool shape it cannot fill (%s) without sending', async (variant) => {
    const { bridge, chats } = setup(variant);
    const e = await fail(bridge.ask('oi'));
    expect(e.code).toBe('bad_tool_shape');
    expect(e.message).toBe('o muse-assistant instalado tem um formato que esta ponte não reconhece');
    expect(chats()).toEqual([]);
  });

  it.each([
    ['error', 'failed'],
    ['error-logged-out', 'not_logged_in'],
    ['rpc-error', 'failed'],
    ['empty', 'empty_reply'],
    ['crash', 'run_failed'],
  ])('%s → %s, with no prompt or tool output in the error', async (variant, code) => {
    const { bridge } = setup(variant);
    const e = await fail(bridge.ask('PROMPT-SECRET-91c'));
    expect(e.code).toBe(code);
    // the fixed reason, plus at most the exit code
    expect(e.message.replace(/ \(código de saída \d+\)$/, '')).toBe(MUSE_REASON[e.code]);
    expect(`${e.message} ${e.stack} ${JSON.stringify(e)}`).not.toMatch(/SECRET/);
  });

  it('sanitises the reply and joins only the text parts', async () => {
    await expect(setup('dirty').bridge.ask('oi')).resolves.toEqual({ reply: 'red one\ntwo' });
  });

  it('cuts an oversize reply', async () => {
    const { reply } = await setup('big').bridge.ask('oi');
    expect(reply).toBe(`${'x'.repeat(MUSE_REPLY_MAX)}\n[resposta cortada]`);
  });

  it('validates the text and the thread before spawning', async () => {
    const { bridge, entries } = setup();
    for (const [text, opts] of [
      [' \u200b ', {}],
      ['x'.repeat(MUSE_TEXT_MAX + 1), {}],
      ['oi', { thread: '-rf' }],
      ['oi', { thread: 'a b' }],
      ['oi', { thread: 'a', newThread: true }],
    ] as const) {
      expect((await fail(bridge.ask(text, opts))).code).toBe('invalid_input');
    }
    expect(entries()).toEqual([]);
  });

  it('times out and kills the child, then accepts another ask', async () => {
    const { bridge, entries } = setup('hang');
    expect((await fail(bridge.ask('oi', { timeoutMs: 3000 }))).code).toBe('timeout');
    const pid = entries().find((e) => e.start)!.pid!;
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
    expect((await fail(bridge.ask('oi', { timeoutMs: 500 }))).code).toBe('timeout');
  });

  it('runs one ask at a time and cancels on abort, killing the child', async () => {
    const { bridge, entries, chats } = setup('hang');
    const ac = new AbortController();
    const first = fail(bridge.ask('oi', { signal: ac.signal }));
    expect((await fail(bridge.ask('de novo'))).code).toBe('busy');
    await vi.waitFor(() => expect(chats()).toHaveLength(1), { timeout: 10_000 });
    ac.abort();
    expect((await first).code).toBe('cancelled');
    const pid = entries().find((e) => e.start)!.pid!;
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  });

  it('does not spawn for an already aborted signal', async () => {
    const { bridge, entries } = setup();
    const ac = new AbortController();
    ac.abort();
    expect((await fail(bridge.ask('oi', { signal: ac.signal }))).code).toBe('cancelled');
    expect(entries()).toEqual([]);
  });
});

describe('isolation', () => {
  it('passes only the fixed arguments and a minimal environment', async () => {
    const env = { ...process.env, ANTHROPIC_API_KEY: 'a', OPENROUTER_API_KEY: 'b', GITHUB_TOKEN: 'c', MUSE_ASSISTANT_HOME: work };
    const { bridge, args, entries } = setup('prompt', { env });
    await bridge.ask('PROMPT-SECRET-91c');
    const start = entries().find((e) => e.start)!;
    expect(start.argv).toEqual([...args.slice(1), 'mcp']);
    const names = start.env!.map((n) => n.toUpperCase());
    for (const secret of ['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'GITHUB_TOKEN']) expect(names).not.toContain(secret);
    expect(names).toContain('MUSE_ASSISTANT_HOME');
  });

  it.runIf(process.platform === 'win32')('runs a .cmd shim and kills the whole tree behind it', async () => {
    const log = path.join(work, 'shim.jsonl');
    const shim = path.join(work, 'muse-assistant.cmd');
    const write = (variant: string) => fs.writeFileSync(shim, `@"${process.execPath}" "${FAKE}" "--fake-log=${log}" --variant=${variant} %*\r\n`);
    const starts = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Entry).filter((e) => e.start);
    const bridge = createMuseBridge({ enabled: () => true, resolve: async () => shim });
    write('prompt');
    await expect(bridge.ask('a "b" & c')).resolves.toEqual({ reply: 'echo: a "b" & c' });
    expect(starts()[0]!.argv!.slice(2)).toEqual(['mcp']);
    write('hang');
    expect((await fail(bridge.ask('oi', { timeoutMs: 3000 }))).code).toBe('timeout');
    await vi.waitFor(() => expect(alive(starts()[1]!.pid!)).toBe(false));
  });
});

describe('enabled, detection and status', () => {
  it('spawns and looks up nothing while disabled, reading the switch on every call', async () => {
    let on = false;
    const resolve = vi.fn(async () => undefined);
    const off = setup('prompt', { enabled: () => on });
    const lookup = createMuseBridge({ enabled: () => on, resolve });
    expect((await fail(off.bridge.ask('oi'))).code).toBe('disabled');
    expect((await fail(lookup.detect())).code).toBe('disabled');
    await expect(lookup.status()).resolves.toEqual({ available: false, reason: MUSE_REASON.disabled });
    await expect(off.bridge.status()).resolves.toEqual({ available: false, reason: MUSE_REASON.disabled });
    expect(resolve).not.toHaveBeenCalled();
    expect(off.entries()).toEqual([]);
    on = true;
    await expect(off.bridge.ask('oi')).resolves.toEqual({ reply: 'echo: oi' });
  });

  it('reports not_installed and caches the lookup (failure 30 s, success 5 min)', async () => {
    let t = 0;
    let found: string | undefined;
    const resolve = vi.fn(async () => found);
    const b = createMuseBridge({ enabled: () => true, resolve, now: () => t });
    expect((await fail(b.ask('oi'))).code).toBe('not_installed');
    await expect(b.status()).resolves.toEqual({ available: false, reason: MUSE_REASON.not_installed });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith('muse-assistant');
    found = '/x/muse-assistant';
    t = 30_000;
    await expect(b.detect()).resolves.toEqual({ file: found });
    t += 299_999;
    await b.detect();
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['prompt', { available: true, loggedIn: true }],
    ['logged-out', { available: true, loggedIn: false, reason: MUSE_REASON.not_logged_in }],
    ['status-words', { available: true }],
    ['crash', { available: false, reason: expect.stringMatching(/^não consegui executar o muse-assistant( \(código de saída \d+\))?$/) }],
  ])('status of %s', async (variant, expected) => {
    await expect(setup(variant).bridge.status()).resolves.toEqual(expected);
  });
});
