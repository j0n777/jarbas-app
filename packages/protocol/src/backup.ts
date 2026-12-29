import { z } from 'zod';

/*
 * Plan 3S-1 — backup/restore (spec §2–§4). The daemon side: `snapshot_db` (a consistent copy of jarbas.db under
 * <dataDir>/backups) and `audit_event` (desktop-originated audit entries: codes, counts and booleans only — never a
 * path). The desktop side (renderer ↔ main only, never the daemon): the "Backup" dialog's messages and `backup_state`.
 */
const reqId = z.string().min(1).max(64);
const count = z.number().int().nonnegative();
const ts = z.number().int().nonnegative();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
/** A folder the user picked in the native dialog (shown back to them; never a source of truth for main). */
const folder = z.string().min(1).max(1024);

/** The answer to `snapshot_db`: the copy's path (always under <dataDir>/backups), its size and hash, the schema version. */
export const SnapshotResult = z
  .object({ path: z.string().min(1).max(1024), bytes: count, sha256, userVersion: count, migrations: count })
  .strict();
export type SnapshotResult = z.infer<typeof SnapshotResult>;

/** The events the desktop reports through `audit_event`; the daemon audits each as `desktop_<event>`. */
/** Plan 3E adds `appearance_mode` (the canvas/system switch): still protocol v8, an additive enum value. */
export const DesktopEventName = z.enum(['backup_created', 'backup_failed', 'restore_started', 'restore_done', 'restore_failed', 'backup_auto', 'appearance_mode', 'first_run', 'vision']);
export type DesktopEventName = z.infer<typeof DesktopEventName>;

/** Outcome codes (never a message with a path): where a backup or a restore stopped. */
export const BackupCode = z.enum([
  'busy',
  'dest_forbidden',
  'dest_unwritable',
  'snapshot_failed',
  'copy_failed',
  'verify_failed',
  'manifest_invalid',
  'hash_mismatch',
  'newer_version',
  'source_forbidden',
  'daemon_unavailable',
  'daemon_external',
  'stop_failed',
  'swap_failed',
  'unexpected',
  /**
   * A restore whose undo did not finish, or one interrupted (crash, kill, the quit cap) — found at the next start through
   * the in-progress marker in backup.json. Some current files may still be in the aside folders: main puts the database
   * unit back first (then, after an interruption, the rest) and starts the daemon only when `jarbas.db` is in place;
   * otherwise the connection stays in error ("restauração interrompida…") and nothing is started blindly. The asides are
   * never deleted automatically; deleting them afterwards takes `restore_aside_delete {confirm: true}`.
   */
  'rollback_incomplete',
]);
export type BackupCode = z.infer<typeof BackupCode>;

/** Per event, the exact (strict) detail. Enums, counters and booleans only: no text, no path, no folder name. */
export const DESKTOP_EVENT_DETAIL = {
  backup_created: z.object({ bytes: count, files: count, recordings: z.boolean() }).strict(),
  backup_failed: z.object({ code: BackupCode }).strict(),
  restore_started: z.object({ backupAt: ts }).strict(),
  restore_done: z.object({}).strict(),
  restore_failed: z.object({ code: BackupCode }).strict(),
  backup_auto: z.object({ ok: z.boolean(), code: BackupCode.optional() }).strict(),
  appearance_mode: z.object({ mode: z.enum(['canvas', 'system']) }).strict(),
  /** Item 0: the guided first run was finished or skipped (the action only). */
  first_run: z.object({ action: z.enum(['complete', 'skip']) }).strict(),
  /**
   * Camera vision (opt-in): the camera turned on/off, a model downloaded, a gesture accepted (and what it did), the user arriving
   * after an absence (the arrival's hour count, never a time of day) or leaving. Codes only: no frame, no name, no image.
   */
  vision: z
    .object({
      action: z.enum(['on', 'off', 'model_downloaded', 'gesture', 'chegou', 'saiu', 'look_on', 'look_off', 'look']),
      gesture: z.enum(['Open_Palm', 'Pointing_Up', 'Thumb_Up']).optional(),
      /** What a gesture did: `calar`/`ouvir`/`confirmar`, or `recusado` (Thumb_Up refused: not exactly one simple card). */
      effect: z.enum(['calar', 'ouvir', 'confirmar', 'recusado', 'ignorado']).optional(),
      awayHours: z.number().int().nonnegative().max(8760).optional(),
      /** `look` (one camera capture for the brain): how it ended and the JPEG's size — never the image, never the reason. */
      outcome: z.enum(['ok', 'timeout', 'limit', 'failed']).optional(),
      bytes: z.number().int().nonnegative().max(4 * 1024 * 1024).optional(),
    })
    .strict(),
} as const satisfies Record<DesktopEventName, z.ZodTypeAny>;
export type DesktopEventDetail = { [E in DesktopEventName]: z.infer<(typeof DESKTOP_EVENT_DETAIL)[E]> };

/** `audit_event` (control only, Plan 3S-1): the detail must be the one of `event` (the same pattern as voice_event). */
export const AuditEventMessage = z
  .object({
    type: z.literal('audit_event'),
    reqId,
    event: DesktopEventName,
    detail: z.union([
      DESKTOP_EVENT_DETAIL.backup_created,
      DESKTOP_EVENT_DETAIL.backup_failed,
      DESKTOP_EVENT_DETAIL.restore_started,
      DESKTOP_EVENT_DETAIL.restore_done,
      DESKTOP_EVENT_DETAIL.restore_failed,
      DESKTOP_EVENT_DETAIL.backup_auto,
      DESKTOP_EVENT_DETAIL.appearance_mode,
      DESKTOP_EVENT_DETAIL.first_run,
      DESKTOP_EVENT_DETAIL.vision,
    ]),
  })
  .strict()
  .refine((m) => DESKTOP_EVENT_DETAIL[m.event].safeParse(m.detail).success, { message: 'detail does not match the event', path: ['detail'] });
export type AuditEventMessage = z.infer<typeof AuditEventMessage>;

/*
 * Renderer ↔ main (the "Backup" dialog only; handled by the desktop's main process, never forwarded to the daemon).
 */
export const BackupPhase = z.enum(['snapshot', 'copy', 'verify', 'retention', 'validate', 'stopping', 'swapping', 'starting']);
export type BackupPhase = z.infer<typeof BackupPhase>;
/** Read from the backup's database in read-only mode, for the confirmation screen. */
export const BackupCounts = z.object({ sessions: count, tasks: count, memories: count }).strict();
export type BackupCounts = z.infer<typeof BackupCounts>;
export const BackupOutcome = z
  .object({ at: ts, ok: z.boolean(), bytes: count.optional(), files: count.optional(), recordings: z.boolean().optional(), code: BackupCode.optional(), folder: folder.optional() })
  .strict();
export type BackupOutcome = z.infer<typeof BackupOutcome>;
export const RestoreOutcome = z.object({ at: ts, ok: z.boolean(), code: BackupCode.optional() }).strict();
export type RestoreOutcome = z.infer<typeof RestoreOutcome>;
/** A validated backup waiting for the typed confirmation; `id` ties the confirmation to this very pick. */
export const RestorePending = z
  .object({
    id: z.string().regex(/^[0-9a-f]{16}$/),
    folder,
    backupAt: ts,
    appVersion: z.string().max(64),
    userVersion: count,
    counts: BackupCounts,
    recordings: z.boolean(),
    /**
     * Worker sessions running right now (list_sessions at the pick, status not terminal, the brain not counted): the
     * restore stops the daemon and they end. Additive: absent when the listing failed.
     */
    activeSessions: count.optional(),
  })
  .strict();
export type RestorePending = z.infer<typeof RestorePending>;
export const BackupAuto = z.object({ enabled: z.boolean(), folder: folder.optional(), lastRunAt: ts.optional() }).strict();
export type BackupAuto = z.infer<typeof BackupAuto>;
/** Push main → renderer `backup_state`: what the dialog shows (never an optimistic value). */
export const BackupState = z
  .object({
    busy: z.enum(['backup', 'restore']).optional(),
    phase: BackupPhase.optional(),
    lastBackup: BackupOutcome.optional(),
    lastRestore: RestoreOutcome.optional(),
    auto: BackupAuto,
    pending: RestorePending.optional(),
    /** restore-aside-* folders still on disk (data dir + profile). */
    asides: count,
    /** The last refusal to show (cleared by the next action). */
    error: BackupCode.optional(),
  })
  .strict();
export type BackupState = z.infer<typeof BackupState>;

/** The typed confirmation (spec §3): the only way a restore runs. */
export const RESTORE_WORD = 'restaurar';

export const BackupRunRequest = z.object({ type: z.literal('backup_run'), recordings: z.boolean() }).strict();
export const BackupAutoSetRequest = z.object({ type: z.literal('backup_auto_set'), enabled: z.boolean() }).strict();
export const BackupAutoFolderRequest = z.object({ type: z.literal('backup_auto_folder') }).strict();
export const RestorePickRequest = z.object({ type: z.literal('restore_pick') }).strict();
export const RestoreConfirmRequest = z
  .object({ type: z.literal('restore_confirm'), pendingId: z.string().regex(/^[0-9a-f]{16}$/), word: z.literal(RESTORE_WORD) })
  .strict();
export const RestoreCancelRequest = z.object({ type: z.literal('restore_cancel') }).strict();
/**
 * "Apagar cópias antigas". After a restore whose undo did not finish (`lastRestore.code === 'rollback_incomplete'`) the
 * asides hold the user's current files: main then deletes only with `confirm: true` (the dialog's second, explicit click).
 */
export const RestoreAsideDeleteRequest = z.object({ type: z.literal('restore_aside_delete'), confirm: z.boolean().optional() }).strict();
export const BackupRendererRequest = z.discriminatedUnion('type', [
  BackupRunRequest,
  BackupAutoSetRequest,
  BackupAutoFolderRequest,
  RestorePickRequest,
  RestoreConfirmRequest,
  RestoreCancelRequest,
  RestoreAsideDeleteRequest,
]);
export type BackupRendererRequest = z.infer<typeof BackupRendererRequest>;
