// @vitest-environment jsdom
import type { Task } from '@jarbas/protocol';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskFrame } from '../../src/renderer/canvas/TaskFrame';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const task = (over: Partial<Task> = {}): Task => ({
  id: 3, title: 'Corrigir login', projectRoot: null, cwd: null, branch: null, status: 'em_andamento', summary: '', card: null,
  createdAt: 1, updatedAt: 1, startedAt: 1, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: 1, sessionIds: [], ...over,
});
const frame = { taskId: 3, rect: { x: 0, y: 0, w: 400, h: 300 }, members: ['s1'] };
const HINT = /o Jarbas escreveu nesta tarefa depois de ler conteúdo não confiável/;

describe('TaskFrame — tainted write mark (ASI06, security review)', () => {
  it('shows ⚠ next to the title only when the task is flagged', () => {
    render(<TaskFrame frame={frame} task={task({ taintedWrite: true })} waiting={false} zoom={() => 1} onMove={vi.fn()} />);
    expect(screen.getByRole('img', { name: HINT }).textContent).toBe('⚠');
    cleanup();
    render(<TaskFrame frame={frame} task={task()} waiting={false} zoom={() => 1} onMove={vi.fn()} />);
    expect(screen.queryByRole('img', { name: HINT })).toBeNull();
  });
});
