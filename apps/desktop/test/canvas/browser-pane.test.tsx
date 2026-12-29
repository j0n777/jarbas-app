// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmBar } from '../../src/renderer/canvas/BrowserPane';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

describe('Navegador pane: the held final click', () => {
  it('names the target and offers Clicar and Cancelar', () => {
    render(<ConfirmBar confirm={{ id: 'c1', name: 'Publicar' }} onDecision={vi.fn()} />);
    expect(screen.getByRole('alertdialog').textContent).toContain('O Jarbas quer clicar em «Publicar».');
    expect(screen.getByRole('button', { name: 'Clicar' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancelar' })).toBeTruthy();
  });

  it('a synthetic click on Clicar (isTrusted false, as any script-made event) lets nothing through', () => {
    const onDecision = vi.fn();
    render(<ConfirmBar confirm={{ id: 'c1', name: 'Publicar' }} onDecision={onDecision} />);
    const clicar = screen.getByRole('button', { name: 'Clicar' });
    fireEvent.click(clicar, { detail: 1 });
    clicar.click();
    clicar.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(onDecision).not.toHaveBeenCalled();
  });

  it('Cancelar always answers', () => {
    const onDecision = vi.fn();
    render(<ConfirmBar confirm={{ id: 'c1', name: 'Publicar' }} onDecision={onDecision} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(onDecision).toHaveBeenCalledWith('c1', false);
  });
});
