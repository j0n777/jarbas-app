import { describe, expect, it } from 'vitest';
import {
  AuditEventMessage,
  BackupCode,
  BackupRendererRequest,
  BackupState,
  ClientMessage,
  COMPATIBLE_PROTOCOL_VERSIONS,
  DESKTOP_EVENT_DETAIL,
  DesktopEventName,
  Health,
  PROTOCOL_VERSION,
  RESTORE_WORD,
  RestorePending,
  SnapshotResult,
} from '../src/index';

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) => s.safeParse(v).success;
const sha = 'a'.repeat(64);

describe('protocol v8 (Plan 3S-1)', () => {
  it('is version 8 and still speaks to v5, v6 and v7 clients', () => {
    expect(PROTOCOL_VERSION).toBe(9);
    expect(COMPATIBLE_PROTOCOL_VERSIONS).toEqual([5, 6, 7, 8, 9]);
  });

  it('snapshot_db is a bare control request; SnapshotResult is strict', () => {
    expect(ok(ClientMessage, { type: 'snapshot_db', reqId: 'r' })).toBe(true);
    expect(ok(ClientMessage, { type: 'snapshot_db', reqId: 'r', path: 'c:\\x' })).toBe(false);
    const r = { path: 'c:\\d\\backups\\snapshot-0123456789abcdef.sqlite', bytes: 4096, sha256: sha, userVersion: 9, migrations: 9 };
    expect(ok(SnapshotResult, r)).toBe(true);
    expect(ok(SnapshotResult, { ...r, sha256: 'xyz' })).toBe(false);
    expect(ok(SnapshotResult, { ...r, bytes: -1 })).toBe(false);
    expect(ok(SnapshotResult, { ...r, token: 'x' })).toBe(false);
  });

  it('audit_event: the six desktop events, each with its strict detail (codes, counts, booleans only)', () => {
    expect(DesktopEventName.options).toEqual(['backup_created', 'backup_failed', 'restore_started', 'restore_done', 'restore_failed', 'backup_auto', 'appearance_mode', 'first_run', 'vision']);
    expect(BackupCode.options).toEqual([
      'busy', 'dest_forbidden', 'dest_unwritable', 'snapshot_failed', 'copy_failed', 'verify_failed', 'manifest_invalid', 'hash_mismatch',
      'newer_version', 'source_forbidden', 'daemon_unavailable', 'daemon_external', 'stop_failed', 'swap_failed', 'unexpected',
      'rollback_incomplete',
    ]);
    expect(ok(ClientMessage, { type: 'audit_event', reqId: 'r', event: 'restore_failed', detail: { code: 'rollback_incomplete' } })).toBe(true);
    const msg = (event: string, detail: unknown) => ok(ClientMessage, { type: 'audit_event', reqId: 'r', event, detail });
    expect(msg('backup_created', { bytes: 10, files: 3, recordings: false })).toBe(true);
    expect(msg('backup_failed', { code: 'dest_forbidden' })).toBe(true);
    expect(msg('restore_started', { backupAt: 1_700_000_000_000 })).toBe(true);
    expect(msg('restore_done', {})).toBe(true);
    expect(msg('restore_failed', { code: 'swap_failed' })).toBe(true);
    expect(msg('backup_auto', { ok: true })).toBe(true);
    expect(msg('backup_auto', { ok: false, code: 'dest_unwritable' })).toBe(true);
    // Plan 3E: the mode switch, an enum only (never a window title, never a bounds)
    expect(msg('appearance_mode', { mode: 'system' })).toBe(true);
    expect(msg('appearance_mode', { mode: 'canvas' })).toBe(true);
    expect(msg('appearance_mode', { mode: 'translucent' })).toBe(false);
    expect(msg('appearance_mode', { mode: 'system', display: 1 })).toBe(false);
    expect(msg('appearance_mode', {})).toBe(false);
    // Item 0: the first run, the action only
    expect(msg('first_run', { action: 'skip' })).toBe(true);
    expect(msg('first_run', { action: 'complete' })).toBe(true);
    expect(msg('first_run', { action: 'x' })).toBe(false);
    expect(msg('first_run', { action: 'skip', note: 'a' })).toBe(false);
    // camera vision: codes only, never a frame, a name or a time of day
    expect(msg('vision', { action: 'on' })).toBe(true);
    expect(msg('vision', { action: 'gesture', gesture: 'Thumb_Up', effect: 'confirmar' })).toBe(true);
    expect(msg('vision', { action: 'chegou', awayHours: 9 })).toBe(true);
    expect(msg('vision', { action: 'gesture', gesture: 'Victory' })).toBe(false);
    expect(msg('vision', { action: 'photo' })).toBe(false);
    expect(msg('vision', { action: 'on', frame: 'x' })).toBe(false);
    // never a path, a folder name or free text
    expect(msg('backup_created', { bytes: 10, files: 3, recordings: false, folder: 'c:\\x' })).toBe(false);
    expect(msg('backup_failed', { code: 'c:\\Users\\me' })).toBe(false);
    expect(msg('restore_done', { path: 'x' })).toBe(false);
    expect(msg('backup_created', { code: 'busy' })).toBe(false); // the detail of another event
    expect(msg('restore_started', { backupAt: -1 })).toBe(false);
    expect(msg('voice_wake', { by: 'word' })).toBe(false);
    expect(ok(AuditEventMessage, { type: 'audit_event', reqId: 'r', event: 'backup_auto', detail: { ok: 'yes' } })).toBe(false);
    expect(Object.keys(DESKTOP_EVENT_DETAIL).sort()).toEqual([...DesktopEventName.options].sort());
  });

  it('health may carry schemaVersion (additive)', () => {
    expect(ok(Health, { uptimeMs: 1, activeSessions: 0, lastSeq: 0, protocolVersion: 8 })).toBe(true);
    expect(ok(Health, { uptimeMs: 1, activeSessions: 0, lastSeq: 0, protocolVersion: 8, schemaVersion: 9 })).toBe(true);
    expect(ok(Health, { uptimeMs: 1, activeSessions: 0, lastSeq: 0, protocolVersion: 8, schemaVersion: -1 })).toBe(false);
  });

  it('renderer messages: strict; restore_confirm needs the pending id and the literal word', () => {
    expect(RESTORE_WORD).toBe('restaurar');
    expect(ok(BackupRendererRequest, { type: 'backup_run', recordings: true })).toBe(true);
    expect(ok(BackupRendererRequest, { type: 'backup_run', recordings: true, folder: 'c:\\x' })).toBe(false);
    expect(ok(BackupRendererRequest, { type: 'backup_auto_set', enabled: false })).toBe(true);
    expect(ok(BackupRendererRequest, { type: 'backup_auto_folder' })).toBe(true);
    expect(ok(BackupRendererRequest, { type: 'restore_pick' })).toBe(true);
    expect(ok(BackupRendererRequest, { type: 'restore_pick', folder: 'c:\\x' })).toBe(false);
    expect(ok(BackupRendererRequest, { type: 'restore_confirm', pendingId: '0123456789abcdef', word: 'restaurar' })).toBe(true);
    expect(ok(BackupRendererRequest, { type: 'restore_confirm', pendingId: '0123456789abcdef', word: 'Restaurar' })).toBe(false);
    expect(ok(BackupRendererRequest, { type: 'restore_confirm', pendingId: '0123456789abcdef', word: 'sim' })).toBe(false);
    expect(ok(BackupRendererRequest, { type: 'restore_confirm', pendingId: 'nope', word: 'restaurar' })).toBe(false);
    expect(ok(BackupRendererRequest, { type: 'restore_confirm', word: 'restaurar' })).toBe(false);
    expect(ok(BackupRendererRequest, { type: 'restore_cancel' })).toBe(true);
    expect(ok(BackupRendererRequest, { type: 'restore_aside_delete' })).toBe(true);
    expect(ok(BackupRendererRequest, { type: 'restore_aside_delete', confirm: true })).toBe(true);
    expect(ok(BackupRendererRequest, { type: 'restore_aside_delete', confirm: 'yes' })).toBe(false);
    expect(ok(BackupRendererRequest, { type: 'restore_aside_delete', confirm: true, folder: 'c:\\x' })).toBe(false);
    expect(ok(BackupRendererRequest, { type: 'restore_run', folder: 'c:\\x' })).toBe(false);
  });

  it('BackupState: strict, bounded', () => {
    const pending = { id: '0123456789abcdef', folder: 'D:\\Jarbas Backups\\jarbas-backup-2026-10-07-101010', backupAt: 1_700_000_000_000, appVersion: '0.0.0', userVersion: 9, counts: { sessions: 2, tasks: 1, memories: 3 }, recordings: false };
    expect(ok(RestorePending, pending)).toBe(true);
    expect(ok(RestorePending, { ...pending, manifest: {} })).toBe(false);
    // additive: the live sessions the restore ends (a non-negative integer, optional)
    expect(ok(RestorePending, { ...pending, activeSessions: 0 })).toBe(true);
    expect(ok(RestorePending, { ...pending, activeSessions: 3 })).toBe(true);
    expect(ok(RestorePending, { ...pending, activeSessions: -1 })).toBe(false);
    expect(ok(RestorePending, { ...pending, activeSessions: 1.5 })).toBe(false);
    const state = { auto: { enabled: false }, asides: 0 };
    expect(ok(BackupState, state)).toBe(true);
    expect(ok(BackupState, { ...state, busy: 'backup', phase: 'copy' })).toBe(true);
    expect(ok(BackupState, { ...state, lastBackup: { at: 1, ok: true, bytes: 10, files: 2, recordings: false, folder: 'D:\\b' } })).toBe(true);
    expect(ok(BackupState, { ...state, lastBackup: { at: 1, ok: false, code: 'dest_forbidden' } })).toBe(true);
    expect(ok(BackupState, { ...state, lastRestore: { at: 1, ok: false, code: 'swap_failed' }, pending, error: 'busy' })).toBe(true);
    expect(ok(BackupState, { ...state, auto: { enabled: true, folder: 'D:\\auto', lastRunAt: 5 } })).toBe(true);
    expect(ok(BackupState, { ...state, busy: 'both' })).toBe(false);
    expect(ok(BackupState, { ...state, error: 'kaboom' })).toBe(false);
    expect(ok(BackupState, { ...state, token: 'x' })).toBe(false);
    expect(ok(BackupState, { auto: { enabled: false } })).toBe(false);
  });
});
