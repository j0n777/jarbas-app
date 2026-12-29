// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PcBar } from '../../src/renderer/dock/PcBar';

// jsdom never produces a trusted event: the flag stands in for `isTrusted` (the rest of isRealClick stays real).
const trust = vi.hoisted(() => ({ on: true }));
vi.mock('../../src/renderer/real-click', async (orig) => {
  const actual = await orig<typeof import('../../src/renderer/real-click')>();
  return { ...actual, isRealClick: (e: Parameters<typeof actual.isRealClick>[0], trustedOnly: boolean) => actual.isRealClick(e, false) && (!trustedOnly || trust.on) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  trust.on = true;
});

const setup = (pc: Parameters<typeof PcBar>[0]['pc']) => {
  const onDecision = vi.fn();
  const onStop = vi.fn();
  const r = render(<PcBar pc={pc} onDecision={onDecision} onStop={onStop} />);
  return { onDecision, onStop, container: r.container };
};
const confirm = { id: 'c1', text: 'clicar em «Enviar»' };

describe('PcBar', () => {
  it('renders nothing when idle', () => {
    expect(setup({ busy: false }).container.innerHTML).toBe('');
  });

  it('busy: shows the slim line and Parar sends a stop', () => {
    const { onStop } = setup({ busy: true });
    expect(screen.getByText('Jarbas está usando o computador')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Parar' }), { detail: 1 });
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('confirm: shows what Jarbas wants to do', () => {
    setup({ busy: true, confirm });
    expect(screen.getByText('O Jarbas quer clicar em «Enviar».')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Parar' })).toBeNull();
  });

  it('Clicar confirms only on a real single mouse click', () => {
    const { onDecision } = setup({ busy: true, confirm });
    const btn = screen.getByRole('button', { name: 'Clicar' });
    fireEvent.click(btn, { detail: 0 }); // keyboard activation
    fireEvent.click(btn, { detail: 2 }); // second click of a double-click
    expect(onDecision).not.toHaveBeenCalled();
    fireEvent.click(btn, { detail: 1 });
    expect(onDecision).toHaveBeenCalledWith('c1', true);
  });

  it('Clicar ignores an untrusted (script-made) click', () => {
    trust.on = false;
    const { onDecision } = setup({ busy: true, confirm });
    fireEvent.click(screen.getByRole('button', { name: 'Clicar' }), { detail: 1 });
    expect(onDecision).not.toHaveBeenCalled();
  });

  it('Cancelar sends click:false on any activation', () => {
    const { onDecision } = setup({ busy: true, confirm });
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }), { detail: 0 });
    expect(onDecision).toHaveBeenCalledWith('c1', false);
  });
});
