import { describe, expect, it } from 'vitest';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';

const run = (actions: UiAction[], from: UiState = { ...initialState, conn: 'open' }) => actions.reduce(reduce, from);
const fr = (status: 'pending' | 'done' | 'skipped'): UiAction => ({ type: 'first_run_state', state: { status } });

describe('the first run in the renderer state (spec A)', () => {
  it('opens by itself once per page when main says pending, with the connection open and no other dialog', () => {
    let s = run([fr('pending')]);
    expect(s.dialog).toEqual({ kind: 'first_run' });
    expect(s.firstRunPrompted).toBe(true);
    s = reduce(s, { type: 'ui:close_dialog' });
    s = reduce(s, fr('pending'));
    expect(s.dialog).toBeUndefined(); // closed: it does not come back on this page
  });
  it('never for done or skipped, nor before the connection opens (it opens when it does)', () => {
    expect(run([fr('done')]).dialog).toBeUndefined();
    expect(run([fr('skipped')]).dialog).toBeUndefined();
    let s = run([fr('pending')], { ...initialState, conn: 'starting' });
    expect(s.dialog).toBeUndefined();
    s = reduce(s, { type: 'conn', state: 'open' });
    expect(s.dialog).toEqual({ kind: 'first_run' });
  });
  it('waits for another dialog to close', () => {
    let s = run([{ type: 'ui:open_dialog', kind: 'tasks' }, fr('pending')]);
    expect(s.dialog).toEqual({ kind: 'tasks' });
    s = reduce(s, { type: 'ui:close_dialog' });
    s = reduce(s, fr('pending'));
    expect(s.dialog).toEqual({ kind: 'first_run' });
  });
  it('opening it by hand (Menu) counts as asked; done while it is open does not close it (the dialog closes itself)', () => {
    let s = run([{ type: 'ui:open_dialog', kind: 'first_run' }, fr('pending')]);
    expect(s.firstRunPrompted).toBe(true);
    s = reduce(s, fr('done'));
    expect(s.dialog).toEqual({ kind: 'first_run' });
    expect(s.firstRun).toBe('done');
  });
});
