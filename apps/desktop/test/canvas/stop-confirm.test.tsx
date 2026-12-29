// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StopConfirm } from '../../src/renderer/canvas/StopConfirm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

describe('StopConfirm (canvas)', () => {
  it('renders through a portal outside the (zoomed, clipped) window, as a fixed alertdialog', () => {
    const { container } = render(
      <div data-window="s1" style={{ transform: 'scale(0.5)' }}>
        <StopConfirm title="Corrigir login" onStop={vi.fn()} onCancel={vi.fn()} />
      </div>,
    );
    const dlg = screen.getByRole('alertdialog', { name: 'Confirmar parada' });
    expect(container.contains(dlg)).toBe(false);
    expect(dlg.closest('[data-window]')).toBeNull();
    expect(dlg.className).toContain('jw-confirm-fixed');
    expect(dlg.textContent).toContain('Parar a sessão Corrigir login?');
  });

  it('focuses Cancelar on mount; only a real click stops; Cancelar and Esc cancel', () => {
    const onStop = vi.fn();
    const onCancel = vi.fn();
    render(<StopConfirm title="A" onStop={onStop} onCancel={onCancel} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancelar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Parar' })); // keyboard "click": detail 0
    expect(onStop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Parar' }), { detail: 1 });
    expect(onStop).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('key events inside the dialog never reach window-level canvas shortcuts', () => {
    const seen = vi.fn();
    window.addEventListener('keydown', seen);
    render(<StopConfirm title="A" onStop={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancelar' }), { key: ' ', code: 'Space' });
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    window.removeEventListener('keydown', seen);
    expect(seen).not.toHaveBeenCalled();
  });
});
