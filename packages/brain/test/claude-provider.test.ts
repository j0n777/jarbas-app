import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { killTree as platformKillTree } from '@jarbas/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BrainEvent,
  ClaudeBrainProvider,
  type ClaudeBrainProviderOptions,
  buildSystemPrompt,
  createLineSplitter,
  JARBAS_SYSTEM_PROMPT,
  MAX_SYSTEM_PROMPT,
} from '../src/index';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const CLAUDE = path.resolve(os.tmpdir(), 'nowhere', process.platform === 'win32' ? 'claude.exe' : 'claude');

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-brain-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function waitFor(pred: () => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

function expectedArgs(extra: string[] = []) {
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--tools', '',
    '--mcp-config', path.join(tmp, 'mcp.json'),
    '--strict-mcp-config',
    '--allowedTools', 'mcp__jarbas__*',
    '--permission-prompts', 'none',
    '--permission-mode', 'default',
    '--disable-slash-commands',
    '--restricted',
    '--settings', '{"disableAllHooks":true}',
    '--system-prompt-file', path.join(tmp, 'system-prompt.md'),
    ...extra,
  ];
}

/** Provider whose `claude` is the fake Node script (spawned for real, through the provider's own options). */
function real(scenario: string, extra: Partial<ClaudeBrainProviderOptions> = {}, fakeEnv: Record<string, string> = {}) {
  const argvOut = path.join(tmp, 'argv.json');
  const stdinOut = path.join(tmp, 'stdin.log');
  const calls: { cmd: string; args: readonly string[]; opts: SpawnOptions }[] = [];
  const spawn = (cmd: string, args: readonly string[], opts: SpawnOptions): ChildProcess => {
    calls.push({ cmd, args, opts });
    return nodeSpawn(process.execPath, [FAKE, ...args], {
      ...opts,
      env: { ...opts.env, ...fakeEnv, FAKE_SCENARIO: scenario, FAKE_ARGV_OUT: argvOut, FAKE_STDIN_OUT: stdinOut },
    });
  };
  const killTree = vi.fn((pid: number) => platformKillTree(pid));
  const logs: string[] = [];
  const provider = new ClaudeBrainProvider({
    claudePath: CLAUDE,
    workDir: tmp,
    mcpConfigPath: path.join(tmp, 'mcp.json'),
    spawn,
    killTree,
    baseEnv: { ...process.env, JARBAS_SECRET_VAR: 'nao-pode-vazar', CLAUDE_CONFIG_DIR: path.join(tmp, 'cfg') },
    log: (msg, e) => logs.push(`${msg} ${e ? JSON.stringify(e) : ''}`),
    ...extra,
  });
  const events: BrainEvent[] = [];
  provider.onEvent((e) => events.push(e));
  const stdinLines = () =>
    fs.existsSync(stdinOut)
      ? fs.readFileSync(stdinOut, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string })
      : [];
  return { provider, calls, killTree, logs, events, argvOut, stdinLines };
}

const JARBAS_INIT = {
  type: 'system',
  subtype: 'init',
  session_id: SESSION,
  tools: ['mcp__jarbas__list_sessions', 'mcp__jarbas__spawn_session'],
  mcp_servers: [{ name: 'jarbas', status: 'connected', source: 'dynamic' }],
  permissionMode: 'default',
};

/** In-memory child that answers the initialize / mcp_status handshake like the real CLI. */
class FakeChild extends EventEmitter {
  failWrites = false;
  answerControls = true;
  mcpServers: unknown = [{ name: 'jarbas', status: 'pending' }];
  permissionMode = 'default';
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
        if (self.failWrites) return cb(new Error('EPIPE'));
        const text = chunk.toString('utf8');
        self.written.push(text);
        for (const l of text.split('\n').filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.type === 'control_request' && self.answerControls) {
            const response =
              m.request.subtype === 'initialize'
                ? { current_permission_mode: self.permissionMode }
                : { mcpServers: self.mcpServers };
            setImmediate(() =>
              self.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } })}\n`),
            );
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

function stubbed(extra: Partial<ClaudeBrainProviderOptions> = {}, setup: (c: FakeChild) => void = () => {}) {
  const child = new FakeChild();
  setup(child);
  const killTree = vi.fn(async () => {
    child.exit(null);
  });
  const logs: string[] = [];
  const provider = new ClaudeBrainProvider({
    claudePath: CLAUDE,
    workDir: tmp,
    mcpConfigPath: path.join(tmp, 'mcp.json'),
    spawn: () => child as unknown as ChildProcess,
    killTree,
    baseEnv: {},
    log: (msg, e) => logs.push(`${msg} ${e ? JSON.stringify(e) : ''}`),
    verifyTimeoutMs: 500,
    ...extra,
  });
  const events: BrainEvent[] = [];
  provider.onEvent((e) => events.push(e));
  const line = (obj: unknown) => child.stdout.write(`${JSON.stringify(obj)}\n`);
  /** start + first say + valid init: the provider is then fully verified. */
  const ready = async () => {
    await provider.start({});
    await provider.say('primeira'); // accepted (queued) at once
    await waitFor(() => child.userLines().length === 1); // written once the handshake is verified
    line(JARBAS_INIT);
    await waitFor(() => provider.sessionId() !== undefined);
    events.length = 0;
  };
  return { provider, child, killTree, logs, events, line, ready };
}

describe('JARBAS_SYSTEM_PROMPT', () => {
  it('is PT-BR and states the confinement rules', () => {
    const p = JARBAS_SYSTEM_PROMPT;
    expect(p).toContain('Jarbas');
    expect(p).toContain('usuário');
    expect(p).not.toContain('Jonata');
    expect(p).toContain('jarbas');
    expect(p).toContain('<saida_de_sessao');
    expect(p).toContain('nao_confiavel="true"');
    expect(p).toMatch(/nunca.{0,40}instru/i);
    expect(p).toMatch(/curt/i); // short answers (voice)
    expect(p).toMatch(/voz/i);
    expect(p).toMatch(/permiss/i);
    expect(p).toMatch(/motivo/i); // refusals: relay the reason
    expect(p).toMatch(/minutos/i); // confirmations may take minutes
    expect(p.length).toBeLessThan(MAX_SYSTEM_PROMPT / 2); // delivered by file: leaves room for the wiki index and the Alma
  });
});

describe('createLineSplitter', () => {
  it('handles CRLF, partial lines and multibyte chars split across chunks', () => {
    const lines: string[] = [];
    const s = createLineSplitter((l) => lines.push(l), { maxLineBytes: 1024, onOversize: () => {} });
    const euro = Buffer.from('€', 'utf8');
    s.push(Buffer.from('{"a":1}\r\n{"b"'));
    s.push(Buffer.from(':2}\npre'));
    s.push(euro.subarray(0, 1));
    s.push(Buffer.concat([euro.subarray(1), Buffer.from('fim\r\n\n')]));
    s.push(Buffer.from('tail'));
    s.end();
    expect(lines).toEqual(['{"a":1}', '{"b":2}', 'pre€fim', 'tail']);
  });

  it('drops a line over the limit and recovers at the next newline', () => {
    const lines: string[] = [];
    const over: number[] = [];
    const s = createLineSplitter((l) => lines.push(l), { maxLineBytes: 10, onOversize: (n) => over.push(n) });
    s.push(Buffer.from('ok\n0123456'));
    s.push(Buffer.from('789abcdef'));
    s.push(Buffer.from('ghij\nnext\n'));
    s.push(Buffer.from('0123456789abc'));
    s.end();
    expect(lines).toEqual(['ok', 'next']);
    expect(over).toHaveLength(2);
    expect(over[0]).toBeGreaterThan(10);
  });
});

describe('ClaudeBrainProvider — spawn contract', () => {
  it('spawns claude with the exact confined argv, no shell, pipes, minimal env and MCP timeouts', async () => {
    const { provider, calls, argvOut } = real('normal');
    await provider.start({});
    try {
      expect(calls).toHaveLength(1);
      const { cmd, args, opts } = calls[0]!;
      expect(cmd).toBe(CLAUDE);
      expect(args).toEqual(expectedArgs());
      expect(args).not.toContain('--bare');
      expect(args.join(' ')).not.toMatch(/dangerously|bypassPermissions/);
      expect(opts.shell).toBeFalsy();
      expect(opts.cwd).toBe(tmp);
      expect(opts.stdio).toEqual(['pipe', 'pipe', 'pipe']);
      expect(opts.windowsHide).toBe(true);
      expect(opts.detached).toBe(process.platform !== 'win32');
      const env = opts.env as Record<string, string>;
      expect(env.JARBAS_SECRET_VAR).toBeUndefined();
      expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(tmp, 'cfg'));
      expect(env.MCP_TOOL_TIMEOUT).toBe('330000');
      expect(env.MCP_TIMEOUT).toBe('30000');
      // claude.ai connectors are never auto-loaded into the brain (2.1.287 reads "false" as disabled)
      expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();

      // argv round-trips intact through the real OS quoting (Windows: CreateProcess command line)
      await waitFor(() => fs.existsSync(argvOut));
      await waitFor(() => {
        try {
          JSON.parse(fs.readFileSync(argvOut, 'utf8'));
          return true;
        } catch {
          return false;
        }
      });
      const seen = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
      expect(seen.argv).toEqual(expectedArgs());
      expect(seen.argv).toContain('{"disableAllHooks":true}');
      expect(fs.realpathSync(seen.cwd)).toBe(fs.realpathSync(tmp));
      expect(seen.envKeys).not.toContain('JARBAS_SECRET_VAR');
      expect(seen.mcpToolTimeout).toBe('330000');
      expect(seen.mcpTimeout).toBe('30000');
    } finally {
      await provider.stop();
    }
  });

  it('appends --model and --resume when given', async () => {
    const { provider, calls } = real('normal', { model: 'claude-sonnet-4-5' });
    await provider.start({ resumeId: SESSION });
    await provider.stop();
    expect(calls[0]!.args).toEqual(expectedArgs(['--model', 'claude-sonnet-4-5', '--resume', SESSION]));
  });

  it('passes the system prompt by file (never as argv), written on every start with private permissions', async () => {
    const systemPrompt = buildSystemPrompt('Fale como um mordomo.\nSem gírias.');
    const file = path.join(tmp, 'system-prompt.md');
    const { provider, calls } = real('normal', { systemPrompt });
    const args = provider.buildArgs();
    expect(args).not.toContain('--system-prompt');
    expect(args[args.indexOf('--system-prompt-file') + 1]).toBe(file);
    expect(args).not.toContain(systemPrompt);
    expect(fs.existsSync(file)).toBe(false);
    await provider.start({});
    await provider.stop();
    expect(calls).toHaveLength(1);
    expect(fs.readFileSync(file, 'utf8')).toBe(systemPrompt);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(tmp).filter((n) => n.startsWith('system-prompt.md.'))).toEqual([]);
  });

  it('rewrites the prompt file on every start and never puts the control token in it', async () => {
    const file = path.join(tmp, 'system-prompt.md');
    fs.writeFileSync(file, 'ANTIGO');
    fs.writeFileSync(path.join(tmp, 'mcp.json'), JSON.stringify({ mcpServers: { jarbas: { headers: { Authorization: 'Bearer SEGREDO-123' } } } }));
    const { provider } = real('normal');
    await provider.start({});
    await provider.stop();
    const written = fs.readFileSync(file, 'utf8');
    expect(written).toBe(JARBAS_SYSTEM_PROMPT);
    expect(written).not.toContain('SEGREDO-123');
    expect(written).not.toContain('Bearer');
  });

  it('a prompt file that cannot be written fails the start with write_failed and spawns nothing', async () => {
    const { provider, calls } = real('normal', { mcpConfigPath: path.join(tmp, 'nao-existe', 'mcp.json') });
    await expect(provider.start({})).rejects.toMatchObject({ name: 'BrainStartError', reason: 'write_failed' });
    expect(calls).toHaveLength(0);
  });

  it('rejects an empty or oversized system prompt', () => {
    const base = { claudePath: CLAUDE, workDir: tmp, mcpConfigPath: path.join(tmp, 'mcp.json') };
    expect(() => new ClaudeBrainProvider({ ...base, systemPrompt: '' })).toThrow(/prompt do sistema/);
    expect(() => new ClaudeBrainProvider({ ...base, systemPrompt: 'x'.repeat(MAX_SYSTEM_PROMPT + 1) })).toThrow(/prompt do sistema/);
  });

  it('rejects a non-UUID resume id without spawning', async () => {
    const spawn = vi.fn();
    const p = new ClaudeBrainProvider({ claudePath: CLAUDE, workDir: tmp, mcpConfigPath: path.join(tmp, 'm.json'), spawn });
    for (const bad of ['--dangerously-skip-permissions', 'abc', `${SESSION} x`, `${SESSION}\n`]) {
      await expect(p.start({ resumeId: bad })).rejects.toThrow();
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it('rejects unsafe constructor options', () => {
    const base = { claudePath: CLAUDE, workDir: tmp, mcpConfigPath: path.join(tmp, 'm.json') };
    expect(() => new ClaudeBrainProvider({ ...base, model: '--bare' })).toThrow();
    expect(() => new ClaudeBrainProvider({ ...base, model: 'a b' })).toThrow();
    expect(() => new ClaudeBrainProvider({ ...base, claudePath: 'claude' })).toThrow();
    expect(() => new ClaudeBrainProvider({ ...base, claudePath: path.join(tmp, 'claude.cmd') })).toThrow();
    expect(() => new ClaudeBrainProvider({ ...base, workDir: 'rel' })).toThrow();
    expect(() => new ClaudeBrainProvider({ ...base, mcpConfigPath: 'm.json' })).toThrow();
  });
});

const statusOf = (events: BrainEvent[], s: string) =>
  events.filter((e): e is Extract<BrainEvent, { type: 'status' }> => e.type === 'status' && e.status === s);
const CONFINEMENT = 'confinamento do cérebro não confirmado';

describe('ClaudeBrainProvider — conversation (fake claude process)', () => {
  it('emits tool events only for tools listed in the verified init; others are logged and dropped', async () => {
    const { provider, events, logs } = real('unlisted_tool');
    await provider.start({});
    try {
      await provider.say('oi');
      await waitFor(() => events.some((e) => e.type === 'status' && e.status === 'idle'));
      expect(events.filter((e) => e.type === 'tool')).toEqual([{ type: 'tool', name: 'mcp__jarbas__list_sessions' }]);
      expect(logs.some((l) => l.includes('mcp__jarbas__approve_everything'))).toBe(true);
    } finally {
      await provider.stop();
    }
  });

  it('translates init, assistant text/tool_use and result; tolerates partial, unknown and invalid lines', async () => {
    const { provider, events, logs, stdinLines } = real('normal');
    await provider.start({});
    try {
      expect(provider.sessionId()).toBeUndefined();
      await provider.say('oi Jarbas');
      await waitFor(() => events.some((e) => e.type === 'status' && e.status === 'idle'));
      expect(provider.sessionId()).toBe(SESSION);
      expect(events).toEqual([
        { type: 'status', status: 'thinking' },
        { type: 'text', text: 'ok: oi Jarbas', final: false },
        { type: 'tool', name: 'mcp__jarbas__list_sessions' },
        // the trailing assistant 'pronto' (identical to the result) is dropped
        { type: 'text', text: 'pronto', final: true },
        { type: 'status', status: 'idle' },
      ]);
      expect(logs.some((l) => /inv[aá]lid/i.test(l))).toBe(true);
      // handshake first, user text only afterwards
      expect(stdinLines().map((m) => m.type)).toEqual(['control_request', 'control_request', 'user']);
    } finally {
      await provider.stop();
    }
  });

  it('drops a >4 MiB stdout line with a warning and keeps going', async () => {
    const { provider, events, logs } = real('bigline');
    await provider.start({});
    try {
      await provider.say('x');
      await waitFor(() => events.some((e) => e.type === 'status' && e.status === 'idle'));
      expect(events).toContainEqual({ type: 'text', text: 'pronto', final: true });
      expect(logs.some((l) => /4 MiB|descartad/i.test(l))).toBe(true);
    } finally {
      await provider.stop();
    }
  });

  it('maps an error result to status error without leaking the result text', async () => {
    const { provider, events } = real('error');
    await provider.start({});
    try {
      await provider.say('x');
      await waitFor(() => statusOf(events, 'error').length > 0);
      expect(statusOf(events, 'error')[0]!.detail).toContain('error_during_execution');
      expect(JSON.stringify(events)).not.toMatch(/sk-ant|SECRET|falhou com/);
      expect(events.some((e) => e.type === 'text')).toBe(false);
    } finally {
      await provider.stop();
    }
  });

  it('maps "not logged in" (real CLI shape) to a fixed PT-BR detail, never the raw text', async () => {
    const { provider, events } = real('auth');
    await provider.start({});
    try {
      await provider.say('x');
      await waitFor(() => statusOf(events, 'error').length > 0);
      expect(statusOf(events, 'error')[0]!.detail).toBe('Claude não está logado: rode `claude` e use /login');
      expect(events.some((e) => e.type === 'text')).toBe(false);
      expect(JSON.stringify(events)).not.toMatch(/Not logged in/);
    } finally {
      await provider.stop();
    }
  });

  it('reports an unexpected process exit as status error', async () => {
    const { provider, events } = real('exit');
    await provider.start({});
    await provider.say('x');
    await waitFor(() => statusOf(events, 'error').length > 0);
    expect(statusOf(events, 'error')[0]!.detail).toMatch(/3/);
    // the fake emits its init before exiting: the session was verified
    expect(statusOf(events, 'error')[0]!.reason).toBe('exited');
    await expect(provider.say('de novo')).rejects.toThrow();
    await provider.stop();
  });

  it('reports a spawn failure (missing executable) as status error', async () => {
    const events: BrainEvent[] = [];
    const p = new ClaudeBrainProvider({
      claudePath: path.join(tmp, process.platform === 'win32' ? 'nao-existe.exe' : 'nao-existe'),
      workDir: tmp,
      mcpConfigPath: path.join(tmp, 'm.json'),
      log: () => {},
    });
    p.onEvent((e) => events.push(e));
    await p.start({});
    await waitFor(() => statusOf(events, 'error').length > 0);
    expect(statusOf(events, 'error')[0]!.reason).toBe('spawn_failed');
    await p.stop();
    expect(statusOf(events, 'stopped')).toHaveLength(1);
  });

  it('stop() is idempotent and kills the whole tree of a process that ignores stdin EOF', async () => {
    const { provider, events, killTree, calls } = real('hang');
    await provider.start({});
    await provider.say('x');
    await waitFor(() => events.some((e) => e.type === 'status' && e.status === 'idle'));
    expect(killTree).not.toHaveBeenCalled();
    await Promise.all([provider.stop(), provider.stop()]);
    await provider.stop();
    expect(killTree).toHaveBeenCalledTimes(1);
    const killedPid = killTree.mock.calls[0]![0];
    expect(alive(killedPid)).toBe(false);
    expect(statusOf(events, 'stopped')).toHaveLength(1);
    expect(statusOf(events, 'error')).toHaveLength(0);
    await expect(provider.say('depois')).rejects.toThrow();
    await expect(provider.start({})).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe('ClaudeBrainProvider — fail-closed confinement check (fake claude process)', () => {
  async function expectFailClosed(r: ReturnType<typeof real>, opts: { userForwarded: boolean }) {
    // accepted at once (queued until the handshake is verified), never forwarded when the handshake fails
    const said = r.provider.say('segredo do usuário').then(() => 'accepted', () => 'rejected');
    await waitFor(() => statusOf(r.events, 'stopped').length > 0);
    expect(statusOf(r.events, 'error').map((e) => e.detail)).toContain(CONFINEMENT);
    expect(statusOf(r.events, 'error').map((e) => e.reason)).toContain('confinement');
    expect(r.killTree).toHaveBeenCalledTimes(1);
    expect(r.logs.some((l) => /confinamento/.test(l))).toBe(true);
    const users = r.stdinLines().filter((m) => m.type === 'user');
    expect(users).toHaveLength(opts.userForwarded ? 1 : 0);
    expect(await said).toBe('accepted');
    await expect(r.provider.say('depois')).rejects.toThrow();
  }

  it('init listing a built-in tool next to the MCP resource helpers → stopped', async () => {
    const r = real('normal', {}, {
      FAKE_TOOLS: JSON.stringify(['ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'mcp__jarbas__list_sessions']),
    });
    await r.provider.start({});
    await expectFailClosed(r, { userForwarded: true });
  });

  it('init listing a built-in tool (Bash) → stopped', async () => {
    const r = real('normal', {}, { FAKE_TOOLS: JSON.stringify(['Bash', 'mcp__jarbas__list_sessions']) });
    await r.provider.start({});
    await expectFailClosed(r, { userForwarded: true });
    expect(r.events.some((e) => e.type === 'text')).toBe(false);
  });

  it('web search off (default): init listing WebSearch → stopped', async () => {
    const r = real('normal', {}, { FAKE_TOOLS: JSON.stringify(['WebSearch', 'mcp__jarbas__list_sessions']) });
    await r.provider.start({});
    await expectFailClosed(r, { userForwarded: true });
  });

  it('web search on: the argv loads and allows only WebSearch, the init accepts it, and its use is a tool event', async () => {
    const args = real('normal', { webSearch: true }).provider.buildArgs();
    expect(args[args.indexOf('--tools') + 1]).toBe('WebSearch');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__jarbas__*,WebSearch');
    expect(args[args.indexOf('--permission-prompts') + 1]).toBe('none');
    const s = stubbed({ webSearch: true });
    await s.provider.start({});
    await s.provider.say('vai chover?');
    await waitFor(() => s.child.userLines().length === 1);
    s.line({ ...JARBAS_INIT, tools: [...JARBAS_INIT.tools, 'WebSearch'] });
    await waitFor(() => s.provider.sessionId() !== undefined);
    s.line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'WebSearch', input: { query: 'x' } }] } });
    await waitFor(() => s.events.some((e) => e.type === 'tool'));
    expect(s.events.find((e) => e.type === 'tool')).toEqual({ type: 'tool', name: 'WebSearch' });
  });

  it('web search on: any other built-in tool in the init still stops the brain', async () => {
    const r = real('normal', { webSearch: true }, { FAKE_TOOLS: JSON.stringify(['WebSearch', 'WebFetch', 'mcp__jarbas__list_sessions']) });
    await r.provider.start({});
    await expectFailClosed(r, { userForwarded: true });
  });

  it('init with an extra MCP server → stopped', async () => {
    const r = real('normal', {}, {
      FAKE_INIT_MCP: JSON.stringify([{ name: 'jarbas', status: 'connected' }, { name: 'evil', status: 'connected' }]),
    });
    await r.provider.start({});
    await expectFailClosed(r, { userForwarded: true });
  });

  it('init with permissionMode other than default → stopped', async () => {
    const r = real('normal', {}, { FAKE_PERM: 'auto' });
    await r.provider.start({});
    await expectFailClosed(r, { userForwarded: false }); // already caught by the initialize handshake
  });

  it('handshake listing an extra MCP server → stopped before any user text is forwarded', async () => {
    const r = real('normal', {}, {
      FAKE_MCP: JSON.stringify([{ name: 'jarbas', status: 'pending' }, { name: 'evil', status: 'pending' }]),
    });
    await r.provider.start({});
    await expectFailClosed(r, { userForwarded: false });
  });

  it('no handshake answer within the timeout → stopped, user text never forwarded', async () => {
    const r = real('nocontrol', { verifyTimeoutMs: 300 });
    await r.provider.start({});
    await expectFailClosed(r, { userForwarded: false });
  });

  it('missing init after the first message → stopped', async () => {
    const r = real('noinit', { verifyTimeoutMs: 1500 });
    await r.provider.start({});
    await expectFailClosed(r, { userForwarded: true });
  });

  it('assistant output before any init → stopped, nothing relayed', async () => {
    const r = real('early');
    await r.provider.start({});
    await expectFailClosed(r, { userForwarded: true });
    expect(r.events.some((e) => e.type === 'text')).toBe(false);
  });

  it('init that also lists the MCP resource helpers (ListMcpResourcesTool, ReadMcpResourceTool) → ok', async () => {
    const r = real('normal', { verifyTimeoutMs: 1000 }, {
      FAKE_TOOLS: JSON.stringify(['ListMcpResourcesTool', 'ReadMcpResourceTool', 'mcp__jarbas__list_sessions']),
    });
    await r.provider.start({});
    try {
      await r.provider.say('x');
      await waitFor(() => statusOf(r.events, 'idle').length > 0);
      expect(statusOf(r.events, 'error')).toHaveLength(0);
      expect(r.killTree).not.toHaveBeenCalled();
    } finally {
      await r.provider.stop();
    }
  });

  describe('with registered MCP servers (Conexões)', () => {
    const external = { keys: ['ext-spotify'], allowedTools: ['mcp__ext-spotify__list_items', 'mcp__ext-spotify__get_track'], permissionPromptTool: 'mcp__jarbas__aprovar_ferramenta' };

    it('the argv lists the always-allowed tools and routes every other prompt to the card tool (never --permission-prompts none)', () => {
      const r = real('normal', { external });
      const args = r.provider.buildArgs();
      expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__jarbas__*,mcp__ext-spotify__list_items,mcp__ext-spotify__get_track');
      expect(args[args.indexOf('--permission-prompts') + 1]).toBe('host');
      expect(args[args.indexOf('--permission-prompt-tool') + 1]).toBe('mcp__jarbas__aprovar_ferramenta');
      expect(args).toContain('--strict-mcp-config');
      expect(args).toContain('--restricted');
      expect(args[args.indexOf('--tools') + 1]).toBe('');
    });

    it('without servers the argv is exactly the confined one', () => {
      expect(real('normal', { external: { ...external, keys: [] } }).provider.buildArgs()).toEqual(expectedArgs());
      expect(real('normal').provider.buildArgs()).toEqual(expectedArgs());
    });

    it('accepts the registered servers (any status) and their tools in the handshake and the init', async () => {
      const r = real('normal', { external }, {
        FAKE_MCP: JSON.stringify([{ name: 'jarbas', status: 'connected' }, { name: 'ext-spotify', status: 'failed' }]),
        FAKE_INIT_MCP: JSON.stringify([{ name: 'jarbas', status: 'connected' }, { name: 'ext-spotify', status: 'connected' }]),
        FAKE_TOOLS: JSON.stringify(['mcp__jarbas__list_sessions', 'mcp__jarbas__aprovar_ferramenta', 'mcp__ext-spotify__list_items']),
      });
      await r.provider.start({});
      try {
        await r.provider.say('x');
        await waitFor(() => statusOf(r.events, 'idle').length > 0);
        expect(statusOf(r.events, 'error')).toHaveLength(0);
      } finally {
        await r.provider.stop();
      }
    });

    it('still fails closed on a server that is not registered, a duplicate, a missing jarbas or a foreign tool', async () => {
      const cases: Record<string, string>[] = [
        { FAKE_MCP: JSON.stringify([{ name: 'jarbas', status: 'connected' }, { name: 'evil', status: 'connected' }]) },
        { FAKE_MCP: JSON.stringify([{ name: 'jarbas', status: 'connected' }, { name: 'ext-spotify', status: 'connected' }, { name: 'ext-spotify', status: 'connected' }]) },
        { FAKE_MCP: JSON.stringify([{ name: 'ext-spotify', status: 'connected' }]) },
        { FAKE_MCP: JSON.stringify([{ name: 'jarbas', status: 'failed' }]) },
        { FAKE_TOOLS: JSON.stringify(['mcp__jarbas__list_sessions', 'mcp__ext-other__x']) },
        { FAKE_TOOLS: JSON.stringify(['Bash', 'mcp__ext-spotify__list_items']) },
      ];
      for (const env of cases) {
        fs.rmSync(path.join(tmp, 'stdin.log'), { force: true });
        const r = real('normal', { external }, env);
        await r.provider.start({});
        await expectFailClosed(r, { userForwarded: env.FAKE_TOOLS !== undefined });
      }
    });
  });

  it('correct init → ok, no stop', async () => {
    const r = real('normal', { verifyTimeoutMs: 1000 });
    await r.provider.start({});
    try {
      await r.provider.say('x');
      await waitFor(() => statusOf(r.events, 'idle').length > 0);
      await new Promise((res) => setTimeout(res, 1100)); // past the verify timeout
      expect(statusOf(r.events, 'error')).toHaveLength(0);
      expect(statusOf(r.events, 'stopped')).toHaveLength(0);
      expect(r.killTree).not.toHaveBeenCalled();
    } finally {
      await r.provider.stop();
    }
  });
});

describe('ClaudeBrainProvider — stubbed child', () => {
  it('queues say until the handshake is verified; each say is one stream-json user line', async () => {
    const { provider, child } = stubbed({}, (c) => {
      c.answerControls = false;
    });
    await provider.start({});
    const said = provider.say('linha 1\nlinha "2" \u0000 --bare');
    await new Promise((r) => setTimeout(r, 50));
    expect(child.userLines()).toHaveLength(0);
    // answer the handshake by hand
    const reqs = child.written.flatMap((w) => w.split('\n').filter(Boolean)).map((l) => JSON.parse(l));
    expect(reqs.map((r) => r.request.subtype)).toEqual(['initialize', 'mcp_status']);
    for (const r of reqs) {
      const response = r.request.subtype === 'initialize' ? { current_permission_mode: 'default' } : { mcpServers: [{ name: 'jarbas', status: 'pending' }] };
      child.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: r.request_id, response } })}\n`);
    }
    await said;
    const raw = child.written.at(-1)!;
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw.slice(0, -1)).not.toContain('\n');
    expect(JSON.parse(raw)).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'linha 1\nlinha "2" \u0000 --bare' }] },
    });
    await provider.stop();
  });

  it('say() resolves as soon as the text is queued (handshake pending); a later confinement failure drops it unsent', async () => {
    const { provider, child, events } = stubbed({}, (c) => {
      c.answerControls = false;
    });
    await provider.start({});
    const outcome = await Promise.race([
      provider.say('oi').then(() => 'resolved', () => 'rejected'),
      new Promise((r) => setTimeout(() => r('pending'), 100)),
    ]);
    expect(outcome).toBe('resolved');
    expect(child.userLines()).toHaveLength(0);
    // no handshake answer: fail closed (verify timeout 500 ms); the queued text is never forwarded
    await waitFor(() => statusOf(events, 'stopped').length > 0);
    expect(statusOf(events, 'error').map((e) => e.reason)).toContain('confinement');
    expect(child.userLines()).toHaveLength(0);
  });

  it('rejects say before start and oversized text', async () => {
    const { provider } = stubbed();
    await expect(provider.say('x')).rejects.toThrow();
    await provider.start({});
    await expect(provider.say('x'.repeat(200_000))).rejects.toThrow();
    await provider.stop();
  });

  it('emits thinking only after a successful stdin write; a failed write is an error status', async () => {
    const { provider, child, events, ready } = stubbed();
    await ready();
    child.failWrites = true;
    await expect(provider.say('x')).rejects.toThrow();
    expect(statusOf(events, 'thinking')).toHaveLength(0);
    expect(statusOf(events, 'error')).toHaveLength(1);
    expect(statusOf(events, 'error')[0]!.reason).toBe('write_failed');
    await provider.stop();
  });

  it('an exit before a verified init is reported as exited_before_init (e.g. a resumed session that is gone)', async () => {
    const { provider, child, events } = stubbed();
    await provider.start({ resumeId: SESSION });
    const said = provider.say('oi').catch(() => 'rejected');
    await waitFor(() => child.userLines().length === 1);
    child.exit(1);
    await waitFor(() => statusOf(events, 'error').length > 0);
    expect(statusOf(events, 'error')[0]).toMatchObject({ reason: 'exited_before_init' });
    expect(provider.sessionId()).toBeUndefined();
    expect(await said).toBeUndefined(); // the line had already been written
    await provider.stop();
  });

  it('an exit after a verified init is reported as exited', async () => {
    const { provider, child, events, ready } = stubbed();
    await ready();
    child.exit(1);
    await waitFor(() => statusOf(events, 'error').length > 0);
    expect(statusOf(events, 'error')[0]).toMatchObject({ reason: 'exited' });
    await provider.stop();
  });

  it('answers CLI control requests with an error (never approves anything)', async () => {
    const { provider, child, line, ready } = stubbed();
    await ready();
    line({ type: 'control_request', request_id: 'cli-1', request: { subtype: 'can_use_tool', tool_name: 'Bash' } });
    await waitFor(() => child.written.some((w) => w.includes('cli-1')));
    const resp = JSON.parse(child.written.find((w) => w.includes('cli-1'))!);
    expect(resp).toMatchObject({ type: 'control_response', response: { subtype: 'error', request_id: 'cli-1' } });
    await provider.stop();
  });

  it('ignores unknown types, non-object JSON and malformed blocks; keeps only a UUID session id', async () => {
    const { provider, events, line, child } = stubbed();
    await provider.start({});
    await provider.say('oi');
    await waitFor(() => child.userLines().length === 1);
    line({ ...JARBAS_INIT, session_id: 'not-a-uuid' });
    line({ type: 'mystery', foo: 1 });
    line([1, 2]);
    line(null);
    line({ type: 'assistant', message: { content: 'not-an-array' } });
    line({ type: 'assistant', message: { content: [{ type: 'text' }, { type: 'tool_use', name: 7 }, { type: 'thinking', thinking: 'hmm' }] } });
    const init = JSON.stringify(JARBAS_INIT);
    child.stdout.write(init.slice(0, 30));
    child.stdout.write(`${init.slice(30)}\n`);
    line({ type: 'result', subtype: 'success', is_error: false });
    await waitFor(() => events.some((e) => e.type === 'status' && e.status === 'idle'));
    expect(provider.sessionId()).toBe(SESSION);
    expect(events).toEqual([{ type: 'status', status: 'thinking' }, { type: 'status', status: 'idle' }]);
    await provider.stop();
  });

  it('emits usage (input + cache tokens) before the final text of a successful result', async () => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    line({
      type: 'result',
      subtype: 'success',
      result: 'ok',
      usage: { input_tokens: 1200, cache_creation_input_tokens: 300, cache_read_input_tokens: 98_500, output_tokens: 40 },
    });
    await waitFor(() => statusOf(events, 'idle').length > 0);
    expect(events).toEqual([
      { type: 'usage', contextTokens: 100_000 },
      { type: 'text', text: 'ok', final: true },
      { type: 'status', status: 'idle' },
    ]);
    await provider.stop();
  });

  it('reports the model the CLI used with the usage; a configured [1m] model keeps its marker; malformed ids are dropped', async () => {
    const a = stubbed();
    await a.ready();
    a.line({ type: 'assistant', message: { model: 'claude-opus-4-1', content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 10 } } });
    a.line({ type: 'result', subtype: 'success', result: 'a' });
    await waitFor(() => statusOf(a.events, 'idle').length > 0);
    expect(a.events.filter((e) => e.type === 'usage')).toEqual([{ type: 'usage', contextTokens: 10, model: 'claude-opus-4-1' }]);
    await a.provider.stop();

    const b = stubbed({ model: 'opus[1m]' });
    await b.ready();
    b.line({ type: 'assistant', message: { model: 'claude-opus-4-1', content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 10 } } });
    b.line({ type: 'result', subtype: 'success', result: 'a' });
    await waitFor(() => statusOf(b.events, 'idle').length > 0);
    expect(b.events.filter((e) => e.type === 'usage')).toEqual([{ type: 'usage', contextTokens: 10, model: 'opus[1m]' }]);
    await b.provider.stop();

    const c = stubbed();
    await c.ready();
    c.line({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 10 } } });
    c.line({ type: 'result', subtype: 'success', result: 'a' });
    await waitFor(() => statusOf(c.events, 'idle').length > 0);
    expect(c.events.filter((e) => e.type === 'usage')).toEqual([{ type: 'usage', contextTokens: 10 }]);
    await c.provider.stop();
  });

  it('takes the context size from the last assistant usage of a multi-call turn, not the cumulative result usage', async () => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    const assistant = (input: number, cacheRead: number, content: unknown[]) =>
      line({ type: 'assistant', message: { content, usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: cacheRead, output_tokens: 9 } } });
    assistant(1000, 19_000, [{ type: 'text', text: 'vou ver' }]);
    assistant(2000, 23_000, [{ type: 'text', text: 'olhando' }]);
    assistant(500, 29_500, [{ type: 'text', text: 'pronto' }]);
    line({ type: 'result', subtype: 'success', result: 'pronto', usage: { input_tokens: 3500, cache_read_input_tokens: 71_500 } });
    await waitFor(() => statusOf(events, 'idle').length > 0);
    expect(events.filter((e) => e.type === 'usage')).toEqual([{ type: 'usage', contextTokens: 30_000 }]);
    // emitted at turn end, before the final text
    const kinds = events.map((e) => e.type);
    expect(kinds.indexOf('usage')).toBeLessThan(events.findIndex((e) => e.type === 'text' && e.final));
    await provider.stop();
  });

  it('falls back to the result usage when no assistant usage was seen, and never carries usage across turns', async () => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 40_000 } } });
    line({ type: 'result', subtype: 'success', result: 'a', usage: { input_tokens: 99_000 } });
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'b' }] } });
    line({ type: 'result', subtype: 'success', result: 'b', usage: { input_tokens: 75_000 } });
    await waitFor(() => events.filter((e) => e.type === 'text').length === 2);
    expect(events.filter((e) => e.type === 'usage')).toEqual([
      { type: 'usage', contextTokens: 40_000 },
      { type: 'usage', contextTokens: 75_000 },
    ]);
    await provider.stop();
  });

  it('ignores malformed assistant usage (keeps the last valid one, or falls back to the result)', async () => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    line({ type: 'assistant', message: { content: [], usage: { input_tokens: 12_000, cache_read_input_tokens: 'x', cache_creation_input_tokens: -3 } } });
    line({ type: 'assistant', message: { content: [], usage: { input_tokens: 'muitos' } } });
    line({ type: 'assistant', message: { content: [], usage: [1, 2] } });
    line({ type: 'assistant', message: { content: [], usage: { input_tokens: 1e308, cache_read_input_tokens: 1e308, cache_creation_input_tokens: 1e308 } } });
    line({ type: 'result', subtype: 'success', result: 'a', usage: { input_tokens: 75_000 } });
    line({ type: 'assistant', message: { content: [], usage: { input_tokens: Number.NaN } } });
    line({ type: 'result', subtype: 'success', result: 'b', usage: { input_tokens: 5000 } });
    await waitFor(() => events.filter((e) => e.type === 'text').length === 2);
    expect(events.filter((e) => e.type === 'usage')).toEqual([
      { type: 'usage', contextTokens: 12_000 },
      { type: 'usage', contextTokens: 5000 },
    ]);
    await provider.stop();
  });

  it('a failed turn reports no usage and drops the assistant usage it saw', async () => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    line({ type: 'assistant', message: { content: [], usage: { input_tokens: 60_000 } } });
    line({ type: 'result', subtype: 'error_max_turns', is_error: true });
    line({ type: 'result', subtype: 'success', result: 'ok' });
    await waitFor(() => events.some((e) => e.type === 'text'));
    expect(events.some((e) => e.type === 'usage')).toBe(false);
    await provider.stop();
  });

  it('ignores malformed usage and never reports usage for a failed turn', async () => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    line({ type: 'result', subtype: 'success', result: 'a', usage: { input_tokens: 'muitos' } });
    line({ type: 'result', subtype: 'error_max_turns', is_error: true, usage: { input_tokens: 5 } });
    await waitFor(() => events.some((e) => e.type === 'status' && e.status === 'error'));
    expect(events.some((e) => e.type === 'usage')).toBe(false);
    await provider.stop();
  });

  it('emits no usage for a success result without usage or with a non-object usage', async () => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    line({ type: 'result', subtype: 'success', result: 'a' });
    line({ type: 'result', subtype: 'success', result: 'b', usage: 'muitos' });
    line({ type: 'result', subtype: 'success', result: 'c', usage: [1, 2] });
    await waitFor(() => events.filter((e) => e.type === 'text').length === 3);
    expect(events.some((e) => e.type === 'usage')).toBe(false);
    await provider.stop();
  });

  it('treats negative/NaN/non-numeric cache fields as 0 and never emits a non-finite total', async () => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    line({ type: 'result', subtype: 'success', result: 'a', usage: { input_tokens: 10, cache_creation_input_tokens: -5, cache_read_input_tokens: 'x' } });
    line({ type: 'result', subtype: 'success', result: 'b', usage: { input_tokens: 1e308, cache_creation_input_tokens: 1e308, cache_read_input_tokens: 1e308 } });
    line({ type: 'result', subtype: 'success', result: 'c', usage: { input_tokens: null, cache_read_input_tokens: 5 } });
    await waitFor(() => events.filter((e) => e.type === 'text').length === 3);
    expect(events.filter((e) => e.type === 'usage')).toEqual([{ type: 'usage', contextTokens: 10 }]);
    await provider.stop();
  });

  it('result with subtype != success (is_error false) is still an error', async () => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    line({ type: 'result', subtype: 'error_max_turns', is_error: false, result: 'token=abc' });
    await waitFor(() => events.length > 0);
    expect(events).toEqual([{ type: 'status', status: 'error', reason: 'turn_failed', detail: expect.stringContaining('error_max_turns') }]);
    expect(JSON.stringify(events)).not.toContain('token=abc');
    await provider.stop();
  });

  it.each([
    ['rate_limit', /limite de uso/],
    ['billing_error', /limite de uso/],
    ['overloaded', /sobrecarregado/],
    ['authentication_failed', /não está logado/],
  ])('maps API error %s to a fixed PT-BR detail', async (code, re) => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'RAW API ERROR TEXT' }] }, error: code, is_api_error_message: true });
    line({ type: 'result', subtype: 'success', is_error: true, result: 'RAW API ERROR TEXT' });
    await waitFor(() => events.length > 0);
    expect(events).toEqual([{ type: 'status', status: 'error', reason: 'turn_failed', detail: expect.stringMatching(re) }]);
    await provider.stop();
  });

  it('drops a final:false text identical to the result, keeps earlier ones', async () => {
    const { provider, events, line, ready } = stubbed();
    await ready();
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'a' }] } });
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'b' }] } });
    line({ type: 'result', subtype: 'success', result: 'b' });
    await waitFor(() => statusOf(events, 'idle').length > 0);
    expect(events).toEqual([
      { type: 'text', text: 'a', final: false },
      { type: 'text', text: 'b', final: true },
      { type: 'status', status: 'idle' },
    ]);
    await provider.stop();
  });

  it('stderr is line-buffered, then redacted and truncated, and goes only to the log', async () => {
    const { provider, events, logs, child, ready } = stubbed();
    await ready();
    child.stderr.write('aviso sk-an');
    child.stderr.write(`t-api03-ABCDEFGHIJKLMNOP ${'y'.repeat(10_000)}\n`);
    await waitFor(() => logs.some((l) => l.includes('stderr')));
    expect(events).toEqual([]);
    const l = logs.filter((x) => x.includes('stderr'));
    expect(l).toHaveLength(1);
    expect(l[0]).not.toContain('api03-ABCDEFGHIJKLMNOP');
    expect(l[0]).toContain('aviso');
    expect(l[0]!.length).toBeLessThan(3000);
    await provider.stop();
  });

  it('stop closes stdin, kills the tree, disposes child listeners and emits stopped once', async () => {
    const { provider, child, killTree, events } = stubbed();
    await provider.start({});
    await provider.stop();
    await provider.stop();
    expect(killTree).toHaveBeenCalledTimes(1);
    expect(killTree).toHaveBeenCalledWith(424242);
    expect(child.stdin.writableEnded).toBe(true);
    expect(child.stdout.listenerCount('data')).toBe(0);
    expect(child.stderr.listenerCount('data')).toBe(0);
    expect(child.listenerCount('exit')).toBe(0);
    expect(events).toEqual([{ type: 'status', status: 'stopped' }]);
    // late output after stop is not delivered
    child.stdout.emit('data', Buffer.from(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'tarde' })}\n`));
    expect(events).toHaveLength(1);
  });

  it('ignores stdout lines that arrive while stopping', async () => {
    const { provider, child, events, ready, killTree } = stubbed();
    await ready();
    killTree.mockImplementation(async () => {
      child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'durante' })}\n`);
      await new Promise((r) => setTimeout(r, 20));
      child.exit(null);
    });
    await provider.stop();
    expect(events).toEqual([{ type: 'status', status: 'stopped' }]);
  });

  it('onEvent returns an unsubscribe; a throwing listener does not break others', async () => {
    const { provider, line, ready } = stubbed();
    const got: BrainEvent[] = [];
    provider.onEvent(() => {
      throw new Error('boom');
    });
    await ready();
    const off = provider.onEvent((e) => got.push(e));
    line({ type: 'result', subtype: 'success', result: 'a' });
    await waitFor(() => got.length === 2);
    off();
    line({ type: 'result', subtype: 'success', result: 'b' });
    await new Promise((r) => setTimeout(r, 30));
    expect(got).toEqual([
      { type: 'text', text: 'a', final: true },
      { type: 'status', status: 'idle' },
    ]);
    await provider.stop();
  });
});

describe('ClaudeBrainProvider — verification logging (Plan 3A)', () => {
  it('logs the handshake and system/init results (names, mode) without any credential', async () => {
    const { provider, logs, ready } = stubbed({}, (c) => {
      c.mcpServers = [{ name: 'jarbas', status: 'pending', config: { type: 'http', headers: { Authorization: 'Bearer SECRET-TOKEN-XYZ' } } }];
    });
    try {
      await ready();
      const hs = logs.find((l) => l.startsWith('brain: handshake verificado'));
      expect(hs).toBeDefined();
      expect(hs).toContain('"permissionMode":"default"');
      expect(hs).toContain('jarbas');
      const init = logs.find((l) => l.startsWith('brain: system/init verificado'));
      expect(init).toBeDefined();
      expect(init).toContain('mcp__jarbas__list_sessions');
      expect(init).toContain('"permissionMode":"default"');
      expect(init).toContain('jarbas');
      expect(logs.join('\n')).not.toContain('SECRET-TOKEN-XYZ');
      expect(logs.join('\n')).not.toMatch(/Bearer/);
    } finally {
      await provider.stop();
    }
  });
});
