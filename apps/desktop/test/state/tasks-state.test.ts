import type { Task } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import type { MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';
import { initialState, reduce, reduceWithEffects } from '../../src/renderer/state/reducers';
import { Store } from '../../src/renderer/state/store';
import type { UiState } from '../../src/renderer/state/types';
import { LONG_RPC_MS, type Rpc } from '../../src/renderer/rpc';
import { taskActions } from '../../src/renderer/tasks/actions';
import { openTasks, projectLabel, staleTasks, taskCounts, taskWaiting } from '../../src/renderer/tasks/model';

const DAY = 86_400_000;
const task = (id: number, over: Partial<Task> = {}): Task => ({
  id, title: `T ${id}`, projectRoot: null, cwd: null, branch: null, status: 'a_fazer', summary: '', card: null,
  createdAt: 1, updatedAt: 1, startedAt: null, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: id, sessionIds: [], ...over,
});
const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg }) as MainToRenderer;
const open: UiState = { ...initialState, conn: 'open' };

describe('tasks in the renderer state', () => {
  it('a (re)connection also lists the tasks', () => {
    const { effects } = reduceWithEffects({ ...initialState, conn: 'connecting' }, { type: 'conn', state: 'open' });
    expect(effects.map((e) => e.type)).toContain('list_tasks');
  });

  it('a loaded list is sanitized, without archived tasks, most recent activity first', () => {
    const s = reduce(open, {
      type: 'ui:tasks_loaded',
      tasks: [task(1, { title: 'a\u202eb\u001b[2J', summary: 'x\ny' }), task(3, { archivedAt: 9 }), task(2, { branch: 'ma\u0007in' })],
    });
    expect(s.tasksLoaded).toBe(true);
    expect(s.tasks.map((t) => [t.id, t.title, t.summary, t.branch])).toEqual([
      [2, 'T 2', '', 'main'],
      [1, 'ab', 'x y', null],
    ]);
  });

  it('task_update upserts (re-sorted), drops archived ones and deletions', () => {
    let s = reduce(open, { type: 'ui:tasks_loaded', tasks: [task(1), task(2)] });
    s = reduce(s, push({ type: 'task_update', change: { kind: 'upsert', task: task(1, { title: 'novo', lastActivityAt: 99 }) } }));
    expect(s.tasks.map((t) => [t.id, t.title])).toEqual([
      [1, 'novo'],
      [2, 'T 2'],
    ]);
    s = reduce(s, push({ type: 'task_update', change: { kind: 'upsert', task: task(3, { lastActivityAt: 50 }) } }));
    expect(s.tasks.map((t) => t.id)).toEqual([1, 3, 2]);
    s = reduce(s, push({ type: 'task_update', change: { kind: 'upsert', task: task(1, { archivedAt: 100 }) } }));
    expect(s.tasks.map((t) => t.id)).toEqual([3, 2]);
    s = reduce(s, push({ type: 'task_update', change: { kind: 'deleted', id: 3 } }));
    expect(s.tasks.map((t) => t.id)).toEqual([2]);
  });

  it('the task dialog can open on a task', () => {
    expect(reduce(open, { type: 'ui:open_dialog', kind: 'tasks', taskId: 7 }).dialog).toEqual({ kind: 'tasks', taskId: 7 });
  });

  it('the store parses the list_tasks answer', () => {
    const sent: RendererToMainInput[] = [];
    const store = new Store((m) => void sent.push(m));
    store.handle({ type: 'conn', state: 'open' });
    const req = sent.find((x) => x.type === 'request' && x.req.type === 'list_tasks');
    if (!req || req.type !== 'request') throw new Error('no list_tasks request');
    store.handle({ type: 'response', id: req.id, ok: true, result: [task(1)] });
    expect(store.getState().tasks.map((t) => t.id)).toEqual([1]);
  });
});

describe('task model', () => {
  const base = (over: Partial<UiState> = {}): UiState => ({ ...open, ...over });
  const sess = (id: string, askingUser: boolean) =>
    ({ id, nodeId: 'n', kind: 'pty', preset: 'shell', projectRoot: '/p', title: id, role: 'worker', status: askingUser ? 'waiting_user' : 'running', createdAt: 1, updatedAt: 1, askingUser }) as never;

  it('"aguardando você" is derived from the sessions, Claude asks and live Jarbas requests', () => {
    const t = task(1, { sessionIds: ['s1'] });
    expect(taskWaiting(t, base({ sessions: { s1: sess('s1', false) } }), 0)).toBe(false);
    expect(taskWaiting(t, base({ sessions: { s1: sess('s1', true) } }), 0)).toBe(true);
    expect(taskWaiting(t, base({ claudeAsks: [{ requestId: 'r', sessionId: 's1', tool: 'Bash', at: 1 }] }), 0)).toBe(true);
    const approval = { id: 'a', action: 'send_to_session' as const, sessionId: 's1', summary: 'x', createdAt: 1, expiresAt: 10 };
    expect(taskWaiting(t, base({ approvals: [approval] }), 5)).toBe(true);
    expect(taskWaiting(t, base({ approvals: [approval] }), 11)).toBe(false);
  });

  it('counts open tasks and the waiting ones; closed ones are not open', () => {
    const s = base({
      tasks: [task(1, { sessionIds: ['s1'] }), task(2, { status: 'concluida' }), task(3, { status: 'em_espera' })],
      sessions: { s1: sess('s1', true) },
    });
    expect(openTasks(s.tasks).map((t) => t.id)).toEqual([1, 3]);
    expect(taskCounts(s, 0)).toEqual({ open: 2, waiting: 1 });
  });

  it('stale: em_andamento without activity for 14 days (the island archives it on its own)', () => {
    const now = 20 * DAY;
    const tasks = [task(1, { status: 'em_andamento', lastActivityAt: now - 14 * DAY }), task(2, { status: 'em_andamento', lastActivityAt: now - DAY }), task(3, { lastActivityAt: 0 })];
    expect(staleTasks(tasks, now).map((t) => t.id)).toEqual([1]);
  });

  it('project · branch label', () => {
    const projects = [{ root: 'c:\\p', displayRoot: 'C:\\p', realRoot: 'C:\\p', name: 'jarbas', createdAt: 1 }];
    expect(projectLabel(task(1, { projectRoot: 'c:\\p', branch: 'main' }), projects)).toBe('jarbas · main');
    expect(projectLabel(task(1, { branch: 'main' }), projects)).toBe('main');
    expect(projectLabel(task(1), projects)).toBeUndefined();
  });
});

describe('task actions', () => {
  const fakeRpc = (result: unknown) => {
    const calls: [unknown, number | undefined][] = [];
    const rpc: Rpc = {
      request: async (req, timeoutMs) => {
        calls.push([req, timeoutMs]);
        return result;
      },
      pickFolder: async () => undefined,
      dispose: () => undefined,
    };
    return { rpc, calls };
  };

  it('the export waits LONG_RPC_MS and hands back files, skipped and failed', async () => {
    const { rpc, calls } = fakeRpc({ dir: '/cofre/Jarbas', files: 4, skipped: 1, failed: 2 });
    const windows = [{ sessionId: 's', x: 0, y: 0, w: 720, h: 420 }];
    expect(await taskActions(rpc).exportObsidian('/cofre', windows)).toEqual({ dir: '/cofre/Jarbas', files: 4, skipped: 1, failed: 2 });
    expect(calls).toEqual([[{ type: 'export_obsidian', folder: '/cofre', windows }, LONG_RPC_MS]]);
  });

  it('task answers are validated (a malformed one rejects)', async () => {
    await expect(taskActions(fakeRpc(task(1)).rpc).setStatus(1, 'concluida')).resolves.toEqual(task(1));
    await expect(taskActions(fakeRpc({ id: 'x' }).rpc).setStatus(1, 'concluida')).rejects.toThrow();
  });
});
