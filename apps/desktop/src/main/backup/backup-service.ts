import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type BackupCode,
  type BackupPhase,
  type BackupState,
  type DesktopEventDetail,
  type DesktopEventName,
  type Health,
  PROTOCOL_VERSION,
  RESTORE_WORD,
  type RestorePending,
  type SessionInfo,
  type SnapshotResult,
  TERMINAL_STATUSES,
} from '@jarbas/protocol';
import type { Clock } from '@jarbas/voice';
import type { BackupRendererMessage, MainToRenderer } from '../../shared/ipc';
import type { Log } from '../layout-store';
import { realLocation } from '../voice/fake-gate';
import { BACKUP_AUTO_CHECK_MS, autoBackupDue, pruneBackups } from './auto';
import { createBackup } from './create';
import { BackupError, isForbiddenFolder } from './manifest';
import { type RestorePlan, applyRestore, deleteAsides, listAsides, planRestore, quarantinePartial, recordingsAsidePath, recoverAsides, restoreAsideDirs } from './restore';
import { type BackupPrefs, BackupPrefsStore, DEFAULT_BACKUP_PREFS } from './store';

export interface BackupBridge {
  snapshotDb(): Promise<SnapshotResult>;
  health(): Promise<Health>;
  /** The daemon's sessions (list_sessions): the confirmation shows how many live ones the restore ends. */
  listSessions(): Promise<readonly SessionInfo[]>;
  auditEvent<E extends DesktopEventName>(event: E, detail: DesktopEventDetail[E]): Promise<void>;
  /** The renderer channel (Bridge.send): validated and credential-scanned there. */
  send(msg: MainToRenderer): boolean;
  /** Drops the control connection and shows `detail` on the renderer's overlay while the daemon is replaced. */
  detach(detail: string): void;
}
export interface BackupDaemon {
  /** Graceful stop of OUR daemon (DaemonSupervisor.stop). */
  stop(): Promise<void>;
  /** Starts it again (index.ts startDaemon); the supervisor reports `ready` to the Bridge. */
  start(): void;
  /**
   * The daemon must NOT start (an interrupted/undone restore left no `jarbas.db`: a fresh empty one would hide the
   * user's data): the connection stays in error with `detail` (index.ts: Bridge.detach('error', detail)).
   */
  fail(detail: string): void;
  /** False for a daemon this app did not start (pairing): it cannot be stopped from here. */
  isOwn(): boolean;
}
export interface BackupServiceOptions {
  dataDir: string;
  /** Electron's profile dir: backup.json lives here, next to voice-settings.json. */
  userDataDir: string;
  /** `<home>/jarbas-wakeword-recordings`; absent: recordings never go in or out. */
  recordingsDir?: string | undefined;
  /** Never a destination/source (isForbiddenFolder): the repo root, the data dir, the profile, the recordings root (added here too). */
  forbidden: readonly string[];
  appVersion: string;
  /** Suggested in the native dialog (~/Documents/Jarbas Backups); never written to without a pick. */
  defaultDir: string;
  bridge: BackupBridge;
  daemon: BackupDaemon;
  /** Native folder picker (dialog.showOpenDialog in main); undefined when cancelled. */
  pickFolder(o: { title: string; defaultPath: string }): Promise<string | undefined>;
  /**
   * Before the daemon stops: the voice (its window, Piper, the assistant — they hold jarbas-user.onnx and the recordings)
   * and the routines (their scheduler, their pending saves) let go of the files the swap replaces. False: something is
   * busy (a wake-word training) — nothing was touched and the restore is refused as `busy`.
   */
  pause(): Promise<boolean>;
  /** A restore that did not go through after `pause` (refused, failed, rolled back): voice and routines start again from disk. */
  resume(): Promise<void>;
  /** After the files were swapped, before the daemon restarts: voice/routines prefs reloaded, the page reloaded. */
  afterRestore(): Promise<void>;
  /** Tests: the pause between retries of a rename held by another process (applyRestore's default otherwise). */
  restoreRetryDelayMs?: number | undefined;
  clock?: Clock;
  log: Log;
}

/**
 * BackupDaemon.stop for the real supervisor: its stop() may resolve with the child still alive (the exit racing the
 * wait after the kill) and never rejects. A daemon still alive afterwards is an error here, so the restore stops with
 * `stop_failed` before any file moves (and the daemon is started again).
 */
export function verifiedStop<I>(supervisor: { stop(): Promise<void>; isAlive(info: I): boolean } | undefined, info: () => I | undefined): () => Promise<void> {
  return async () => {
    if (!supervisor) throw new Error('sem supervisor');
    await supervisor.stop();
    const i = info();
    if (i !== undefined && supervisor.isAlive(i)) throw new Error('o Jarbas ainda está rodando');
  };
}

const NO_CONNECTION = 'sem conexão com o Jarbas';
const LOST = 'conexão perdida';
const AUDIT_QUEUE_MAX = 50;
export const RESTORING_DETAIL = 'restaurando o backup…';
/** The connection overlay when a restore left no database in place: the daemon is not started (fixed PT-BR text). */
export const INTERRUPTED_DETAIL = 'restauração interrompida: os seus arquivos estão nas cópias antigas';
/** The same, when no old copy (restore-aside) is left to bring the database back from. */
export const INTERRUPTED_NO_ASIDES_DETAIL =
  'restauração interrompida e sem cópias antigas: o banco do Jarbas não está no lugar; copie o data/jarbas.db de um backup para a pasta de dados e tente de novo';
const DB_FILE = 'jarbas.db';
const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
/** What a log may say about an error: its errno or code, else its class name — never its message (fs messages carry paths). */
const errCode = (e: unknown): string => {
  if (e instanceof BackupError) return e.code;
  const c = (e as NodeJS.ErrnoException | undefined)?.code;
  if (typeof c === 'string' && /^[A-Z0-9_]{1,32}$/.test(c)) return c;
  return e instanceof Error ? e.name.slice(0, 40) : 'unknown';
};
const codeOf = (e: unknown): BackupCode => (e instanceof BackupError ? e.code : 'unexpected');
type Pending = { id: string; plan: RestorePlan; activeSessions?: number | undefined };
type AuditEntry = { [E in DesktopEventName]: { event: E; detail: DesktopEventDetail[E] } }[DesktopEventName];

const pendingView = (p: Pending): RestorePending => ({
  id: p.id,
  folder: p.plan.folder,
  backupAt: p.plan.manifest.createdAt,
  appVersion: p.plan.manifest.appVersion,
  userVersion: p.plan.manifest.db.userVersion,
  counts: p.plan.counts,
  recordings: p.plan.manifest.recordings,
  ...(p.activeSessions !== undefined ? { activeSessions: p.activeSessions } : {}),
});

/**
 * Main's backup hub (spec 3S-1 §3): owns backup.json, receives the "Backup" dialog's messages (Bridge.onBackup, main
 * frame only), runs backups (createBackup) and restores (planRestore → typed confirmation → voice/routines paused →
 * daemon stop → applyRestore → prefs reloaded → daemon start), the daily automatic backup, and audits every outcome
 * through the daemon as `audit_event` (codes and counts only), queued while the daemon is down. Folders only ever come
 * from the native picker; the renderer never sends a path. Logs carry codes only (never an fs error's text: paths).
 */
export class BackupService {
  readonly #o: BackupServiceOptions;
  readonly #clock: Clock;
  readonly #store: BackupPrefsStore;
  #prefs: BackupPrefs = DEFAULT_BACKUP_PREFS;
  #loaded = false;
  #closed = false;
  #connOpen = false;
  #busy: 'backup' | 'restore' | undefined;
  #phase: BackupPhase | undefined;
  #error: BackupCode | undefined;
  #pending: Pending | undefined;
  #asides = 0;
  #picking = false;
  readonly #audit: AuditEntry[] = [];
  /** The flush in flight (one at a time; later calls wait for it). */
  #flushing: Promise<void> | undefined;
  #flushAgain = false;
  /** Settles when the restore in flight is over (close() waits for it). */
  #restoring: Promise<void> | undefined;
  #tick: (() => void) | undefined;
  #lastEmitted = '';
  /** A restore left no jarbas.db in place: the daemon is held (mayStartDaemon) until the file is back. */
  #daemonHeld = false;
  #heldDetail = INTERRUPTED_DETAIL;
  /** The configured list plus the recordings root (never a destination/source either). */
  readonly #forbidden: readonly string[];

  constructor(o: BackupServiceOptions) {
    this.#o = o;
    this.#clock = o.clock ?? realClock;
    this.#store = new BackupPrefsStore(path.join(o.userDataDir, 'backup.json'), o.log);
    this.#forbidden = o.recordingsDir !== undefined ? [...o.forbidden, o.recordingsDir] : [...o.forbidden];
  }

  get state(): BackupState {
    return {
      ...(this.#busy !== undefined ? { busy: this.#busy } : {}),
      ...(this.#phase !== undefined ? { phase: this.#phase } : {}),
      ...(this.#prefs.lastBackup ? { lastBackup: { ...this.#prefs.lastBackup } } : {}),
      ...(this.#prefs.lastRestore ? { lastRestore: { ...this.#prefs.lastRestore } } : {}),
      auto: { ...this.#prefs.auto },
      ...(this.#pending ? { pending: pendingView(this.#pending) } : {}),
      asides: this.#asides,
      ...(this.#error !== undefined ? { error: this.#error } : {}),
    };
  }

  /**
   * Loads backup.json, recovers an interrupted restore (its in-progress marker), counts the aside folders, emits, starts
   * the 30 s checks. index.ts awaits it BEFORE the daemon (and voice/routines) start. Resolves false when the daemon must
   * not start (the interrupted restore left no jarbas.db; `daemon.fail` was called).
   */
  async start(): Promise<boolean> {
    this.#prefs = await this.#store.load();
    if (this.#closed) return this.mayStartDaemon();
    if (this.#prefs.restoreInProgress !== undefined) await this.#recoverInterrupted(this.#prefs.restoreInProgress);
    if (this.#closed) return this.mayStartDaemon();
    // the no-blind-start hold survives a restart: a restore whose undo did not finish and no database in place
    if (this.#prefs.lastRestore?.code === 'rollback_incomplete' && !this.#dbPresent()) await this.#holdDaemon();
    if (this.#closed) return this.mayStartDaemon();
    this.#asides = await this.#countAsides();
    if (this.#closed) return this.mayStartDaemon();
    this.#loaded = true;
    this.#emit();
    this.#scheduleTick();
    return this.mayStartDaemon();
  }

  /**
   * False while a restore left no jarbas.db (the daemon would create an empty one over the user's data): index.ts's
   * startDaemon checks it on every start (first start, retry, takeover). Re-checked on disk: the file put back by hand
   * frees it.
   */
  mayStartDaemon(): boolean {
    if (this.#daemonHeld && this.#dbPresent()) this.#daemonHeld = false;
    return !this.#daemonHeld;
  }

  #dbPresent(): boolean {
    try {
      fs.lstatSync(path.join(this.#o.dataDir, DB_FILE));
      return true;
    } catch {
      return false;
    }
  }

  /** The overlay text while the daemon is held (index.ts's startDaemon gate repeats it on a retry). */
  get heldDetail(): string {
    return this.#heldDetail;
  }

  /** After a restore stopped the daemon: started only with jarbas.db in place, else held with the fixed error text. */
  async #startDaemonIfDb(): Promise<void> {
    if (this.#dbPresent()) {
      this.#daemonHeld = false;
      this.#o.daemon.start();
      return;
    }
    await this.#holdDaemon();
  }

  /** No jarbas.db after a restore: the daemon is not started; the text says whether old copies exist to bring it back. */
  async #holdDaemon(): Promise<void> {
    this.#daemonHeld = true;
    this.#heldDetail = (await this.#countAsides()) > 0 ? INTERRUPTED_DETAIL : INTERRUPTED_NO_ASIDES_DETAIL;
    this.#o.log('backup: no database in place after the restore; the daemon is not started', { code: 'restore_db_missing' });
    this.#o.daemon.fail(this.#heldDetail);
  }

  /**
   * The marker survived: the restore was interrupted between the stop and its outcome (crash, kill, the quit cap).
   * - `phase: 'copied'` (every backup file was in place): nothing is moved back — the conservative case (warning,
   *   two-step delete; the daemon may start).
   * - otherwise, with the data aside on disk (the copy had not finished): a full rollback — the candidate files now in
   *   place that have an original in the aside go to `restore-partial-<at>` (never deleted), then the asides come back
   *   (database unit first).
   * - otherwise (nothing moved yet): only the asides, if the database is missing.
   * The outcome is `rollback_incomplete` whenever files may be out of place; the marker stays while jarbas.db is still
   * missing (the next start tries again), and start() then holds the daemon.
   */
  async #recoverInterrupted(marker: { at: number; asides: string[]; phase?: 'copied' | undefined }): Promise<void> {
    // the recordings only when that restore moved them (its marker lists their sibling aside)
    const recordings = this.#o.recordingsDir !== undefined && marker.asides.includes(recordingsAsidePath(this.#o.recordingsDir, marker.at));
    const opts = {
      dataDir: this.#o.dataDir,
      userDataDir: this.#o.userDataDir,
      ...(recordings ? { recordingsDir: this.#o.recordingsDir } : {}),
      at: marker.at,
      now: () => this.#clock.now(),
      log: this.#o.log,
      ...(this.#o.restoreRetryDelayMs !== undefined ? { retryDelayMs: this.#o.restoreRetryDelayMs } : {}),
    };
    const dirs = restoreAsideDirs({ dataDir: this.#o.dataDir, userDataDir: this.#o.userDataDir, ...(recordings ? { recordingsDir: this.#o.recordingsDir } : {}) }, marker.at);
    const dbMissing = !this.#dbPresent();
    const copyUnfinished = marker.phase !== 'copied' && fs.existsSync(dirs[0]!);
    try {
      if (copyUnfinished) {
        const q = await quarantinePartial(opts);
        const r = await recoverAsides(opts);
        this.#o.log('backup: interrupted restore rolled back', { code: 'restore_interrupted', partial: q.moved, restored: r.restored, incomplete: q.incomplete || r.incomplete });
      } else if (dbMissing && marker.phase !== 'copied') {
        const r = await recoverAsides(opts);
        this.#o.log('backup: interrupted restore recovered from the aside folders', { code: 'restore_interrupted', restored: r.restored, incomplete: r.incomplete });
      }
    } catch (e) {
      this.#o.log('backup: interrupted restore recovery failed', { code: errCode(e) });
    }
    const left = dirs.filter((d) => fs.existsSync(d));
    // nothing moved and the database in place: the interruption came before any file moved
    const code: BackupCode = marker.phase === 'copied' || copyUnfinished || dbMissing || left.length > 0 ? 'rollback_incomplete' : 'swap_failed';
    this.#o.log('backup: an interrupted restore was found at start', { code });
    const already = this.#prefs.lastRestore?.at === marker.at && this.#prefs.lastRestore.code === code;
    const { restoreInProgress: _marker, ...rest } = this.#prefs;
    // without a database the marker stays: the next start tries the recovery again
    this.#prefs = { ...(this.#dbPresent() ? rest : this.#prefs), lastRestore: { at: marker.at, ok: false, code } };
    this.#error = code;
    await this.#save();
    if (!already) this.#record('restore_failed', { code });
  }

  /** The "Backup" dialog (main frame only, strict schema: the Bridge already checked both). */
  onRenderer(msg: BackupRendererMessage): void {
    if (!this.#loaded || this.#closed) return;
    switch (msg.type) {
      case 'backup_run':
        void this.#pickAndBackup(msg.recordings).catch((e) => this.#o.log('backup: run failed', { code: errCode(e) }));
        return;
      case 'backup_auto_set':
        void this.#setAuto(msg.enabled).catch((e) => this.#o.log('backup: auto setting failed', { code: errCode(e) }));
        return;
      case 'backup_auto_folder':
        void this.#pickAutoFolder().catch((e) => this.#o.log('backup: auto folder failed', { code: errCode(e) }));
        return;
      case 'restore_pick':
        void this.#pickRestore().catch((e) => this.#o.log('backup: restore pick failed', { code: errCode(e) }));
        return;
      case 'restore_confirm':
        // the literal word again (the schema already holds it: belt and braces); the id ties the click to the plan the user saw
        if (msg.word !== RESTORE_WORD) {
          this.#o.log('backup: restore_confirm without the typed word ignored');
          return;
        }
        void this.#confirmRestore(msg.pendingId).catch((e) => this.#o.log('backup: restore failed unexpectedly', { code: errCode(e) }));
        return;
      case 'restore_cancel':
        if (this.#busy === 'restore') return;
        this.#pending = undefined;
        this.#emit();
        return;
      case 'restore_aside_delete':
        // after an undo that did not finish the asides hold the user's current files: only the dialog's second,
        // explicit click (confirm: true) deletes them
        if (this.#prefs.lastRestore?.code === 'rollback_incomplete' && msg.confirm !== true) {
          this.#o.log('backup: aside delete after rollback_incomplete without confirm ignored');
          return;
        }
        void this.#deleteAsides().catch((e) => this.#o.log('backup: aside delete failed', { code: errCode(e) }));
        return;
    }
  }

  /** The control connection opened: the queued audit goes, the state is sent again, a due daily backup may run. */
  onDaemonConnected(): void {
    if (this.#closed) return;
    this.#connOpen = true;
    void this.#flushAudit();
    this.resend();
    this.#runAutoCheck();
  }

  /** The control connection left 'open': no daily backup is stamped or run until it opens again. */
  onDaemonDisconnected(): void {
    this.#connOpen = false;
  }

  /** The renderer reloaded: repeat the state. */
  resend(): void {
    this.#lastEmitted = '';
    this.#emit();
  }

  /**
   * App quitting: no new action, no tick. Resolves once a restore in flight has finished (files swapped or put back;
   * bounded by applyRestore's retries and rollback budget): quitting in the middle would leave a half swap.
   */
  close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#tick?.();
      this.#tick = undefined;
    }
    return this.#restoring ?? Promise.resolve();
  }

  /** One backup into `dest` (the dialog's pick or the automatic folder). True when it succeeded. */
  async backupNow(dest: string, recordings: boolean): Promise<boolean> {
    return (await this.#backup(dest, recordings)) === undefined;
  }

  // ---- internals ----

  /** undefined when the backup succeeded, else the code it stopped with (`busy`: refused, nothing recorded). */
  async #backup(dest: string, recordings: boolean): Promise<BackupCode | undefined> {
    if (this.#busy !== undefined) {
      this.#refuse('busy');
      return 'busy';
    }
    this.#busy = 'backup';
    this.#phase = undefined;
    this.#error = undefined;
    this.#emit();
    const at = this.#clock.now();
    // audited once the outcome is saved and shown (the state never lags behind the audit trail)
    let audit: AuditEntry | undefined;
    try {
      // a folder whose root cannot be resolved (an unplugged drive, a dangling link) is unwritable, not forbidden
      if (path.isAbsolute(dest) && realLocation(dest) === undefined) throw new BackupError('dest_unwritable', 'pasta inacessível');
      // checked here, before anything is written (createBackup checks it again: defence in depth)
      if (isForbiddenFolder(dest, this.#forbidden)) throw new BackupError('dest_forbidden');
      const r = await createBackup({
        dest,
        forbidden: this.#forbidden,
        dataDir: this.#o.dataDir,
        userDataDir: this.#o.userDataDir,
        recordingsDir: this.#o.recordingsDir,
        includeRecordings: recordings,
        appVersion: this.#o.appVersion,
        protocolVersion: PROTOCOL_VERSION,
        snapshot: () => this.#o.bridge.snapshotDb(),
        now: () => this.#clock.now(),
        onPhase: (p) => {
          this.#phase = p;
          this.#emit();
        },
      });
      this.#prefs = { ...this.#prefs, lastBackup: { at, ok: true, bytes: r.bytes, files: r.files, recordings: r.recordings, folder: r.folder } };
      audit = { event: 'backup_created', detail: { bytes: r.bytes, files: r.files, recordings: r.recordings } };
      return undefined;
    } catch (e) {
      const code = codeOf(e);
      // the code only: an fs error's text carries paths
      this.#o.log('backup: failed', { code });
      this.#prefs = { ...this.#prefs, lastBackup: { at, ok: false, code, folder: dest } };
      this.#error = code;
      audit = { event: 'backup_failed', detail: { code } };
      return code;
    } finally {
      this.#busy = undefined;
      this.#phase = undefined;
      await this.#save();
      this.#emit();
      if (audit) this.#record(audit.event, audit.detail as never);
    }
  }

  #refuse(code: BackupCode): void {
    this.#error = code;
    this.#emit();
  }

  /** One native dialog at a time; a failing picker is a cancel. */
  async #pick(title: string): Promise<string | undefined> {
    if (this.#picking) return undefined;
    this.#picking = true;
    try {
      return await this.#o.pickFolder({ title, defaultPath: this.#o.defaultDir });
    } catch (e) {
      this.#o.log('backup: folder picker failed', { code: errCode(e) });
      return undefined;
    } finally {
      this.#picking = false;
    }
  }

  async #pickAndBackup(recordings: boolean): Promise<void> {
    if (this.#busy !== undefined) return this.#refuse('busy');
    const dest = await this.#pick('Pasta do backup');
    if (dest === undefined || this.#closed) return;
    await this.backupNow(dest, recordings);
  }

  /** The daemon's schema version (health): a backup with a newer userVersion is refused before anything stops. */
  async #schemaVersion(): Promise<number> {
    let h: Health;
    try {
      h = await this.#o.bridge.health();
    } catch (e) {
      throw new BackupError('daemon_unavailable', errText(e));
    }
    if (h.schemaVersion === undefined) throw new BackupError('daemon_unavailable', 'sem schemaVersion');
    return h.schemaVersion;
  }

  /** Worker sessions not in a terminal status (the brain not counted, as in the briefing); undefined when the listing fails. */
  async #activeSessions(): Promise<number | undefined> {
    try {
      const list = await this.#o.bridge.listSessions();
      return list.filter((s) => s.role !== 'brain' && !TERMINAL_STATUSES.includes(s.status)).length;
    } catch (e) {
      this.#o.log('backup: session listing failed', { code: errCode(e) });
      return undefined;
    }
  }

  /** "Restaurar de uma pasta…": everything validated now; the plan waits for the typed confirmation. */
  async #pickRestore(): Promise<void> {
    if (this.#busy !== undefined) return this.#refuse('busy');
    const folder = await this.#pick('Pasta do backup a restaurar');
    if (folder === undefined || this.#closed) return;
    // a backup or a restore may have started while the dialog was open
    if (this.#busy !== undefined) return this.#refuse('busy');
    this.#error = undefined;
    this.#pending = undefined;
    try {
      if (isForbiddenFolder(folder, this.#forbidden)) throw new BackupError('source_forbidden');
      const plan = await planRestore(folder, { schemaVersion: await this.#schemaVersion() });
      this.#pending = { id: randomBytes(8).toString('hex'), plan, activeSessions: await this.#activeSessions() };
    } catch (e) {
      const code = codeOf(e);
      this.#o.log('backup: restore pick refused', { code });
      this.#error = code;
      this.#record('restore_failed', { code });
    }
    this.#emit();
  }

  async #confirmRestore(pendingId: string): Promise<void> {
    const pending = this.#pending;
    if (!pending || pending.id !== pendingId) {
      this.#o.log('backup: restore_confirm for an unknown pending id ignored');
      return;
    }
    if (this.#busy !== undefined) return this.#refuse('busy');
    this.#busy = 'restore';
    this.#phase = 'validate';
    this.#error = undefined;
    this.#emit();
    let settled!: () => void;
    this.#restoring = new Promise<void>((r) => (settled = r));
    try {
      await this.#runRestore(pending);
    } finally {
      this.#restoring = undefined;
      settled();
    }
  }

  /** The restore itself (busy already 'restore'); every outcome ends in the `finally` below. */
  async #runRestore(pending: Pending): Promise<void> {
    const at = this.#clock.now();
    let paused = false;
    let stopAttempted = false;
    try {
      // only OUR daemon can be stopped and started again from here (a paired/external one: refused before anything)
      if (!this.#o.daemon.isOwn()) throw new BackupError('daemon_external');
      // the folder is checked again, right now: the manifest the user saw must still be the one there (Review Focus 1)
      const plan = await planRestore(pending.plan.folder, { schemaVersion: await this.#schemaVersion() });
      // the whole manifest (its own digest covers the files only; createdAt/versions are compared here too)
      if (JSON.stringify(plan.manifest) !== JSON.stringify(pending.plan.manifest)) throw new BackupError('manifest_invalid', 'o backup mudou depois da escolha');
      this.#phase = 'stopping';
      this.#emit();
      // voice and routines let go of their files first (a training in flight refuses: busy, nothing touched).
      // A pause that throws may have stopped part of them: resumed like a paused one.
      paused = true;
      if (!(await this.#o.pause())) {
        paused = false;
        throw new BackupError('busy', 'voz ocupada (treino)');
      }
      this.#record('restore_started', { backupAt: plan.manifest.createdAt });
      await this.#flushAudit(); // still connected: it goes now, before the daemon stops
      // the in-progress marker is on disk BEFORE the stop (cleared on every outcome below): a crash, a kill or the quit
      // cap from here on is found at the next start, which puts the asides back before the daemon starts. Not saved:
      // the restore does not go on (nothing stopped, nothing moved)
      const marker = { at, asides: restoreAsideDirs({ dataDir: this.#o.dataDir, userDataDir: this.#o.userDataDir, recordingsDir: plan.manifest.recordings ? this.#o.recordingsDir : undefined }, at) };
      try {
        await this.#store.save({ ...this.#prefs, restoreInProgress: marker });
      } catch (e) {
        throw new BackupError('unexpected', `marcador não gravado: ${errCode(e)}`);
      }
      this.#prefs = { ...this.#prefs, restoreInProgress: marker };
      stopAttempted = true;
      try {
        await this.#o.daemon.stop();
      } catch (e) {
        throw new BackupError('stop_failed', errText(e));
      }
      this.#o.bridge.detach(RESTORING_DETAIL);
      this.#phase = 'swapping';
      this.#emit();
      // never half: applyRestore puts the aside back itself on any failure (rollback_incomplete when it could not)
      await applyRestore({
        plan,
        dataDir: this.#o.dataDir,
        userDataDir: this.#o.userDataDir,
        recordingsDir: this.#o.recordingsDir,
        now: () => this.#clock.now(),
        stamp: at,
        log: this.#o.log,
        ...(this.#o.restoreRetryDelayMs !== undefined ? { retryDelayMs: this.#o.restoreRetryDelayMs } : {}),
      });
      // every backup file is in place: an interruption from here on is not rolled back at the next start
      this.#prefs = { ...this.#prefs, restoreInProgress: { ...marker, phase: 'copied' } };
      await this.#save();
      this.#asides = await this.#countAsides();
      this.#phase = 'starting';
      this.#emit();
      try {
        await this.#o.afterRestore();
      } catch (e) {
        this.#o.log('backup: afterRestore failed', { code: errCode(e) });
      }
      this.#prefs = { ...this.#prefs, lastRestore: { at, ok: true } };
      // a refusal shown meanwhile (a click on "Fazer backup" during the restore: busy) does not outlive the success
      this.#error = undefined;
      this.#record('restore_done', {});
    } catch (e) {
      const code = codeOf(e);
      if (code === 'rollback_incomplete') {
        // the undo did not finish: some current files wait in the aside folders. They are never deleted automatically.
        // Without jarbas.db in place the database unit is tried once more from the aside; the daemon starts (below)
        // only with a database, never blindly over a missing one
        this.#o.log('backup: restore failed and its rollback did not finish; the current files are kept in the aside folders', { code });
        if (stopAttempted && !this.#dbPresent()) {
          try {
            const r = await recoverAsides({
              dataDir: this.#o.dataDir,
              userDataDir: this.#o.userDataDir,
              at,
              dbOnly: true,
              now: () => this.#clock.now(),
              log: this.#o.log,
              ...(this.#o.restoreRetryDelayMs !== undefined ? { retryDelayMs: this.#o.restoreRetryDelayMs } : {}),
            });
            this.#o.log('backup: database put back from the aside folder', { code: 'restore_db_recovery', restored: r.restored, incomplete: r.incomplete });
          } catch (re) {
            this.#o.log('backup: database put back failed', { code: errCode(re) });
          }
        }
      } else this.#o.log('backup: restore failed', { code });
      this.#prefs = { ...this.#prefs, lastRestore: { at, ok: false, code } };
      this.#error = code;
      this.#asides = await this.#countAsides();
      this.#record('restore_failed', { code });
      // voice and routines come back on the files that are there now (the originals, after a rollback)
      if (paused) {
        try {
          await this.#o.resume();
        } catch (re) {
          this.#o.log('backup: resume after a failed restore failed', { code: errCode(re) });
        }
      }
    } finally {
      this.#pending = undefined;
      this.#busy = undefined;
      this.#phase = undefined;
      // every outcome settled (done, failed, rolled back): the in-progress marker goes with this save — unless the
      // database is missing after a stop, so the next start runs the recovery again (and holds the daemon)
      if (!(stopAttempted && !this.#dbPresent())) {
        const { restoreInProgress: _marker, ...rest } = this.#prefs;
        this.#prefs = rest;
      }
      await this.#save();
      // once a stop was attempted the daemon comes back, also after a failure — but only with jarbas.db in place
      // (otherwise the connection stays in error with the fixed text: never a fresh empty database over the user's)
      if (stopAttempted) await this.#startDaemonIfDb();
      this.#emit();
    }
  }

  async #deleteAsides(): Promise<void> {
    if (this.#busy !== undefined) return this.#refuse('busy');
    try {
      await deleteAsides(this.#o.dataDir, this.#o.userDataDir, this.#o.recordingsDir);
    } catch (e) {
      this.#o.log('backup: could not delete the aside folders', { code: errCode(e) });
    }
    this.#asides = await this.#countAsides();
    this.#emit();
  }

  async #countAsides(): Promise<number> {
    try {
      return (await listAsides(this.#o.dataDir, this.#o.userDataDir, this.#o.recordingsDir)).length;
    } catch {
      return 0;
    }
  }

  // ---- automatic daily backup ----

  async #setAuto(enabled: boolean): Promise<void> {
    if (enabled && this.#prefs.auto.folder === undefined) {
      const folder = await this.#pick('Pasta do backup automático');
      if (folder === undefined || this.#closed) return this.#emit(); // cancelled: stays off
      if (isForbiddenFolder(folder, this.#forbidden)) return this.#refuse('dest_forbidden');
      this.#prefs = { ...this.#prefs, auto: { ...this.#prefs.auto, enabled: true, folder } };
    } else this.#prefs = { ...this.#prefs, auto: { ...this.#prefs.auto, enabled } };
    this.#error = undefined;
    await this.#save();
    this.#emit();
    if (enabled) this.#runAutoCheck();
  }

  async #pickAutoFolder(): Promise<void> {
    const folder = await this.#pick('Pasta do backup automático');
    if (folder === undefined || this.#closed) return;
    if (isForbiddenFolder(folder, this.#forbidden)) return this.#refuse('dest_forbidden');
    this.#prefs = { ...this.#prefs, auto: { ...this.#prefs.auto, folder } };
    this.#error = undefined;
    await this.#save();
    this.#emit();
  }

  #scheduleTick(): void {
    if (this.#closed) return;
    this.#tick = this.#clock.setTimeout(() => {
      this.#tick = undefined;
      this.#runAutoCheck();
      this.#scheduleTick();
    }, BACKUP_AUTO_CHECK_MS);
  }

  #runAutoCheck(): void {
    void this.#checkAuto().catch((e) => this.#o.log('backup: auto check failed', { code: errCode(e) }));
  }

  /**
   * The 3R daily pattern: lastRunAt stamped (synchronously, then saved) BEFORE the run — a failure (a vanished folder)
   * is not retried every 30 s and a restart never repeats today's. Only with the control connection open, never while busy.
   */
  async #checkAuto(): Promise<void> {
    if (!this.#loaded || this.#closed || !this.#connOpen || this.#busy !== undefined) return;
    const auto = this.#prefs.auto;
    const now = this.#clock.now();
    if (!auto.enabled || auto.folder === undefined || !autoBackupDue(now, auto.lastRunAt)) return;
    const prevRunAt = auto.lastRunAt;
    this.#prefs = { ...this.#prefs, auto: { ...auto, lastRunAt: now } };
    await this.#save();
    if (this.#closed) return;
    if (this.#busy !== undefined) {
      // a dialog's backup or a restore started during the save: today's automatic backup is not spent on it — the
      // stamp goes back and a later tick runs it (nothing audited, no error shown)
      const back = { ...this.#prefs.auto };
      if (prevRunAt !== undefined) back.lastRunAt = prevRunAt;
      else delete back.lastRunAt;
      this.#prefs = { ...this.#prefs, auto: back };
      await this.#save();
      this.#emit();
      return;
    }
    const code = await this.#backup(auto.folder, false);
    this.#record('backup_auto', code === undefined ? { ok: true } : { ok: false, code });
    if (code !== undefined) return;
    try {
      const removed = await pruneBackups(auto.folder);
      if (removed > 0) this.#o.log('backup: old automatic backups removed', { removed });
    } catch (e) {
      this.#o.log('backup: retention failed', { code: errCode(e) });
    }
  }

  // ---- audit (through the daemon, queued while it is down) ----

  #record<E extends DesktopEventName>(event: E, detail: DesktopEventDetail[E]): void {
    if (this.#audit.length >= AUDIT_QUEUE_MAX) this.#audit.shift();
    this.#audit.push({ event, detail } as AuditEntry);
    void this.#flushAudit();
  }

  /**
   * Sends what is queued, in order; stops (keeping the rest) at the first "not connected". A call while a flush runs
   * waits for that flush (which also takes what was queued meanwhile): `restore_started` is really sent before the stop.
   */
  #flushAudit(): Promise<void> {
    if (this.#flushing) {
      // asked again meanwhile (a new entry, the connection opened): one more pass once this one ends
      this.#flushAgain = true;
      return this.#flushing;
    }
    this.#flushAgain = false;
    const run = this.#drainAudit().then(() => {
      this.#flushing = undefined;
      if (this.#flushAgain && this.#audit.length > 0) return this.#flushAudit();
    });
    this.#flushing = run;
    return run;
  }

  /** Stops at "not connected": the rest waits for onDaemonConnected. */
  async #drainAudit(): Promise<void> {
    while (this.#audit.length > 0) {
      const ev = this.#audit.shift()!;
      try {
        await this.#o.bridge.auditEvent(ev.event, ev.detail as never);
      } catch (e) {
        const m = errText(e);
        if (m === NO_CONNECTION || m === LOST) {
          this.#audit.unshift(ev);
          if (this.#audit.length > AUDIT_QUEUE_MAX) this.#audit.shift();
          return;
        }
        this.#o.log('backup: audit event refused by the daemon', { event: ev.event });
      }
    }
  }

  async #save(): Promise<void> {
    try {
      await this.#store.save(this.#prefs);
    } catch (e) {
      this.#o.log('backup: save failed', { code: errCode(e) });
    }
  }

  #emit(): void {
    if (!this.#loaded || this.#closed) return;
    const state = this.state;
    const key = JSON.stringify(state);
    if (key === this.#lastEmitted) return;
    // remembered only once delivered: a dropped state (no window yet, validation) is sent again next time
    if (this.#o.bridge.send({ type: 'backup_state', state })) this.#lastEmitted = key;
  }
}
