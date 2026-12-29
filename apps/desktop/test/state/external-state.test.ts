import { describe, expect, it } from 'vitest';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';

const run = (actions: UiAction[], from: UiState = { ...initialState, conn: 'open' }) => actions.reduce(reduce, from);

describe('external sessions in the renderer state (Plan 3S-2)', () => {
  it('external_state is kept as is (counts, flags and a code only); the dialog opens like the others', () => {
    const s = run([{ type: 'external_state', state: { chatExport: { busy: false, conversations: 3, at: 5, error: 'too_large' } } }]);
    expect(s.external).toEqual({ chatExport: { busy: false, conversations: 3, at: 5, error: 'too_large' } });
    expect(run([{ type: 'ui:open_dialog', kind: 'external' }]).dialog).toEqual({ kind: 'external' });
  });
});
