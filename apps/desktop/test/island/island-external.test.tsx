// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Island } from '../../src/renderer/island/Island';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

describe('island: external sessions (Plan 3S-2)', () => {
  it('the Menu has "Sessões externas" in the Trabalho group, after "Tarefas" and "Sessões"; it opens the dialog', () => {
    const openDialog = vi.fn();
    const state: UiState = { ...initialState, conn: 'open' };
    render(<Island state={state} minimized={[]} onFocusSession={() => {}} confirm={async () => null} resolveProposal={async () => null} openDialog={openDialog} />);
    fireEvent.mouseEnter(document.querySelector('[data-ui="island"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const work = within(screen.getByRole('group', { name: 'Trabalho' })).getAllByRole('menuitem').map((b) => b.textContent);
    expect(work.slice(0, 3)).toEqual(['Tarefas', 'Sessões', 'Sessões externas']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sessões externas' }));
    expect(openDialog).toHaveBeenCalledWith('external');
  });
});
