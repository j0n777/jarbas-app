// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Island } from '../../src/renderer/island/Island';
import { initialState } from '../../src/renderer/state/reducers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

describe('island: "Modo sistema" in the Menu (Plan 3E)', () => {
  it('is the last item (Sistema group) and calls onModeSystem; absent without the prop; never a footer button', () => {
    const onModeSystem = vi.fn();
    const base = { state: { ...initialState, conn: 'open' as const }, minimized: [], onFocusSession: () => {}, confirm: async () => null, resolveProposal: async () => null, openDialog: () => {} };
    render(<Island {...base} onModeSystem={onModeSystem} />);
    fireEvent.mouseEnter(document.querySelector('[data-ui="island"]')!);
    expect(screen.queryByRole('button', { name: 'Modo sistema' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const labels = screen.getAllByRole('menuitem').map((b) => b.textContent);
    expect(labels.at(-1)).toBe('Modo sistema');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Modo sistema' }));
    expect(onModeSystem).toHaveBeenCalledTimes(1);
    cleanup();
    render(<Island {...base} />);
    fireEvent.mouseEnter(document.querySelector('[data-ui="island"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    expect(screen.queryByRole('menuitem', { name: 'Modo sistema' })).toBeNull();
  });
});
