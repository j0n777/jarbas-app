// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Task } from '@jarbas/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Island, type IslandProps } from '../../src/renderer/island/Island';
import { initialState } from '../../src/renderer/state/reducers';
import type { SessionView, UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const DAY = 86_400_000;
const NOW = 100 * DAY;
const task = (id: number, over: Partial<Task> = {}): Task => ({
  id, title: `Tarefa ${id}`, projectRoot: null, cwd: null, branch: null, status: 'em_andamento', summary: '', card: null,
  createdAt: 1, updatedAt: 1, startedAt: 1, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: NOW - id, sessionIds: [], ...over,
});
const waitingSession: SessionView = {
  id: 's1', nodeId: 'n', role: 'worker', status: 'waiting_user', createdAt: 1, updatedAt: 1, kind: 'pty', preset: 'shell', projectRoot: 'C:\\p',
  title: 'shell', askingUser: true,
};

function setup(state: Partial<UiState>, over: Partial<IslandProps> = {}) {
  const props: IslandProps = {
    state: { ...initialState, conn: 'open', ...state },
    minimized: [],
    onFocusSession: vi.fn(),
    confirm: vi.fn(() => Promise.resolve(true)),
    resolveProposal: vi.fn(() => Promise.resolve(true)),
    openDialog: vi.fn(),
    onFocusTask: vi.fn(),
    archiveTask: vi.fn(() => Promise.resolve(true)),
    clock: () => NOW,
    trustedOnly: false,
    ...over,
  };
  const r = render(<Island {...props} />);
  const island = r.container.querySelector('[data-ui="island"]') as HTMLElement;
  const expand = () => act(() => void fireEvent.mouseEnter(island));
  return { ...r, props, island, expand };
}

describe('Island — tasks', () => {
  it('compact: "● N tarefas · M aguardando" over the open tasks; it opens the Tarefas dialog', () => {
    const t = setup({
      tasks: [task(1, { sessionIds: ['s1'] }), task(2, { status: 'a_fazer' }), task(3, { status: 'concluida' })],
      sessions: { s1: waitingSession },
    });
    const pill = screen.getByRole('button', { name: 'Tarefas: 2 abertas, 1 aguardando você' });
    expect(pill.textContent).toBe('● 2 tarefas · 1 aguardando');
    fireEvent.click(pill);
    expect(t.props.openDialog).toHaveBeenCalledWith('tasks');
  });

  it('compact: no task pill without open tasks; singular for one', () => {
    setup({ tasks: [task(3, { status: 'cancelada' })] });
    expect(screen.queryByRole('button', { name: /^Tarefas:/ })).toBeNull();
    cleanup();
    setup({ tasks: [task(1)] });
    expect(screen.getByRole('button', { name: /^Tarefas:/ }).textContent).toBe('● 1 tarefa · 0 aguardando');
  });

  it('expanded: the open tasks (status, waiting badge); a click focuses its frame', () => {
    const t = setup({ tasks: [task(1, { sessionIds: ['s1'] }), task(2, { status: 'a_fazer', branch: 'main' })], sessions: { s1: waitingSession } });
    t.expand();
    fireEvent.click(screen.getByRole('tab', { name: 'Tarefas' }));
    const list = screen.getByRole('region', { name: 'Tarefas' });
    expect(list.textContent).toContain('Tarefa 1em andamentoaguardando você');
    expect(list.textContent).toContain('Tarefa 2a fazermain');
    fireEvent.click(screen.getByRole('button', { name: 'Tarefa Tarefa 2, a fazer' }));
    expect(t.props.onFocusTask).toHaveBeenCalledWith(2);
  });

  const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

  it('a task in progress without activity for 14 days is archived on its own, with a notice and no question', async () => {
    const t = setup({ tasks: [task(1, { lastActivityAt: NOW - 15 * DAY }), task(2, { lastActivityAt: NOW - 9 * DAY }), task(3, { status: 'a_fazer', lastActivityAt: NOW - 30 * DAY })] });
    await flush();
    expect(t.props.archiveTask).toHaveBeenCalledTimes(1);
    expect(t.props.archiveTask).toHaveBeenCalledWith(1);
    t.expand();
    const region = screen.getByRole('region', { name: 'Tarefas arquivadas sozinhas' });
    expect(region.textContent).toContain('Arquivei “Tarefa 1” (parada há 15 dias)');
    expect(region.textContent).not.toContain('Tarefa 2');
    // no question and no suggestion for the 9-day-old one
    expect(screen.queryByRole('region', { name: 'Tarefas paradas' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Arquivar / })).toBeNull();
  });

  it('it tries each stale task once per run, even across re-renders', async () => {
    const t = setup({ tasks: [task(1, { lastActivityAt: NOW - 20 * DAY })] });
    await flush();
    t.rerender(<Island {...t.props} state={{ ...t.props.state, tasks: [task(1, { lastActivityAt: NOW - 20 * DAY, updatedAt: 5 })] }} />);
    await flush();
    expect(t.props.archiveTask).toHaveBeenCalledTimes(1);
  });

  it('"Desfazer" (one real click) unarchives the task and the notice goes away', async () => {
    const unarchiveTask = vi.fn(() => Promise.resolve(true));
    const t = setup({ tasks: [task(1, { lastActivityAt: NOW - 15 * DAY })] }, { unarchiveTask });
    await flush();
    t.expand();
    fireEvent.click(screen.getByRole('button', { name: 'Desfazer: Tarefa 1' })); // keyboard "click"
    expect(unarchiveTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Desfazer: Tarefa 1' }), { detail: 1 });
    await flush();
    expect(unarchiveTask).toHaveBeenCalledWith(1);
    expect(screen.queryByRole('region', { name: 'Tarefas arquivadas sozinhas' })).toBeNull();
  });

  it('a failed archive shows no notice (the task just stays listed)', async () => {
    const t = setup({ tasks: [task(1, { lastActivityAt: NOW - 15 * DAY })] }, { archiveTask: vi.fn(() => Promise.reject(new Error('a tarefa T1 não existe'))) });
    await flush();
    t.expand();
    expect(screen.queryByRole('region', { name: 'Tarefas arquivadas sozinhas' })).toBeNull();
  });

  it('the Menu includes "Tarefas"', () => {
    const t = setup({});
    t.expand();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Tarefas' }));
    expect(t.props.openDialog).toHaveBeenCalledWith('tasks');
  });
});
