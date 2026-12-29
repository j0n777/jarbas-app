// @vitest-environment jsdom
import { TASK_NOTE_MAX, type Task, type TaskDetail } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWindowGeometry } from '../../src/renderer/canvas/geometry';
import { TasksDialog } from '../../src/renderer/dialogs/Tasks';
import { undoDeletes } from '../../src/renderer/undo/undo-delete';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';
import type { TaskActions } from '../../src/renderer/tasks/actions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  undoDeletes.reset();
  cleanup();
  vi.useRealTimers();
});
/** A macrotask: every promise chain the dialog started (pick → export → notice) settles. */
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const task = (id: number, over: Partial<Task> = {}): Task => ({
  id, title: `Tarefa ${id}`, projectRoot: null, cwd: null, branch: null, status: 'a_fazer', summary: '', card: null,
  createdAt: 1, updatedAt: 1, startedAt: null, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: 1, sessionIds: [], ...over,
});
const detail = (t: Task): TaskDetail => ({ task: t, notes: [{ id: 1, taskId: t.id, ts: 1, author: 'jarbas', text: 'achei a causa' }] });
const project = { root: 'c:\\p', displayRoot: 'C:\\p', realRoot: 'C:\\p', name: 'jarbas', createdAt: 1 };

function actions(over: Partial<TaskActions> = {}): TaskActions {
  return {
    list: vi.fn(() => Promise.resolve([task(9, { archivedAt: 5, title: 'Velha' })])),
    get: vi.fn((id: number) => Promise.resolve(detail(task(id, { summary: 'falta o teste', card: { objetivo: 'login ok', decisoes: '', progresso: '', proximos_passos: '' }, sessionIds: ['s1'] })))),
    create: vi.fn((title: string) => Promise.resolve(task(5, { title }))),
    rename: vi.fn((id: number, title: string) => Promise.resolve(task(id, { title }))),
    setStatus: vi.fn((id: number) => Promise.resolve(task(id))),
    archive: vi.fn((id: number, archived: boolean) => Promise.resolve(task(id, { archivedAt: archived ? 2 : null }))),
    addNote: vi.fn((id: number) => Promise.resolve(task(id))),
    remove: vi.fn(() => Promise.resolve({ notes: 1, sessions: 0 })),
    link: vi.fn(() => Promise.resolve(task(1))),
    unlink: vi.fn(() => Promise.resolve(task(1))),
    exportObsidian: vi.fn(() => Promise.resolve({ dir: 'C:\\cofre\\Jarbas', files: 4, skipped: 0, failed: 0 })),
    ...over,
  } as TaskActions;
}
const st = (over: Partial<UiState> = {}): UiState => ({ ...initialState, conn: 'open', projects: [project], tasks: [task(1), task(2, { status: 'em_andamento' })], ...over });

function setup(over: { state?: UiState; actions?: TaskActions; taskId?: number; pick?: () => Promise<string | undefined>; trustedOnly?: boolean } = {}) {
  const a = over.actions ?? actions();
  const geometry = createWindowGeometry();
  geometry.set(() => ({ s1: { x: 1, y: 2, w: 720, h: 420, z: 1, minimized: false, maximized: false } }));
  const props = { state: over.state ?? st(), actions: a, pickFolder: over.pick ?? (() => Promise.resolve('C:\\cofre')), geometry, onClose: vi.fn(), trustedOnly: over.trustedOnly ?? false, ...(over.taskId !== undefined ? { taskId: over.taskId } : {}) };
  const r = render(<TasksDialog {...props} />);
  return { ...r, a, props };
}

describe('TasksDialog — list', () => {
  it('lists the tasks and creates one (title, optional project)', async () => {
    const { a } = setup();
    // grouped by status: what is in progress comes first
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([expect.stringContaining('Tarefa 2'), expect.stringContaining('Tarefa 1')]);
    fireEvent.change(screen.getByRole('textbox', { name: 'Título da nova tarefa' }), { target: { value: 'Nova' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Projeto' }), { target: { value: 'c:\\p' } });
    fireEvent.click(screen.getByRole('button', { name: 'Criar' }));
    await flush();
    expect(a.create).toHaveBeenCalledWith('Nova', 'c:\\p');
    expect((screen.getByRole('textbox', { name: 'Título da nova tarefa' }) as HTMLInputElement).value).toBe('');
  });

  it('an empty or too long title is not sent (the daemon checks again)', async () => {
    const { a } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Criar' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Título da nova tarefa' }), { target: { value: 'x'.repeat(121) } });
    fireEvent.click(screen.getByRole('button', { name: 'Criar' }));
    await flush();
    expect(a.create).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('120');
  });

  it('"Criar" waits for a title; closed tasks are folded under "Encerradas"; with no task it says how to start', async () => {
    setup();
    expect((screen.getByRole('button', { name: 'Criar' }) as HTMLButtonElement).disabled).toBe(true);
    expect([...document.querySelectorAll('.jwk-group')].map((h) => h.textContent)).toEqual(['Em andamento', 'A fazer']);
    cleanup();
    setup({ state: st({ tasks: [task(3, { status: 'concluida' })] }) });
    expect(screen.getByRole('button', { name: 'Abrir Tarefa 3' }).closest('details')?.querySelector('summary')?.textContent).toBe('Encerradas (1)');
    cleanup();
    setup({ state: st({ tasks: [] }) });
    expect(screen.getByText('Nenhuma tarefa. Escreva a primeira acima.')).toBeTruthy();
  });

  it('shows archived tasks on request and restores one', async () => {
    const { a } = setup();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mostrar arquivadas' }));
    await flush();
    expect(a.list).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: 'Desarquivar Velha' }));
    await flush();
    expect(a.archive).toHaveBeenCalledWith(9, false);
  });

  it('exports to the folder picked in the native dialog, with the window geometry', async () => {
    const { a } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Exportar para o Obsidian…' }));
    await flush();
    expect(a.exportObsidian).toHaveBeenCalledWith('C:\\cofre', [{ sessionId: 's1', x: 1, y: 2, w: 720, h: 420 }]);
    expect(screen.getByRole('status').textContent).toBe('Exportado: 4 arquivos em C:\\cofre\\Jarbas');
  });

  it('a partial export says what was skipped and what failed', async () => {
    setup({ actions: actions({ exportObsidian: vi.fn(() => Promise.resolve({ dir: 'C:\\cofre\\Jarbas', files: 2, skipped: 1, failed: 3 })) }) });
    fireEvent.click(screen.getByRole('button', { name: 'Exportar para o Obsidian…' }));
    await flush();
    expect(screen.getByRole('status').textContent).toBe(
      'Exportado: 2 arquivos em C:\\cofre\\Jarbas. 1 arquivo não foi sobrescrito: já havia lá um arquivo que não é do Jarbas.',
    );
    expect(screen.getByRole('alert').textContent).toBe('Exportação parcial: 3 arquivos não puderam ser gravados; os outros foram gravados.');
  });

  it('a failed unarchive shows its error on that row', async () => {
    const { a } = setup({ actions: actions({ archive: vi.fn(() => Promise.reject(new Error('limite de 50 tarefas ativas'))) }) });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mostrar arquivadas' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Desarquivar Velha' }));
    await flush();
    expect(a.archive).toHaveBeenCalledWith(9, false);
    expect(screen.getByRole('alert').textContent).toBe('Falhou: limite de 50 tarefas ativas');
    expect((screen.getByRole('button', { name: 'Desarquivar Velha' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('the card of an archived task is read again after a rename or an unlink (no push arrives for it)', async () => {
    let now = task(9, { archivedAt: 5, title: 'Velha', sessionIds: ['s1'] });
    const a = actions({
      get: vi.fn(() => Promise.resolve(detail(now))),
      rename: vi.fn((_id: number, title: string) => Promise.resolve((now = { ...now, title }))),
      unlink: vi.fn(() => Promise.resolve((now = { ...now, sessionIds: [] }))),
    });
    setup({ actions: a, taskId: 9 });
    await flush();
    fireEvent.change(screen.getByRole('textbox', { name: 'Título' }), { target: { value: 'Nova' } });
    fireEvent.click(screen.getByRole('button', { name: 'Renomear' }));
    await flush();
    expect(screen.queryByRole('button', { name: 'Renomear' })).toBeNull(); // only while the title differs
    fireEvent.click(screen.getByRole('button', { name: /Desligar a sessão/ }));
    await flush();
    expect(screen.getByText('Nenhuma sessão ligada.')).toBeTruthy();
  });

  it('a double click on "Desarquivar" asks once (list and card)', async () => {
    const a = actions({ archive: vi.fn(() => new Promise<Task>(() => {})), get: vi.fn(() => Promise.resolve(detail(task(9, { archivedAt: 5 })))) });
    setup({ actions: a });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Mostrar arquivadas' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Desarquivar Velha' }));
    fireEvent.click(screen.getByRole('button', { name: 'Desarquivar Velha' }));
    expect(a.archive).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Abrir Velha' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Desarquivar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Desarquivar' }));
    expect(a.archive).toHaveBeenCalledTimes(2);
  });

  it('a cancelled pick exports nothing', async () => {
    const { a } = setup({ pick: () => Promise.resolve(undefined) });
    fireEvent.click(screen.getByRole('button', { name: 'Exportar para o Obsidian…' }));
    await flush();
    expect(a.exportObsidian).not.toHaveBeenCalled();
  });
});

describe('TasksDialog — one task', () => {
  it('opens on the task given by the island, with card, notes and sessions; renames and changes the status', async () => {
    const { a } = setup({ taskId: 2 });
    await flush();
    expect(a.get).toHaveBeenCalledWith(2);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('falta o teste');
    expect(dialog.textContent).toContain('Objetivo: login ok');
    expect(dialog.textContent).toContain('Jarbas · achei a causa');
    fireEvent.change(screen.getByRole('textbox', { name: 'Título' }), { target: { value: 'Outro nome' } });
    fireEvent.click(screen.getByRole('button', { name: 'Renomear' }));
    await flush();
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'concluida' } });
    await flush();
    expect(a.rename).toHaveBeenCalledWith(2, 'Outro nome');
    expect(a.setStatus).toHaveBeenCalledWith(2, 'concluida');
  });

  it('adds a note: sends it trimmed, clears the field and shows it in the list', async () => {
    const notes = [{ id: 1, taskId: 1, ts: 1, author: 'jarbas' as const, text: 'achei a causa' }];
    const a = actions({
      get: vi.fn(() => Promise.resolve({ task: task(1), notes: [...notes] })),
      addNote: vi.fn((id: number, text: string) => {
        notes.push({ id: 2, taskId: id, ts: 2, author: 'user' as never, text });
        return Promise.resolve(task(id));
      }),
    });
    setup({ actions: a, taskId: 1 });
    await flush();
    const field = screen.getByRole('textbox', { name: 'Nova nota' }) as HTMLInputElement;
    const add = screen.getByRole('button', { name: 'Adicionar nota' }) as HTMLButtonElement;
    fireEvent.change(field, { target: { value: '   ' } });
    expect(add.disabled).toBe(true);
    fireEvent.change(field, { target: { value: ' testar no celular ' } });
    fireEvent.click(add);
    await flush();
    await flush();
    expect(a.addNote).toHaveBeenCalledWith(1, 'testar no celular');
    expect(field.value).toBe('');
    expect(screen.getByRole('region', { name: 'Notas da tarefa' }).textContent).toContain('você · testar no celular');
  });

  it('a refused or too long note keeps the typed text and says why', async () => {
    const a = actions({ addNote: vi.fn(() => Promise.reject(new Error('nota recusada'))) });
    setup({ actions: a, taskId: 1 });
    await flush();
    const field = screen.getByRole('textbox', { name: 'Nova nota' }) as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'x'.repeat(TASK_NOTE_MAX + 1) } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar nota' }));
    expect(a.addNote).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('500');
    fireEvent.change(field, { target: { value: 'x'.repeat(TASK_NOTE_MAX) } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar nota' }));
    await flush();
    expect(a.addNote).toHaveBeenCalledWith(1, 'x'.repeat(TASK_NOTE_MAX));
    expect(screen.getByRole('alert').textContent).toContain('nota recusada');
    expect(field.value).toBe('x'.repeat(TASK_NOTE_MAX));
  });

  it('"Ver sessão" shows only for a live session, and only where there is a canvas to show it', async () => {
    const live = { ...st(), sessions: { s1: { id: 's1', title: 'shell 1', status: 'busy' } } } as unknown as UiState;
    const onShowSession = vi.fn();
    const { props, rerender } = setup({ taskId: 2, state: live });
    await flush();
    expect(screen.queryByRole('button', { name: /Ver a sessão/ })).toBeNull();
    rerender(<TasksDialog {...props} onShowSession={onShowSession} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ver a sessão shell 1' }));
    expect(onShowSession).toHaveBeenCalledWith('s1');
    // system mode: a finished session has no window to raise
    const ended = { ...live, sessions: { s1: { ...live.sessions.s1!, status: 'stopped' } } } as UiState;
    rerender(<TasksDialog {...props} state={live} onShowSession={onShowSession} liveSessionsOnly />);
    expect(screen.getByRole('button', { name: /Ver a sessão/ })).toBeTruthy();
    rerender(<TasksDialog {...props} state={ended} onShowSession={onShowSession} liveSessionsOnly />);
    expect(screen.queryByRole('button', { name: /Ver a sessão/ })).toBeNull();
    rerender(<TasksDialog {...props} state={ended} onShowSession={onShowSession} />);
    expect(screen.getByRole('button', { name: /Ver a sessão/ })).toBeTruthy();
    rerender(<TasksDialog {...props} state={st()} onShowSession={onShowSession} />);
    expect(screen.queryByRole('button', { name: /Ver a sessão/ })).toBeNull();
  });

  it('unlinks a session from the task (no window drag needed)', async () => {
    const { a } = setup({ taskId: 2 });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Desligar a sessão s1' }));
    await flush();
    expect(a.unlink).toHaveBeenCalledWith(2, 's1');
  });

  it('delete is ONE real single click on the task chosen: back to the list at once, "Desfazer" for 30 s, the daemon deletes only after that', async () => {
    const { a } = setup({ taskId: 2 });
    await flush();
    vi.useFakeTimers();
    const apagar = screen.getByRole('button', { name: 'Apagar tarefa' });
    fireEvent.click(apagar, { detail: 0 }); // keyboard
    fireEvent.click(apagar, { detail: 2 }); // second click of a double-click
    expect(screen.queryByRole('button', { name: 'Desfazer' })).toBeNull();
    fireEvent.click(apagar, { detail: 1 });
    expect(screen.getByRole('textbox', { name: 'Título da nova tarefa' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Abrir Tarefa 2' })).toBeNull();
    expect(screen.getByText(/Tarefa “Tarefa 2” apagada/)).toBeTruthy();
    expect(a.remove).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(29_000));
    expect(a.remove).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1_500));
    expect(a.remove).toHaveBeenCalledWith(2);
    expect(a.remove).toHaveBeenCalledTimes(1);
  });

  it('"Desfazer" brings the task back and it is never deleted', async () => {
    const { a } = setup({ taskId: 2 });
    await flush();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Apagar tarefa' }), { detail: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Desfazer' }));
    expect(screen.getByRole('button', { name: 'Abrir Tarefa 2' })).toBeTruthy();
    act(() => vi.advanceTimersByTime(40_000));
    expect(a.remove).not.toHaveBeenCalled();
  });

  it('with trusted events required, a synthetic click does not delete', async () => {
    const { a } = setup({ taskId: 2, trustedOnly: true });
    await flush();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Apagar tarefa' }), { detail: 1 });
    act(() => vi.advanceTimersByTime(40_000));
    expect(a.remove).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Desfazer' })).toBeNull();
  });

  it('a refused action shows the daemon reason and leaves the card usable', async () => {
    const { a } = setup({ taskId: 2, actions: actions({ rename: vi.fn(() => Promise.reject(new Error('título longo demais'))) }) });
    await flush();
    fireEvent.change(screen.getByRole('textbox', { name: 'Título' }), { target: { value: 'X' } });
    fireEvent.click(screen.getByRole('button', { name: 'Renomear' }));
    await flush();
    expect(a.rename).toHaveBeenCalledWith(2, 'X');
    expect(screen.getByRole('alert').textContent).toBe('Falhou: título longo demais');
    expect((screen.getByRole('button', { name: 'Renomear' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('task text from the daemon is shown sanitized (no control or bidi characters)', async () => {
    const dirty = 'Ruim\u202e\u001b[31m\nx';
    setup({ taskId: 2, actions: actions({ get: vi.fn((id: number) => Promise.resolve({ task: task(id, { title: dirty, summary: dirty }), notes: [{ id: 1, taskId: id, ts: 1, author: 'user' as const, text: dirty }] })) }) });
    await flush();
    const text = screen.getByRole('dialog').textContent ?? '';
    expect(text).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect((screen.getByRole('textbox', { name: 'Título' }) as HTMLInputElement).value).toBe('Ruim x');
  });

  it('archives from the card', async () => {
    const { a } = setup({ taskId: 1 });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Arquivar' }));
    await flush();
    expect(a.archive).toHaveBeenCalledWith(1, true);
  });
});

describe('TasksDialog — tainted write mark (ASI06, security review)', () => {
  const HINT = /o Jarbas escreveu nesta tarefa depois de ler conteúdo não confiável/;
  it('the card shows ⚠ (fixed text, with an explanation) only for a task flagged taintedWrite', async () => {
    const flagged = actions({ get: vi.fn((id: number) => Promise.resolve(detail(task(id, { taintedWrite: true })))) });
    setup({ taskId: 2, actions: flagged });
    await flush();
    const mark = screen.getByRole('img', { name: HINT });
    expect(mark.textContent).toBe('⚠');
    expect(mark.getAttribute('title')).toMatch(HINT);
    cleanup();
    setup({ taskId: 2 });
    await flush();
    expect(screen.queryByRole('img', { name: HINT })).toBeNull();
  });
});
