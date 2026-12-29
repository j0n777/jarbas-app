import type { Task, TaskDetail } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { HELP, parseCommand } from '../src/commands';
import { formatTaskDetail, formatTaskLine } from '../src/task-display';

const err = { kind: 'error', message: expect.any(String) };
const task = (over: Partial<Task> = {}): Task => ({
  id: 7, title: 'Landing', projectRoot: null, cwd: null, branch: null, status: 'em_andamento', summary: '', card: null,
  createdAt: 1, updatedAt: 1, startedAt: 1, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: 1, sessionIds: [], ...over,
});

describe('task commands', () => {
  it('parses list, show, create and set status', () => {
    expect(parseCommand('tasks')).toEqual({ kind: 'tasks', all: false });
    expect(parseCommand('tasks all')).toEqual({ kind: 'tasks', all: true });
    expect(parseCommand('task 7')).toEqual({ kind: 'task-show', id: 7 });
    expect(parseCommand('task T7')).toEqual({ kind: 'task-show', id: 7 });
    expect(parseCommand('task new "Trocar o título"')).toEqual({ kind: 'task-new', title: 'Trocar o título' });
    expect(parseCommand('task new "A" C:/work/app')).toEqual({ kind: 'task-new', title: 'A', root: 'C:/work/app' });
    expect(parseCommand('task status T7 concluida')).toEqual({ kind: 'task-status', id: 7, status: 'concluida' });
    expect(HELP).toContain('task status');
  });

  it('refuses bad ids, statuses and arity', () => {
    for (const line of ['tasks x', 'task', 'task 0', 'task T', 'task 7 8', 'task new', 'task new ""', 'task new a b c', 'task status 7', 'task status 7 feito', 'task status x concluida'])
      expect(parseCommand(line), line).toMatchObject(err);
  });

  it('prints a task and its detail with every stored text sanitized', () => {
    const evil = 'x\u001b[2J\u202E\ny';
    const card = { objetivo: evil, decisoes: '', progresso: '', proximos_passos: 'testar' };
    const detail: TaskDetail = {
      task: task({ title: evil, summary: evil, card, branch: 'main', sessionIds: ['abcdefgh-1234'] }),
      notes: [{ id: 1, taskId: 7, ts: 1, author: 'jarbas', text: evil }],
    };
    const out = [formatTaskLine(detail.task), ...formatTaskDetail(detail)].join('\n');
    expect(out).not.toMatch(/[\u001b\u202e]/);
    expect(formatTaskLine(task())).toBe('T7  em andamento  Landing');
    expect(formatTaskLine(task({ archivedAt: 5 }))).toContain('(arquivada)');
    expect(out).toContain('Próximos passos: testar');
    expect(out).not.toContain('Decisões:');
    expect(out).toContain('Jarbas: x');
    expect(out).toContain('abcdefgh');
  });
});
