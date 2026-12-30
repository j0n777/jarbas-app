import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HookToolPayload, SessionEvent, SessionInfo } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPtyFactory,
  type OpencodeHost,
  type OpencodeServer,
  opencodePreset,
  type OpencodePreset,
  opencodeProjectConfig,
  opencodeToolCall,
  askingConfig,
  asksEverything,
  overridesPolicy,
  type PtyLike,
} from '../src/index';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const folder = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-oc-')));
  dirs.push(d);
  return d;
};

const SES = 'ses_abcdefgh12345678';
const request = (over: Record<string, unknown> = {}) => ({ id: 'per_1', sessionID: SES, action: 'shell', resources: ['ls junk'], source: { messageID: 'msg_1', id: 'call_1' }, ...over });

describe('the request in the gate’s words', () => {
  const root = path.resolve('/proj');

  it('a shell line comes from the tool input, whole, in its own folder', () => {
    expect(opencodeToolCall(request(), root, { command: 'cd sub && ls junk', workdir: 'sub' })).toEqual({
      tool_name: 'Bash',
      tool_input: { command: 'cd sub && ls junk' },
      cwd: path.join(root, 'sub'),
    });
  });

  it('is not answered when the whole line is unknown or does not hold what was asked', () => {
    expect(opencodeToolCall(request(), root, undefined)).toBeUndefined();
    expect(opencodeToolCall(request(), root, { command: 'ls other' })).toBeUndefined();
  });

  it('one file is Edit or Read; several, or a wildcard, stay unknown and show every path', () => {
    expect(opencodeToolCall(request({ action: 'edit', resources: ['a.txt'] }), root, {})).toMatchObject({ tool_name: 'Edit', tool_input: { file_path: path.join(root, 'a.txt') } });
    expect(opencodeToolCall(request({ action: 'read', resources: ['a.txt'] }), root, {})?.tool_name).toBe('Read');
    for (const resources of [['a', 'b'], ['*'], []]) {
      expect(opencodeToolCall(request({ action: 'edit', resources }), root, {})).toMatchObject({ tool_name: 'opencode:edit', tool_input: { resources } });
    }
  });

  it('searches carry their pattern and folder; anything else keeps its own name', () => {
    expect(opencodeToolCall(request({ action: 'grep', resources: ['x'] }), root, { pattern: 'x', include: '*.ts' })).toMatchObject({ tool_name: 'Grep', tool_input: { pattern: 'x', path: root, glob: '*.ts' } });
    expect(opencodeToolCall(request({ action: 'external_directory', resources: ['/etc/*'] }), root, {})?.tool_name).toBe('opencode:external_directory');
  });
});

describe('what keeps the Jarbas out', () => {
  it('project configuration, from the folder up to the home folder', () => {
    const home = folder();
    const project = path.join(home, 'code', 'proj');
    fs.mkdirSync(path.join(project, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(home, '.opencode'));
    expect(opencodeProjectConfig(path.join(project, 'sub'), home)).toBeUndefined();
    fs.writeFileSync(path.join(project, 'opencode.jsonc'), '{}');
    expect(opencodeProjectConfig(path.join(project, 'sub'), home)).toBe(path.join(project, 'opencode.jsonc'));
  });

  it('a loaded policy that would win over "everything asks"', () => {
    const doc = (action: string, effect: string) => [{ type: 'document', info: { policies: [{ action, resource: '*', effect }] } }];
    expect(overridesPolicy(doc('experimental.tool.auto', 'deny'))).toBe(false);
    expect(overridesPolicy(doc('provider.use', 'allow'))).toBe(false);
    for (const action of ['experimental.tool.auto', 'experimental.*', '*']) expect(overridesPolicy(doc(action, 'allow'))).toBe(true);
  });
});

type Rule = { action: string; resource: string; effect: string };
const rule = (action: string, effect: string, resource = '*'): Rule => ({ action, resource, effect });
/** Built-in rules as OpenCode 2.7 lays them out: build allows everything, plan may not edit. */
const BUILTIN: Record<string, Rule[]> = { build: [rule('*', 'allow')], plan: [rule('*', 'allow'), rule('edit', 'deny'), rule('edit', 'allow', 'plans/*')] };

/**
 * A server that records replies and lets the test push events. It reads the config content it was started with as OpenCode
 * does (built-in rules, then every document's, then the per-agent ones); `ignores` plays a version that drops a key.
 */
function fakeServer(input: Record<string, unknown> = { command: 'ls junk' }, config: unknown[] = [], ignores?: 'policies' | 'permissions' | 'agents') {
  const interrupts: string[] = [];
  let content: { policies?: unknown; permissions?: Rule[]; agents?: Record<string, { permissions: Rule[] }> } = {};
  const start = (env: Record<string, string>) => {
    content = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}') as typeof content;
    if (ignores) delete content[ignores];
  };
  const agents = () =>
    Object.entries(BUILTIN).map(([id, rules]) => ({ id, permissions: [...rules, ...(content.permissions ?? []), ...(content.agents?.[id]?.permissions ?? [])] }));
  const replies: Array<{ route: string; body: unknown }> = [];
  let emit: (e: unknown) => void = () => {};
  let closed = false;
  const server: OpencodeServer = {
    url: 'http://127.0.0.1:1',
    password: 'segredo',
    alive: () => !closed,
    close: async () => void (closed = true),
    async api(method, route, body) {
      if (route.endsWith('/interrupt')) return void interrupts.push(route);
      if (method === 'POST') return void replies.push({ route, body });
      if (route.startsWith('/api/config')) return [...config, { type: 'document', info: content }];
      if (route.startsWith('/api/agent')) return { data: agents() };
      if (route.includes('/message/')) return { data: { content: [{ id: 'call_1', state: { input } }] } };
      return { data: [] };
    },
    events: (onEvent, signal) =>
      new Promise<void>((resolve) => {
        emit = onEvent;
        signal.addEventListener('abort', () => resolve(), { once: true });
        onEvent({ type: 'server.connected' });
      }),
  };
  return {
    server,
    start,
    replies,
    interrupts,
    agents,
    push: (type: string, data: unknown) => emit({ type, data }),
    closed: () => closed,
    reopen: () => void (closed = false),
  };
}

function fakeHost(decision: 'allow' | 'deny' | 'ask' | 'hold' = 'allow') {
  const calls: Array<[string, HookToolPayload | unknown]> = [];
  const host: OpencodeHost = {
    preToolUse: (_id, payload, signal) => {
      calls.push(['pre', payload]);
      if (decision !== 'hold') return Promise.resolve({ decision });
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ decision: 'ask' }), { once: true }));
    },
    postToolUse: (_id, p) => void calls.push(['post', p]),
    postToolUseFailure: (_id, p) => void calls.push(['fail', p]),
    stop: (_id, p) => void calls.push(['stop', p]),
    tripped: (_id, tool) => void calls.push(['trip', tool]),
  };
  return { host, calls };
}

async function session(o: { on?: boolean; server?: ReturnType<typeof fakeServer>; host?: ReturnType<typeof fakeHost>; files?: string[] } = {}) {
  const home = folder();
  const projectRoot = path.join(home, 'proj');
  fs.mkdirSync(projectRoot);
  for (const f of o.files ?? []) fs.writeFileSync(path.join(projectRoot, f), '{}');
  const fake = o.server ?? fakeServer();
  const host = o.host ?? fakeHost();
  const spawned: Array<{ args: string[]; env: Record<string, string> }> = [];
  let exit: (e: { exitCode: number }) => void = () => {};
  const startServer = vi.fn(async (o: { env: Record<string, string> }) => {
    fake.start(o.env);
    fake.reopen();
    return fake.server;
  });
  const factory = createPtyFactory(
    [{ ...opencodePreset, opencode: { enabled: () => o.on !== false, host: () => host.host, startServer, home, settleMs: 1 } } as OpencodePreset],
    {
      resolveExecutable: async () => '/usr/bin/opencode',
      baseEnv: { PATH: '/bin', OPENCODE_PASSWORD: 'do-usuario' },
      reapSession: async () => {},
      killTree: async () => exit({ exitCode: 0 }),
      readyTimeoutMs: 1,
      spawnPty: (_file, args, opts) => {
        spawned.push({ args, env: opts.env });
        const pty: PtyLike = {
          pid: 4242,
          onData: () => ({ dispose() {} }),
          onExit: (cb) => {
            exit = cb;
            return { dispose() {} };
          },
          write() {},
          resize() {},
          kill() {},
        };
        return pty;
      },
    },
  );
  const info = { id: 'j1', preset: 'opencode', kind: 'pty', projectRoot, title: 't', initialPrompt: 'oi "você"' } as unknown as SessionInfo;
  const adapter = factory.create(info);
  const output: string[] = [];
  adapter.onEvent((e: SessionEvent) => e.type === 'output' && output.push(e.text));
  return { adapter, fake, host, spawned, startServer, output };
}

describe('the ask rules', () => {
  const effective = (agent: Rule[], action: string, resource = 'x') =>
    agent.findLast((r) => (r.action === '*' || r.action === action) && (r.resource === '*' || resource.startsWith(r.resource.replace('*', ''))))?.effect;

  it('every agent asks for what it was allowed, and keeps what it was denied', () => {
    const before = Object.entries(BUILTIN).map(([id, permissions]) => ({ id, permissions }));
    const config = askingConfig(before)!;
    expect(config.permissions).toEqual([rule('*', 'ask')]);
    const plan = [...BUILTIN.plan!, ...config.permissions, ...config.agents.plan!.permissions];
    expect(effective(plan, 'shell')).toBe('ask');
    expect(effective(plan, 'edit', 'src/a')).toBe('deny');
    expect(effective(plan, 'edit', 'plans/a')).toBe('ask');
  });

  it('are not asked for with an unreadable list of agents', () => {
    for (const bad of [[], [{ id: 'build' }], [{ id: 'build', permissions: [{ action: 'x' }] }], 'nope']) expect(askingConfig(bad)).toBeUndefined();
  });

  it('are verified in each agent: our block is there, nothing allows after it, no denial is lost', () => {
    const block = [rule('*', 'ask'), rule('edit', 'deny')];
    const ours = { build: { permissions: block } };
    const build = (...permissions: Rule[]) => [{ id: 'build', permissions }];
    expect(asksEverything(build(rule('*', 'allow'), rule('*', 'ask'), ...block, rule('browser', 'deny')), ours)).toBe(true);
    expect(asksEverything(build(...block, rule('shell', 'allow')), ours)).toBe(false);
    expect(asksEverything(build(rule('*', 'allow'), rule('*', 'ask')), ours)).toBe(false);
    expect(asksEverything(build(rule('shell', 'deny'), ...block), ours)).toBe(false);
    expect(asksEverything([{ id: 'other', permissions: block }], ours)).toBe(false);
    expect(asksEverything([], ours)).toBe(false);
  });
});

describe('an OpenCode session', () => {
  it('with the mission approval off: plain OpenCode, no server of ours', async () => {
    const t = await session({ on: false });
    await t.adapter.start();
    expect(t.startServer).not.toHaveBeenCalled();
    expect(t.spawned[0]!.args).toEqual(['--prompt=oi "você"']);
    expect(t.spawned[0]!.env.OPENCODE_PASSWORD).toBeUndefined();
    await t.adapter.stop('fim');
  });

  it('on: its own server, the password only in the environment, everything asks, project config off', async () => {
    const t = await session();
    await t.adapter.start();
    expect(t.spawned[0]!.args).toEqual(['--server=http://127.0.0.1:1', '--prompt=oi "você"']);
    expect(t.spawned[0]!.env.OPENCODE_PASSWORD).toBe('segredo');
    // the first server only tells what each agent may do; the session's one asks for all of it
    expect(t.startServer).toHaveBeenCalledTimes(2);
    const env = t.startServer.mock.calls[1]![0].env;
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).policies).toContainEqual({ action: 'experimental.tool.auto', resource: '*', effect: 'deny' });
    await t.adapter.stop('fim');
    expect(t.fake.closed()).toBe(true);
  });

  it.each([
    ['the project has its own configuration', { files: ['opencode.json'] }],
    ['the loaded configuration overrides the policy', { server: fakeServer({}, [{ type: 'document', info: { policies: [{ action: '*', resource: '*', effect: 'allow' }] } }]) }],
  ])('opens plain, and says so, when %s', async (_name, opts) => {
    const t = await session(opts);
    await t.adapter.start();
    expect(t.spawned[0]!.args).toEqual(['--prompt=oi "você"']);
    expect(t.output.join()).toContain('sem aprovação por missão');
    await t.adapter.stop('fim');
  });

  it.each([
    ['allow', 'once'],
    ['deny', 'reject'],
  ] as const)('%s is answered with %s, never "always"', async (decision, sent) => {
    const t = await session({ host: fakeHost(decision) });
    await t.adapter.start();
    t.fake.push('session.created', { sessionID: SES });
    t.fake.push('permission.asked', request());
    await vi.waitFor(() => expect(t.fake.replies).toHaveLength(1));
    expect(t.fake.replies[0]).toMatchObject({ route: `/api/session/${SES}/permission/per_1/reply`, body: { decision: sent } });
    expect(t.host.calls[0]).toMatchObject(['pre', { tool_name: 'Bash', tool_use_id: 'per_1', session_id: SES }]);
    expect((t.adapter as { resumeState(): string | undefined }).resumeState()).toBeUndefined();
    await t.adapter.stop('fim');
  });

  it('"ask" is not answered; the terminal’s answer then ends the ask', async () => {
    const t = await session({ host: fakeHost('ask') });
    await t.adapter.start();
    t.fake.push('permission.asked', request());
    await vi.waitFor(() => expect(t.host.calls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(t.fake.replies).toEqual([]);
    t.fake.push('permission.replied', { sessionID: SES, requestID: 'per_1', reply: 'once' });
    await vi.waitFor(() => expect(t.host.calls[1]?.[0]).toBe('post'));
    await t.adapter.stop('fim');
  });

  it('answered in the terminal while the card is up: the card is cancelled and nothing is sent', async () => {
    const t = await session({ host: fakeHost('hold') });
    await t.adapter.start();
    t.fake.push('permission.asked', request());
    await vi.waitFor(() => expect(t.host.calls).toHaveLength(1));
    t.fake.push('permission.replied', { sessionID: SES, requestID: 'per_1', reply: 'reject' });
    await vi.waitFor(() => expect(t.host.calls[1]?.[0]).toBe('fail'));
    expect(t.fake.replies).toEqual([]);
    await t.adapter.stop('fim');
  });

  it('a request whose command cannot be read is left to the terminal', async () => {
    const t = await session({ server: fakeServer({}) });
    await t.adapter.start();
    t.fake.push('permission.asked', request());
    await new Promise((r) => setTimeout(r, 30));
    expect(t.host.calls).toEqual([]);
    expect(t.fake.replies).toEqual([]);
    await t.adapter.stop('fim');
  });

  it('waits for the agents, which OpenCode loads after the first request', async () => {
    const fake = fakeServer();
    const api = fake.server.api;
    let reads = 0;
    fake.server.api = async (method, route, body) => (route.startsWith('/api/agent') && reads++ < 3 ? { data: [] } : api(method, route, body));
    const t = await session({ server: fake });
    await t.adapter.start();
    expect(t.spawned[0]!.args[0]).toMatch(/^--server=/);
    await t.adapter.stop('fim');
  });

  it.each(['policies', 'permissions', 'agents'] as const)('opens plain when the server drops the %s it was given', async (key) => {
    const t = await session({ server: fakeServer({}, [], key) });
    await t.adapter.start();
    expect(t.spawned[0]!.args).toEqual(['--prompt=oi "você"']);
    expect(t.output.join()).toContain('sem aprovação por missão');
    await t.adapter.stop('fim');
  });

  const call = (t: Awaited<ReturnType<typeof session>>, name: string, over: Record<string, unknown> = {}) => {
    const base = { sessionID: SES, id: 'call_1', assistantMessageID: 'msg_1' };
    t.fake.push('session.tool.input.started', { ...base, name });
    t.fake.push('session.tool.called', { ...base, input: {}, executed: false, ...over });
  };
  const done = { sessionID: SES, id: 'call_1', assistantMessageID: 'msg_1', executed: false };

  it.each([
    ['running', 'session.tool.progress', { ...done, metadata: { shellID: 'sh_1' } }],
    ['finished', 'session.tool.success', done],
  ])('tripwire: a tool %s without having asked interrupts the session and stops the Jarbas answering', async (_w, type, data) => {
    const t = await session();
    await t.adapter.start();
    call(t, 'shell');
    t.fake.push(type, data);
    await vi.waitFor(() => expect(t.fake.interrupts).toContain(`/api/session/${SES}/interrupt`));
    expect(t.host.calls.filter((c) => c[0] === 'trip')).toEqual([['trip', 'shell']]);
    expect(t.output.join()).toContain('sem pedir permissão');
    t.fake.push('permission.asked', request({ id: 'per_9' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(t.fake.replies).toEqual([]);
    await t.adapter.stop('fim');
  });

  it('tripwire: every further tool that runs without asking is interrupted too, told once', async () => {
    const t = await session();
    await t.adapter.start();
    call(t, 'shell');
    t.fake.push('session.tool.success', done);
    t.fake.push('session.tool.input.started', { sessionID: SES, id: 'call_2', assistantMessageID: 'msg_1', name: 'write' });
    t.fake.push('session.tool.success', { ...done, id: 'call_2' });
    await vi.waitFor(() => expect(t.fake.interrupts).toHaveLength(2));
    expect(t.host.calls.filter((c) => c[0] === 'trip')).toHaveLength(1);
    expect(t.output.filter((line) => line.includes('sem pedir permissão'))).toHaveLength(1);
    await t.adapter.stop('fim');
  });

  it('tripwire: a shell line with nothing to ask about is quiet, a command is not', async () => {
    for (const [command, trips] of [['cd src', 0], ['$a = 1', 0], ['cd src; del x', 1], ['$a = $(del x)', 1]] as const) {
      const t = await session();
      await t.adapter.start();
      call(t, 'shell', { input: { command } });
      t.fake.push('session.tool.success', done);
      await new Promise((r) => setTimeout(r, 30));
      expect([command, t.fake.interrupts.length]).toEqual([command, trips]);
      await t.adapter.stop('fim');
    }
  });

  it.each([
    ['a tool that asked', 'shell', true],
    ['a tool that never asks', 'execute', false],
  ])('tripwire: quiet for %s', async (_w, name, asks) => {
    const t = await session();
    await t.adapter.start();
    call(t, name);
    if (asks) t.fake.push('permission.asked', request());
    t.fake.push('session.tool.success', done);
    await new Promise((r) => setTimeout(r, 30));
    expect(t.fake.interrupts).toEqual([]);
    await t.adapter.stop('fim');
  });

  it('resumes by a well-formed id only', async () => {
    const t = await session();
    await t.adapter.resume!(SES);
    expect(t.spawned[0]!.args).toEqual(['--server=http://127.0.0.1:1', `--session=${SES}`]);
    expect((t.adapter as { resumeState(): string | undefined }).resumeState()).toBe(SES);
    await t.adapter.stop('fim');
    const bad = await session();
    await expect(bad.adapter.resume!('--auto')).rejects.toThrow('inválido');
    expect(bad.fake.closed()).toBe(true);
  });

  it('a version the probe refused never opens', async () => {
    const factory = createPtyFactory([{ ...opencodePreset, unavailable: 'versão 1' } as OpencodePreset]);
    expect(await factory.preflight!({ preset: 'opencode' } as SessionInfo)).toBe('versão 1');
  });
});
