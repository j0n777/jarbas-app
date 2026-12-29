import type { RoutinesState } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';
import { runningRoutineName } from '../../src/renderer/routines/model';

const run = (actions: UiAction[], from: UiState = { ...initialState, conn: 'open' }) => actions.reduce(reduce, from);
const state: RoutinesState = {
  // the same sanitizer as the voice state (test/state/voice-state.test.ts: NUL and BEL dropped, an ANSI sequence removed)
  routines: [{ id: 'r-1', name: 'Bom\u0000 dia', enabled: true, trigger: { kind: 'phrase', text: 'bom\u0000 dia Jarbas' }, actions: [{ kind: 'speak', text: 'Oi\u0007' }, { kind: 'brain_say', text: 'x\u001b[31my' }] }],
  running: 'r-1',
};

describe('routines in the renderer state (Plan 3R)', () => {
  it('routines_state is kept with its texts sanitized; running is read by name', () => {
    const s = run([{ type: 'routines_state', state }]);
    expect(s.routines?.routines[0]).toMatchObject({ name: 'Bom dia', trigger: { kind: 'phrase', text: 'bom dia Jarbas' }, actions: [{ kind: 'speak', text: 'Oi' }, { kind: 'brain_say', text: 'xy' }] });
    expect(s.routines?.running).toBe('r-1');
    expect(runningRoutineName(s.routines)).toBe('Bom dia');
    expect(runningRoutineName({ ...state, running: undefined })).toBeUndefined();
    expect(runningRoutineName(undefined)).toBeUndefined();
  });

  it('focus_task changes nothing in the state (the canvas acts on it); the Rotinas dialog opens like the others', () => {
    const before = run([{ type: 'routines_state', state }]);
    expect(run([{ type: 'focus_task', taskId: 3 }], before)).toBe(before);
    expect(run([{ type: 'ui:open_dialog', kind: 'routines' }]).dialog).toEqual({ kind: 'routines' });
  });
});
