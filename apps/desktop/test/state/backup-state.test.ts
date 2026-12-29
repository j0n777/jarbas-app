import type { BackupState } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';

const run = (actions: UiAction[], from: UiState = { ...initialState, conn: 'open' }) => actions.reduce(reduce, from);
const state: BackupState = {
  auto: { enabled: true, folder: 'D:\\Jarbas\u0000 Backups', lastRunAt: 5 },
  lastBackup: { at: 7, ok: true, bytes: 10, files: 2, recordings: false, folder: 'D:\\x\u0007y' },
  pending: { id: '0123456789abcdef', folder: 'D:\\p\u001b[31mq', backupAt: 1, appVersion: '0.0.0\u0000', userVersion: 9, counts: { sessions: 1, tasks: 2, memories: 3 }, recordings: true },
  asides: 1,
};

describe('backup in the renderer state (Plan 3S-1)', () => {
  it('backup_state is kept with its folder texts sanitized (the same sanitizer as the voice state)', () => {
    const s = run([{ type: 'backup_state', state }]);
    expect(s.backup?.auto).toEqual({ enabled: true, folder: 'D:\\Jarbas Backups', lastRunAt: 5 });
    expect(s.backup?.lastBackup?.folder).toBe('D:\\xy');
    expect(s.backup?.pending).toMatchObject({ id: '0123456789abcdef', folder: 'D:\\pq', appVersion: '0.0.0', counts: { sessions: 1, tasks: 2, memories: 3 } });
    expect(s.backup?.asides).toBe(1);
    const bare = run([{ type: 'backup_state', state: { auto: { enabled: false }, asides: 0 } }]);
    expect(bare.backup).toEqual({ auto: { enabled: false }, asides: 0 });
  });

  it('the Backup dialog opens like the others', () => {
    expect(run([{ type: 'ui:open_dialog', kind: 'backup' }]).dialog).toEqual({ kind: 'backup' });
  });
});
