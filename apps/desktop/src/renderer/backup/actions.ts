import type { RESTORE_WORD } from '@jarbas/protocol';
import type { JarbasApi } from '../../shared/ipc';

/** The "Backup" dialog's messages to main (Plan 3S-1): folders are picked in main's native dialog, never sent from here. */
export interface BackupActions {
  /** "Fazer backup agora" (main opens the folder picker). */
  run(recordings: boolean): void;
  /** The daily toggle (enabling without a folder: main opens the picker). */
  autoSet(enabled: boolean): void;
  autoFolder(): void;
  /** "Restaurar de uma pasta…" (main opens the picker and validates). */
  restorePick(): void;
  /** The typed confirmation: the pending id main showed and the literal word. */
  restoreConfirm(pendingId: string, word: typeof RESTORE_WORD): void;
  restoreCancel(): void;
  /**
   * "Apagar cópias antigas". `confirm: true` only on the second, explicit click after a restore whose undo did not finish
   * (`rollback_incomplete`: the asides hold the user's current files; main ignores a plain delete then).
   */
  asideDelete(confirm?: true): void;
}

/** Fire-and-forget messages to main (validated by the preload: strict); the result comes back in backup_state. */
export const backupActions = (api: JarbasApi): BackupActions => ({
  run: (recordings) => api.send({ type: 'backup_run', recordings }),
  autoSet: (enabled) => api.send({ type: 'backup_auto_set', enabled }),
  autoFolder: () => api.send({ type: 'backup_auto_folder' }),
  restorePick: () => api.send({ type: 'restore_pick' }),
  restoreConfirm: (pendingId, word) => api.send({ type: 'restore_confirm', pendingId, word }),
  restoreCancel: () => api.send({ type: 'restore_cancel' }),
  asideDelete: (confirm) => api.send({ type: 'restore_aside_delete', ...(confirm === true ? { confirm: true } : {}) }),
});
