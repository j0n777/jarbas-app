import type { AutonomyLevel, SessionSpec } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import { type BrainContext, BrainPolicy, type BrainTaskPort, executeTool, type ToolDeps } from '../src/index';
import { DISPLAY_ROOT, fakeContext, REAL_ROOT, session } from './fake-context';

function setup(level: AutonomyLevel, over: Partial<ToolDeps> = {}) {
  const { ctx: base, state } = fakeContext();
  const ctx: BrainContext = { ...base, autonomy: () => level, rules: () => ({ allowCommands: [] }), protectedPaths: () => [], taskOpen: () => true };
  state.sessions.push(session('sh', { preset: 'shell', projectRoot: REAL_ROOT }));
  const order: string[] = [];
  let n = 0;
  const deps: ToolDeps = {
    policy: new BrainPolicy(ctx),
    manager: {
      list: () => state.sessions,
      readSession: () => ({ status: 'running', title: 't', preset: 'shell', projectRoot: REAL_ROOT, output: '' }),
      spawn: vi.fn(async (spec: SessionSpec) => {
        const info = session(`new${++n}`, { ...spec });
        state.sessions.push(info);
        return info;
      }),
      send: vi.fn(async () => {
        order.push('send');
      }),
      stop: vi.fn(async () => {}),
    },
    notify: vi.fn(),
    requestConfirmation: vi.fn(async () => true),
    onGrant: vi.fn(() => {
      order.push('grant');
    }),
    ...over,
  };
  return { deps, order, state };
}

describe('executeTool — autonomy', () => {
  it('a grant is reported before acting, never with a confirmation', async () => {
    const { deps, order } = setup('autonomo_total');
    const r = await executeTool('send_to_session', { sessionId: 'sh', text: 'ls -la' }, deps);
    expect(r.isError).toBeUndefined();
    expect(order).toEqual(['grant', 'send']);
    expect(r).not.toHaveProperty('grantUnaudited');
    expect(deps.onGrant).toHaveBeenCalledWith(
      { level: 'autonomo_total', rule: 'autonomy:autonomo_total', verdict: 'safe' },
      { type: 'send_to_session', sessionId: 'sh', text: 'ls -la' },
    );
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });

  it('a grant that cannot be recorded falls back to "perguntar": the user is asked, and a no stops the action', async () => {
    const { deps } = setup('autonomo_total', {
      onGrant: () => {
        throw new Error('auditoria indisponível');
      },
      requestConfirmation: vi.fn(async () => false),
    });
    const r = await executeTool('send_to_session', { sessionId: 'sh', text: 'ls' }, deps);
    expect(r.refusal?.code).toBe('user_declined');
    expect(deps.requestConfirmation).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.requestConfirmation).mock.calls[0]![0]).toContain('Jarbas quer enviar');
    expect(deps.manager.send).not.toHaveBeenCalled();
  });

  it('a grant that cannot be recorded, then confirmed by the user, runs (the confirmation replaces the audit of the level)', async () => {
    const { deps } = setup('autonomo_total', {
      onGrant: () => {
        throw new Error('auditoria indisponível');
      },
    });
    const r = await executeTool('stop_session', { sessionId: 'sh' }, deps);
    expect(r.isError).toBeUndefined();
    // a trace for the host: the level's grant was not audited and the user was asked instead
    expect(r.grantUnaudited).toBe(true);
    expect(deps.requestConfirmation).toHaveBeenCalledTimes(1);
    expect(deps.manager.stop).toHaveBeenCalledTimes(1);
  });

  it('a host without onGrant never gets a grant: every level-freed action is asked as in "perguntar"', async () => {
    const { deps } = setup('autonomo_total', { requestConfirmation: vi.fn(async () => false) });
    const { onGrant: _dropped, ...withoutHook } = deps;
    const r = await executeTool('send_to_session', { sessionId: 'sh', text: 'ls' }, withoutHook as ToolDeps);
    expect(r.refusal?.code).toBe('user_declined');
    expect(deps.requestConfirmation).toHaveBeenCalledTimes(1);
    expect(deps.manager.send).not.toHaveBeenCalled();
  });

  it('a destructive line asks with the risk as the third argument, and no grant', async () => {
    const { deps } = setup('autonomo_total');
    await executeTool('send_to_session', { sessionId: 'sh', text: 'rm -rf x' }, deps);
    expect(deps.requestConfirmation).toHaveBeenCalledTimes(1);
    const [, , risk] = vi.mocked(deps.requestConfirmation).mock.calls[0]!;
    expect(risk).toMatchObject({ kind: 'destructive', reasons: [expect.stringContaining('(rm)')] });
    expect(deps.onGrant).not.toHaveBeenCalled();
  });

  it('"modo planejar" is a refusal with its code, for spawn, send and stop alike', async () => {
    const { deps } = setup('planejar');
    for (const [name, args] of [
      ['send_to_session', { sessionId: 'sh', text: 'ls' }],
      ['stop_session', { sessionId: 'sh' }],
      ['spawn_session', { projectRoot: DISPLAY_ROOT, preset: 'shell', title: 't' }],
    ] as const) {
      const r = await executeTool(name, args, deps);
      expect(r.refusal?.code, name).toBe('autonomy_plan');
      expect(r.content[0]!.text, name).toContain('modo planejar');
    }
    expect(deps.requestConfirmation).not.toHaveBeenCalled();
  });
});

describe('executeTool — task refusals and links (carried from 3M-2)', () => {
  const tasks = (over: Partial<BrainTaskPort> = {}): BrainTaskPort => ({
    create: () => ({ ok: true, id: 7 }),
    update: () => ({ ok: false, reason: 'a tarefa T9 não existe', code: 'unknown_task' }),
    link: () => ({ ok: false, reason: 'a tarefa T7 está arquivada', code: 'archived' }),
    list: () => [],
    get: () => undefined,
    focus: () => ({ ok: true }),
    ...over,
  });

  it("a daemon task refusal carries the TaskRepo code (for the host's audit), never shown to the model", async () => {
    const { deps } = setup('perguntar', { tasks: tasks() });
    const r = await executeTool('atualizar_tarefa', { id: 9, nota: 'x' }, deps);
    expect(r.refusal).toMatchObject({ code: 'task_refused', taskCode: 'unknown_task' });
    expect(r.content[0]!.text).not.toContain('unknown_task');
  });

  it('a spawn whose task link failed reports it for the audit', async () => {
    const { deps } = setup('perguntar', { tasks: tasks() });
    const r = await executeTool('spawn_session', { projectRoot: DISPLAY_ROOT, preset: 'shell', title: 'build', tarefa: 7 }, deps);
    expect(r.linkFailure).toEqual({ taskId: 7, sessionId: 'new1', code: 'archived' });
    expect(r.content[0]!.text).toContain('não foi ligada à tarefa');
  });

  it('a link refused without a code is reported as no_code', async () => {
    const { deps } = setup('perguntar', { tasks: tasks({ link: () => ({ ok: false, reason: 'falhou' }) }) });
    const r = await executeTool('spawn_session', { projectRoot: DISPLAY_ROOT, preset: 'shell', title: 'build', tarefa: 7 }, deps);
    expect(r.linkFailure).toEqual({ taskId: 7, sessionId: 'new1', code: 'no_code' });
  });

  it('a spawn with a task but no task port says so and reports it', async () => {
    const { deps } = setup('perguntar');
    const r = await executeTool('spawn_session', { projectRoot: DISPLAY_ROOT, preset: 'shell', title: 'build', tarefa: 7 }, deps);
    expect(r.content[0]!.text).toBe('sessão criada: id new1 (status: running); não foi ligada à tarefa: tarefas indisponíveis');
    expect(r.linkFailure).toEqual({ taskId: 7, sessionId: 'new1', code: 'tasks_unavailable' });
  });
});
