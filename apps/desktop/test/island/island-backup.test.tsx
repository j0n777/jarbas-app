// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Island } from '../../src/renderer/island/Island';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

describe('island: backup (Plan 3S-1)', () => {
  it('the Menu has "Backup" first in the Sistema group; it opens the Backup dialog', () => {
    const openDialog = vi.fn();
    const state: UiState = { ...initialState, conn: 'open' };
    render(<Island state={state} minimized={[]} onFocusSession={() => {}} confirm={async () => null} resolveProposal={async () => null} openDialog={openDialog} />);
    fireEvent.mouseEnter(document.querySelector('[data-ui="island"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    expect(within(screen.getByRole('group', { name: 'Sistema' })).getAllByRole('menuitem')[0]?.textContent).toBe('Backup');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Backup' }));
    expect(openDialog).toHaveBeenCalledWith('backup');
  });
});
