// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type DropAsk, DropConfirm } from '../../src/renderer/canvas/DropConfirm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const ask = (kind: DropAsk['kind']): DropAsk => ({ kind, taskId: 7, sessionId: 's1', from: { x: 0, y: 0 }, at: { x: 10, y: 10 } });

describe('DropConfirm ("ligar à tarefa X?")', () => {
  it('asks with the task title captured at drop time; only a real click confirms', async () => {
    const onConfirm = vi.fn(() => Promise.resolve());
    render(<DropConfirm ask={ask('link')} taskTitle="Corrigir login" onConfirm={onConfirm} onCancel={vi.fn()} />);
    expect(screen.getByRole('alertdialog').textContent).toContain('Ligar à tarefa “Corrigir login”?');
    fireEvent.click(screen.getByRole('button', { name: 'Ligar' })); // keyboard "click": detail 0
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Ligar' }), { detail: 2 }); // 2nd click of a double-click
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Ligar' }), { detail: 1 });
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('unlink wording; Escape and "Cancelar" cancel; a failure is shown and the action can be cancelled', async () => {
    const onCancel = vi.fn();
    render(<DropConfirm ask={ask('unlink')} taskTitle="A" onConfirm={() => Promise.reject(new Error('a sessão não está ligada à tarefa T7'))} onCancel={onCancel} />);
    expect(screen.getByRole('alertdialog').textContent).toContain('Desligar da tarefa “A”?');
    fireEvent.click(screen.getByRole('button', { name: 'Desligar' }), { detail: 1 });
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(screen.getByRole('alert').textContent).toBe('Falhou: a sessão não está ligada à tarefa T7');
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('a task that disappeared meanwhile cannot be confirmed', () => {
    render(<DropConfirm ask={ask('link')} taskTitle={undefined} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByRole('alertdialog').textContent).toContain('Essa tarefa não existe mais.');
    expect(screen.queryByRole('button', { name: 'Ligar' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancelar' })).toBeTruthy();
  });
});
