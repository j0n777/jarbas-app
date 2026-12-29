import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BackupState, DesktopEventName, Health, SessionInfo, SnapshotResult } from '@jarbas/protocol';
import type { Clock } from '@jarbas/voice';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackupService, INTERRUPTED_DETAIL, INTERRUPTED_NO_ASIDES_DETAIL, verifiedStop } from '../../src/main/backup/backup-service';
import { manifestDigest, validateBackup } from '../../src/main/backup/manifest';
import { asideName, partialName, recordingsAsidePath, restoreAsideDirs } from '../../src/main/backup/restore';
import type { MainToRenderer } from '../../src/shared/ipc';

class FakeClock implements Clock {
  #now: number;
  #seq = 0;
  readonly #timers = new Map<number, { at: number; fn: () => void }>();
  constructor(start: number) {
    this.#now = start;
  }
  now(): number {
    return this.#now;
  }
  setTimeout(fn: () => void, ms: number): () => void {
    const id = ++this.#seq;
    this.#timers.set(id, { at: this.#now + ms, fn });
    return () => void this.#timers.delete(id);
  }
  advance(ms: number): void {
    const end = this.#now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.#timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.#timers.delete(next[0]);
      this.#now = next[1].at;
      next[1].fn();
    }
    this.#now = end;
  }
}
const dirs: string[] = [];
const services: BackupService[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of services.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 40; i++) await flush();
};
const until = async (fn: () => boolean, what: string) => {
  for (let i = 0; i < 400; i++) {
    if (fn()) return;
    await flush();
  }
  throw new Error(`timeout: ${what}`);
};
const START = new Date(2026, 9, 15, 9, 0, 0, 0).getTime();
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const write = (file: string, data: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
const NO_CONNECTION = 'sem conexão com o Jarbas';
const TOKEN = 'READ-TOKEN-NEVER-IN-A-BACKUP-0123456789';

interface Options {
  external?: boolean;
  connected?: boolean;
  schemaVersion?: number | undefined;
  stopFails?: boolean;
  /** Runs inside daemon.stop() (after the validation, before the swap). */
  onStop?: () => void;
  /** pause() answers false: the voice assistant is training (the restore is refused as busy). */
  pauseRefused?: boolean;
  /** A recordings root under a fake home (recordings go in and out). */
  recordings?: boolean;
  /** daemon.stop() waits for this before it resolves (a restore held in its "stopping" phase). */
  holdStop?: Promise<void>;
  /** Replaces what daemon.stop() does after it is recorded (e.g. the real verifiedStop over a fake supervisor). */
  stopImpl?: () => Promise<void>;
  /** What list_sessions answers (default: none); 'fail': the request throws. */
  sessions?: readonly Partial<SessionInfo>[] | 'fail';
  /** Runs inside afterRestore (after the swap, before the outcome is saved). */
  onAfterRestore?: () => void;
}
function setup(o: Options = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-backup-svc-'));
  dirs.push(base);
  const dataDir = path.join(base, 'data');
  const userDataDir = path.join(dataDir, 'desktop');
  const repoRoot = path.join(base, 'repo');
  const dest = path.join(base, 'Jarbas Backups');
  const autoDir = path.join(base, 'auto');
  const recordingsDir = path.join(base, 'home', 'jarbas-wakeword-recordings');
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.mkdirSync(autoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const db =new DatabaseSync(path.join(dataDir, 'jarbas.db'));
  db.exec("CREATE TABLE sessions (id TEXT); CREATE TABLE tasks (id INTEGER); CREATE TABLE memories (id INTEGER, status TEXT); INSERT INTO memories VALUES (1, 'ativa'); PRAGMA user_version = 9;");
  db.close();
  write(path.join(dataDir, 'run', 'daemon.json'), JSON.stringify({ readToken: TOKEN }));
  write(path.join(userDataDir, 'voice-settings.json'), '{"v":1}');
  write(path.join(userDataDir, 'routines.json'), '{"r":1}');
  if (o.recordings) write(path.join(recordingsDir, '20261015-080000', '01.wav'), 'RIFF-clip-1');
  const clock = new FakeClock(START);
  const toRenderer: MainToRenderer[] = [];
  const events: { event: DesktopEventName; detail: unknown }[] = [];
  const detached: string[] = [];
  const stops: number[] = [];
  const starts: number[] = [];
  /** daemon.fail(detail): the daemon held (no jarbas.db after a restore). */
  const fails: string[] = [];
  /** The order of the side effects of a restore (pause, stop, detach, after, resume, start). */
  const order: string[] = [];
  const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
  let afterRestore = 0;
  let pauses = 0;
  let resumes = 0;
  let connected = o.connected ?? true;
  let snapshotDelay: Promise<void> | undefined;
  let nextPick: string | undefined;
  const svc = new BackupService({
    dataDir,
    userDataDir,
    ...(o.recordings ? { recordingsDir } : {}),
    forbidden: [repoRoot, dataDir, userDataDir],
    appVersion: '0.0.0',
    defaultDir: dest,
    bridge: {
      snapshotDb: async (): Promise<SnapshotResult> => {
        if (!connected) throw new Error(NO_CONNECTION);
        if (snapshotDelay) await snapshotDelay;
        const dir = path.join(dataDir, 'backups');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `snapshot-${Math.random().toString(16).slice(2, 18).padEnd(16, '0')}.sqlite`);
        fs.copyFileSync(path.join(dataDir, 'jarbas.db'), file);
        return { path: file, bytes: fs.statSync(file).size, sha256: sha(file), userVersion: 9, migrations: 9 };
      },
      health: async (): Promise<Health> => {
        if (!connected) throw new Error(NO_CONNECTION);
        return { uptimeMs: 1, activeSessions: 0, lastSeq: 0, protocolVersion: 8, ...('schemaVersion' in o ? (o.schemaVersion !== undefined ? { schemaVersion: o.schemaVersion } : {}) : { schemaVersion: 9 }) };
      },
      listSessions: async () => {
        if (!connected || o.sessions === 'fail') throw new Error(NO_CONNECTION);
        return (o.sessions ?? []) as SessionInfo[];
      },
      auditEvent: async (event, detail) => {
        if (!connected) throw new Error(NO_CONNECTION);
        events.push({ event, detail });
      },
      send: (m) => {
        toRenderer.push(m);
        return true;
      },
      detach: (detail) => {
        order.push('detach');
        detached.push(detail);
      },
    },
    daemon: {
      stop: async () => {
        order.push('stop');
        stops.push(clock.now());
        if (o.holdStop) await o.holdStop;
        if (o.stopImpl) await o.stopImpl();
        if (o.stopFails) throw new Error('parado');
        connected = false;
        o.onStop?.();
      },
      start: () => {
        order.push('start');
        starts.push(clock.now());
      },
      fail: (detail) => {
        order.push('fail');
        fails.push(detail);
      },
      isOwn: () => !(o.external ?? false),
    },
    pickFolder: async () => nextPick,
    pause: async () => {
      order.push('pause');
      pauses++;
      return !o.pauseRefused;
    },
    resume: async () => {
      order.push('resume');
      resumes++;
    },
    afterRestore: async () => {
      order.push('after');
      afterRestore++;
      o.onAfterRestore?.();
    },
    restoreRetryDelayMs: 0,
    clock,
    log: (msg, extra) => void logs.push({ msg, ...(extra !== undefined ? { extra } : {}) }),
  });
  services.push(svc);
  const states = () => toRenderer.filter((m): m is Extract<MainToRenderer, { type: 'backup_state' }> => m.type === 'backup_state').map((m) => m.state);
  const last = (): BackupState => states().at(-1)!;
  const prefs = () => JSON.parse(fs.readFileSync(path.join(userDataDir, 'backup.json'), 'utf8')) as { auto: { enabled: boolean; folder?: string; lastRunAt?: number }; lastBackup?: { ok: boolean; code?: string }; lastRestore?: { ok: boolean; code?: string } };
  const backups = (dir = dest) => fs.readdirSync(dir).filter((n) => n.startsWith('jarbas-backup-')).sort();
  const connect = () => {
    connected = true;
    svc.onDaemonConnected();
  };
  return {
    svc, base, dataDir, userDataDir, repoRoot, dest, autoDir, recordingsDir, clock, toRenderer, events, detached, stops, starts, fails, order, logs, states, last, prefs, backups, connect,
    afterRestore: () => afterRestore,
    pauses: () => pauses,
    resumes: () => resumes,
    pick: (p: string | undefined) => void (nextPick = p),
    holdSnapshot: () => {
      let release!: () => void;
      snapshotDelay = new Promise<void>((r) => (release = r));
      return () => {
        release();
        snapshotDelay = undefined;
      };
    },
  };
}
/** A second app run on the same folders (the same clock): its own fake daemon, nothing connected. */
function reopen(t: { dataDir: string; userDataDir: string; clock: FakeClock }) {
  const starts: number[] = [];
  const fails: string[] = [];
  const down = async (): Promise<never> => {
    throw new Error(NO_CONNECTION);
  };
  const svc = new BackupService({
    dataDir: t.dataDir,
    userDataDir: t.userDataDir,
    forbidden: [t.dataDir, t.userDataDir],
    appVersion: '0.0.0',
    defaultDir: t.dataDir,
    bridge: { snapshotDb: down, health: down, listSessions: down, auditEvent: down, send: () => true, detach: () => {} },
    daemon: { stop: async () => {}, start: () => void starts.push(1), fail: (d) => void fails.push(d), isOwn: () => true },
    pickFolder: async () => undefined,
    pause: async () => true,
    resume: async () => {},
    afterRestore: async () => {},
    restoreRetryDelayMs: 0,
    clock: t.clock,
    log: () => {},
  });
  services.push(svc);
  return { svc, starts, fails };
}
/** Memories in a sqlite file (the user's real database has 1). */
const readCountsOf = (file: string): number => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM memories').get() as { n: number }).n;
  } finally {
    db.close();
  }
};
const walk = (dir: string, rel = ''): string[] => {
  const out: string[] = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...walk(path.join(dir, d.name), r));
    else out.push(r);
  }
  return out.sort();
};
/** No log line carries a path of the test's temporary folder (codes only). */
const noPathInLogs = (t: { base: string; logs: { msg: string; extra?: Record<string, unknown> }[] }) => {
  const text = JSON.stringify(t.logs);
  expect(text).not.toContain(path.basename(t.base));
};

describe('BackupService — backup (spec §3)', () => {
  it('starts with the defaults and emits once; backup_run picks a folder, runs the phases, records and audits', async () => {
    const t = setup();
    await t.svc.start();
    t.connect();
    expect(t.last()).toEqual({ auto: { enabled: false }, asides: 0 });
    t.pick(t.dest);
    t.svc.onRenderer({ type: 'backup_run', recordings: false });
    await until(() => t.last().lastBackup !== undefined, 'backup done');
    const phases = t.states().map((s) => `${s.busy ?? '-'}:${s.phase ?? '-'}`);
    // (the two leading '-:-' are start() and the resend of onDaemonConnected)
    expect(phases.slice(-5)).toEqual(['backup:-', 'backup:snapshot', 'backup:copy', 'backup:verify', '-:-']);
    const folder = path.join(t.dest, t.backups()[0]!);
    expect(t.last().lastBackup).toEqual({ at: START, ok: true, bytes: expect.any(Number), files: 3, recordings: false, folder });
    expect(t.last().error).toBeUndefined();
    await validateBackup(folder, { schemaVersion: 9 });
    expect(walk(folder)).toEqual(['data/jarbas.db', 'manifest.json', 'profile/routines.json', 'profile/voice-settings.json']);
    for (const f of walk(folder)) expect(fs.readFileSync(path.join(folder, f), 'latin1')).not.toContain(TOKEN);
    expect(fs.readdirSync(path.join(t.dataDir, 'backups'))).toEqual([]);
    expect(t.events).toEqual([{ event: 'backup_created', detail: { bytes: t.last().lastBackup!.bytes, files: 3, recordings: false } }]);
    expect(t.prefs().lastBackup).toMatchObject({ ok: true });
  });

  it('a cancelled picker does nothing (no audit, no error); a forbidden folder is refused and audited', async () => {
    const t = setup();
    await t.svc.start();
    t.connect();
    t.pick(undefined);
    t.svc.onRenderer({ type: 'backup_run', recordings: false });
    await settle();
    expect(t.events).toEqual([]);
    expect(t.last()).toEqual({ auto: { enabled: false }, asides: 0 });
    const bads = [t.dataDir, path.join(t.dataDir, 'backups'), t.userDataDir, path.join(t.repoRoot, 'docs')];
    for (const [i, bad] of bads.entries()) {
      t.pick(bad);
      t.svc.onRenderer({ type: 'backup_run', recordings: false });
      await until(() => t.events.length === i + 1, `refused ${i}`);
      expect(t.last().error).toBe('dest_forbidden');
      expect(t.last().lastBackup).toMatchObject({ ok: false, code: 'dest_forbidden' });
      expect(t.events.at(-1)).toEqual({ event: 'backup_failed', detail: { code: 'dest_forbidden' } });
      expect(fs.existsSync(path.join(t.dataDir, 'backups'))).toBe(false);
    }
    expect(t.events).toHaveLength(4);
    noPathInLogs(t);
  });

  it('busy: a second backup_run while one runs is refused with "busy" and runs nothing', async () => {
    const t = setup();
    await t.svc.start();
    t.connect();
    const release = t.holdSnapshot();
    t.pick(t.dest);
    t.svc.onRenderer({ type: 'backup_run', recordings: false });
    await until(() => t.last().busy === 'backup', 'running');
    t.svc.onRenderer({ type: 'backup_run', recordings: true });
    await until(() => t.last().error === 'busy', 'busy');
    // a restore cannot start meanwhile either
    t.svc.onRenderer({ type: 'restore_pick' });
    await settle();
    expect(t.last().pending).toBeUndefined();
    release();
    await until(() => t.last().busy === undefined && t.last().lastBackup !== undefined, 'done');
    expect(t.backups()).toHaveLength(1);
    expect(t.events.map((e) => e.event)).toEqual(['backup_created']);
  });

  it('while disconnected the audit waits in a queue and goes when the connection opens; the snapshot fails (snapshot_failed)', async () => {
    const t = setup({ connected: false });
    await t.svc.start();
    t.pick(t.dest);
    expect(await t.svc.backupNow(t.dest, false)).toBe(false);
    expect(t.last().lastBackup).toMatchObject({ ok: false, code: 'snapshot_failed' });
    expect(t.events).toEqual([]);
    t.connect();
    await until(() => t.events.length === 1, 'flushed');
    expect(t.events).toEqual([{ event: 'backup_failed', detail: { code: 'snapshot_failed' } }]);
    noPathInLogs(t);
  });

  it('the audit queue keeps the newest 50 while disconnected (the oldest dropped)', async () => {
    const t = setup({ connected: false });
    await t.svc.start();
    for (let i = 0; i < 52; i++) {
      t.clock.advance(1000);
      expect(await t.svc.backupNow(t.dest, false)).toBe(false);
    }
    t.connect();
    await until(() => t.events.length === 50, 'flushed');
    await settle();
    expect(t.events).toHaveLength(50);
  });
});

describe('BackupService — restore (spec §3/§5)', () => {
  /** A backup made by the service itself, then the machine changed. */
  async function withBackup(o: Options = {}) {
    const t = setup(o);
    await t.svc.start();
    t.connect();
    expect(await t.svc.backupNow(t.dest, o.recordings ?? false)).toBe(true);
    const folder = path.join(t.dest, t.backups()[0]!);
    write(path.join(t.userDataDir, 'voice-settings.json'), '{"v":2}');
    write(path.join(t.userDataDir, 'layout.json'), '{"later":true}');
    t.events.length = 0;
    return { ...t, folder };
  }
  async function pickAndConfirm(t: Awaited<ReturnType<typeof withBackup>>) {
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    t.svc.onRenderer({ type: 'restore_confirm', pendingId: t.last().pending!.id, word: 'restaurar' });
    await until(() => t.last().lastRestore !== undefined, 'restore over');
  }

  it('restore_pick validates and shows the counts; restore_confirm stops, swaps, reloads, restarts, audits in order', async () => {
    const t = await withBackup();
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    const pending = t.last().pending!;
    expect(pending).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), folder: t.folder, backupAt: START, appVersion: '0.0.0', userVersion: 9, counts: { sessions: 0, tasks: 0, memories: 1 }, recordings: false, activeSessions: 0 });
    expect(t.events).toEqual([]);
    // an unknown id is ignored
    t.svc.onRenderer({ type: 'restore_confirm', pendingId: 'ffffffffffffffff', word: 'restaurar' });
    await settle();
    expect(t.stops).toEqual([]);
    expect(t.last().pending).toEqual(pending);
    t.svc.onRenderer({ type: 'restore_confirm', pendingId: pending.id, word: 'restaurar' });
    await until(() => t.last().lastRestore !== undefined, 'restored');
    expect(t.events[0]).toEqual({ event: 'restore_started', detail: { backupAt: START } }); // sent before the stop
    expect(t.stops).toEqual([START]);
    expect(t.detached).toEqual(['restaurando o backup…']);
    expect(t.afterRestore()).toBe(1);
    expect(t.starts).toEqual([START]);
    // voice and routines let go of their files before the daemon stops; after the swap afterRestore reloads them
    expect(t.order).toEqual(['pause', 'stop', 'detach', 'after', 'start']);
    expect(fs.readFileSync(path.join(t.userDataDir, 'voice-settings.json'), 'utf8')).toBe('{"v":1}');
    expect(fs.existsSync(path.join(t.userDataDir, 'layout.json'))).toBe(false);
    expect(t.last()).toMatchObject({ lastRestore: { at: START, ok: true }, asides: 2 });
    expect(t.last().busy).toBeUndefined();
    expect(t.last().pending).toBeUndefined();
    const phases = t.states().map((s) => `${s.busy ?? '-'}:${s.phase ?? '-'}`).filter((p) => p.startsWith('restore'));
    expect(phases).toEqual(['restore:validate', 'restore:stopping', 'restore:swapping', 'restore:starting']);
    expect(fs.readFileSync(path.join(t.dataDir, asideName(START), 'jarbas.db')).length).toBeGreaterThan(0);
    // restore_done waited for the connection (the daemon was down), then went
    expect(t.events.map((e) => e.event)).toEqual(['restore_started']);
    t.connect();
    await until(() => t.events.length === 2, 'restore_done');
    expect(t.events[1]).toEqual({ event: 'restore_done', detail: {} });
    expect(t.prefs().lastRestore).toEqual({ at: START, ok: true });
    // restore_aside_delete
    t.svc.onRenderer({ type: 'restore_aside_delete' });
    await until(() => t.last().asides === 0, 'asides gone');
    expect(fs.existsSync(path.join(t.dataDir, asideName(START)))).toBe(false);
    noPathInLogs(t);
  });

  it('restore_confirm without the literal word is ignored by the service too (the schema is not the only check)', async () => {
    const t = await withBackup();
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    const id = t.last().pending!.id;
    for (const word of ['sim', 'Restaurar', ' restaurar', '']) t.svc.onRenderer({ type: 'restore_confirm', pendingId: id, word } as never);
    await settle();
    expect(t.order).toEqual([]);
    expect(t.last().pending?.id).toBe(id);
    expect(t.events).toEqual([]);
  });

  it('with recordings: the recordings come back, their aside is the sibling folder, counted and deleted with the others', async () => {
    const t = await withBackup({ recordings: true });
    write(path.join(t.recordingsDir, '20261015-100000', '01.wav'), 'RIFF-later');
    await pickAndConfirm(t);
    expect(t.last().lastRestore).toEqual({ at: START, ok: true });
    expect(walk(t.recordingsDir)).toEqual(['20261015-080000/01.wav']);
    const recAside = recordingsAsidePath(t.recordingsDir, START);
    expect(walk(recAside)).toEqual(['20261015-080000/01.wav', '20261015-100000/01.wav']);
    expect(t.last().asides).toBe(3);
    t.svc.onRenderer({ type: 'restore_aside_delete' });
    await until(() => t.last().asides === 0, 'asides gone');
    expect(fs.existsSync(recAside)).toBe(false);
    expect(fs.existsSync(t.recordingsDir)).toBe(true);
  });

  it('restore_pick: a forbidden source, a newer backup, an invalid folder or no schemaVersion → error + restore_failed, no pending', async () => {
    const t = await withBackup();
    const newer = path.join(t.base, 'newer');
    fs.cpSync(t.folder, newer, { recursive: true });
    const m = JSON.parse(fs.readFileSync(path.join(newer, 'manifest.json'), 'utf8')) as { db: { userVersion: number; migrations: number }; files: never[] };
    fs.writeFileSync(path.join(newer, 'manifest.json'), JSON.stringify({ ...m, db: { userVersion: 99, migrations: 99 }, sha256: manifestDigest(m.files) }));
    for (const [folder, code] of [
      [path.join(t.dataDir, 'backups'), 'source_forbidden'],
      [newer, 'newer_version'],
      [t.base, 'manifest_invalid'],
    ] as const) {
      t.pick(folder);
      t.svc.onRenderer({ type: 'restore_pick' });
      await until(() => t.last().error === code, code);
      expect(t.last().pending).toBeUndefined();
      expect(t.events.at(-1)).toEqual({ event: 'restore_failed', detail: { code } });
    }
    const t2 = await withBackup({ schemaVersion: undefined });
    t2.pick(t2.folder);
    t2.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t2.last().error === 'daemon_unavailable', 'no schema');
    expect(t2.last().pending).toBeUndefined();
    noPathInLogs(t);
  });

  it('restore_confirm re-validates the folder: a manifest changed after the pick is refused before the daemon is stopped', async () => {
    const t = await withBackup();
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    const id = t.last().pending!.id;
    // the same folder, another (still valid) manifest: a different createdAt → a different digest
    const m = JSON.parse(fs.readFileSync(path.join(t.folder, 'manifest.json'), 'utf8')) as { createdAt: number };
    fs.writeFileSync(path.join(t.folder, 'manifest.json'), JSON.stringify({ ...m, createdAt: m.createdAt + 1 }));
    t.svc.onRenderer({ type: 'restore_confirm', pendingId: id, word: 'restaurar' });
    await until(() => t.last().lastRestore !== undefined, 'refused');
    expect(t.last().lastRestore).toEqual({ at: START, ok: false, code: 'manifest_invalid' });
    expect(t.stops).toEqual([]);
    expect(t.starts).toEqual([]);
    expect(t.afterRestore()).toBe(0);
    expect(t.order).toEqual([]);
    expect(fs.readFileSync(path.join(t.userDataDir, 'voice-settings.json'), 'utf8')).toBe('{"v":2}');
    expect(t.events).toEqual([{ event: 'restore_failed', detail: { code: 'manifest_invalid' } }]);
    expect(t.last().pending).toBeUndefined();
  });

  it('restore with an external daemon is refused (daemon_external) before anything; backup still works', async () => {
    const t = await withBackup({ external: true });
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    t.svc.onRenderer({ type: 'restore_confirm', pendingId: t.last().pending!.id, word: 'restaurar' });
    await until(() => t.last().lastRestore !== undefined, 'refused');
    expect(t.last().lastRestore).toMatchObject({ ok: false, code: 'daemon_external' });
    expect(t.stops).toEqual([]);
    expect(t.order).toEqual([]);
    expect(t.events).toEqual([{ event: 'restore_failed', detail: { code: 'daemon_external' } }]);
    t.clock.advance(1000); // another second: another folder name
    expect(await t.svc.backupNow(t.dest, false)).toBe(true);
    expect(t.backups()).toHaveLength(2);
  });

  it('the voice assistant busy (pause refused): restore refused as busy before the daemon is touched; nothing to resume', async () => {
    const t = await withBackup({ pauseRefused: true });
    await pickAndConfirm(t);
    expect(t.last().lastRestore).toMatchObject({ ok: false, code: 'busy' });
    expect(t.order).toEqual(['pause']);
    expect(t.events).toEqual([{ event: 'restore_failed', detail: { code: 'busy' } }]);
    expect(fs.readFileSync(path.join(t.userDataDir, 'voice-settings.json'), 'utf8')).toBe('{"v":2}');
  });

  it('a swap failure puts the aside back, restarts the daemon and audits restore_failed {swap_failed}', async () => {
    const t = await withBackup({ onStop: () => fs.rmSync(path.join(t.folder, 'profile', 'routines.json')) });
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    t.svc.onRenderer({ type: 'restore_confirm', pendingId: t.last().pending!.id, word: 'restaurar' });
    await until(() => t.last().lastRestore !== undefined, 'failed');
    expect(t.last().lastRestore).toEqual({ at: START, ok: false, code: 'swap_failed' });
    expect(t.stops).toHaveLength(1);
    expect(t.starts).toHaveLength(1);
    expect(t.afterRestore()).toBe(0);
    expect(t.order).toEqual(['pause', 'stop', 'detach', 'resume', 'start']);
    expect(fs.readFileSync(path.join(t.userDataDir, 'voice-settings.json'), 'utf8')).toBe('{"v":2}');
    expect(fs.existsSync(path.join(t.userDataDir, 'layout.json'))).toBe(true);
    expect(t.last().asides).toBe(0);
    t.connect();
    await until(() => t.events.length === 2, 'audited');
    expect(t.events.map((e) => e.event)).toEqual(['restore_started', 'restore_failed']);
    expect(t.events[1]).toEqual({ event: 'restore_failed', detail: { code: 'swap_failed' } });
    noPathInLogs(t);
  });

  it('a backup file changed after the confirmation (same size): hash_mismatch, the originals back, the daemon restarted', async () => {
    const t = await withBackup({
      onStop: () => {
        const f = path.join(t.folder, 'profile', 'voice-settings.json');
        fs.writeFileSync(f, '{"v":9}'); // the same size, other bytes
      },
    });
    await pickAndConfirm(t);
    expect(t.last().lastRestore).toEqual({ at: START, ok: false, code: 'hash_mismatch' });
    expect(t.last().error).toBe('hash_mismatch');
    expect(t.order).toEqual(['pause', 'stop', 'detach', 'resume', 'start']);
    expect(fs.readFileSync(path.join(t.userDataDir, 'voice-settings.json'), 'utf8')).toBe('{"v":2}');
    expect(fs.existsSync(path.join(t.userDataDir, 'layout.json'))).toBe(true);
    expect(t.last().asides).toBe(0);
    t.connect();
    await until(() => t.events.length === 2, 'audited');
    expect(t.events[1]).toEqual({ event: 'restore_failed', detail: { code: 'hash_mismatch' } });
  });

  it('rollback_incomplete with jarbas.db in place: the daemon starts, the state says so, the asides are kept (never deleted automatically)', async () => {
    const t = await withBackup({ onStop: () => fs.rmSync(path.join(t.folder, 'profile', 'routines.json')) });
    const layout = path.join(t.userDataDir, 'layout.json');
    const rename = fs.promises.rename;
    // putting layout.json back fails for good: the undo cannot finish
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === layout && String(from).includes('restore-aside-')) throw Object.assign(new Error(`EPERM: ${String(to)}`), { code: 'EPERM' });
      return rename(from, to);
    });
    await pickAndConfirm(t);
    expect(t.last().lastRestore).toEqual({ at: START, ok: false, code: 'rollback_incomplete' });
    expect(t.last().error).toBe('rollback_incomplete');
    expect(t.afterRestore()).toBe(0);
    expect(t.order).toEqual(['pause', 'stop', 'detach', 'resume', 'start']);
    // layout.json waits in the profile's aside; the aside is counted and stays
    expect(fs.readFileSync(path.join(t.userDataDir, asideName(START), 'layout.json'), 'utf8')).toBe('{"later":true}');
    expect(t.last().asides).toBeGreaterThan(0);
    await settle();
    expect(fs.existsSync(path.join(t.userDataDir, asideName(START)))).toBe(true);
    t.connect();
    await until(() => t.events.length === 2, 'audited');
    expect(t.events[1]).toEqual({ event: 'restore_failed', detail: { code: 'rollback_incomplete' } });
    expect(t.logs.some((l) => l.msg.includes('rollback') && l.extra?.code === 'rollback_incomplete')).toBe(true);
    noPathInLogs(t);
    // "Apagar cópias antigas" now needs the explicit second click (confirm: true): a plain one is ignored
    const asides = t.last().asides;
    t.svc.onRenderer({ type: 'restore_aside_delete' });
    t.svc.onRenderer({ type: 'restore_aside_delete', confirm: false });
    await settle();
    expect(fs.existsSync(path.join(t.userDataDir, asideName(START)))).toBe(true);
    expect(t.last().asides).toBe(asides);
    t.svc.onRenderer({ type: 'restore_aside_delete', confirm: true });
    await until(() => t.last().asides === 0, 'asides deleted on the confirmed click');
    expect(fs.existsSync(path.join(t.userDataDir, asideName(START)))).toBe(false);
  });

  it('close() during a restore resolves only once the restore is over (never a half swap on quit); the outcome is saved', async () => {
    let release!: () => void;
    const t = await withBackup({ holdStop: new Promise<void>((r) => (release = r)) });
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    t.svc.onRenderer({ type: 'restore_confirm', pendingId: t.last().pending!.id, word: 'restaurar' });
    await until(() => t.stops.length === 1, 'stopping');
    let closed = false;
    const closing = t.svc.close().then(() => void (closed = true));
    await settle();
    expect(closed).toBe(false);
    release();
    await closing;
    expect(closed).toBe(true);
    // the whole swap happened before close resolved
    expect(t.order).toEqual(['pause', 'stop', 'detach', 'after', 'start']);
    expect(fs.readFileSync(path.join(t.userDataDir, 'voice-settings.json'), 'utf8')).toBe('{"v":1}');
    expect(t.prefs().lastRestore).toEqual({ at: START, ok: true });
    // nothing in flight: close resolves at once
    await t.svc.close();
  });

  it('a "busy" refusal shown during a restore does not outlive its success', async () => {
    let release!: () => void;
    const t = await withBackup({ holdStop: new Promise<void>((r) => (release = r)) });
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    t.svc.onRenderer({ type: 'restore_confirm', pendingId: t.last().pending!.id, word: 'restaurar' });
    await until(() => t.stops.length === 1, 'stopping');
    t.pick(t.dest);
    t.svc.onRenderer({ type: 'backup_run', recordings: false });
    await until(() => t.last().error === 'busy', 'busy shown');
    release();
    await until(() => t.last().lastRestore !== undefined, 'restored');
    expect(t.last().lastRestore).toEqual({ at: START, ok: true });
    expect(t.last().error).toBeUndefined();
  });

  it('verifiedStop: a supervisor stop that resolves with the daemon still alive is an error (the restore: stop_failed, nothing moved)', async () => {
    const info = { pid: 1 };
    let alive = true;
    const sup = { stop: async () => {}, isAlive: () => alive };
    await expect(verifiedStop(sup, () => info)()).rejects.toThrow('o Jarbas ainda está rodando');
    alive = false;
    await expect(verifiedStop(sup, () => info)()).resolves.toBeUndefined();
    await expect(verifiedStop(undefined, () => info)()).rejects.toThrow('sem supervisor');
    // through the service: a supervisor whose stop resolved but whose child lives → stop_failed, applyRestore never
    // ran (no aside, the files untouched), the daemon started again
    const t = await withBackup({ stopImpl: verifiedStop({ stop: async () => {}, isAlive: () => true }, () => info) });
    await pickAndConfirm(t);
    expect(t.last().lastRestore).toMatchObject({ ok: false, code: 'stop_failed' });
    expect(t.order).toEqual(['pause', 'stop', 'resume', 'start']);
    expect(fs.existsSync(path.join(t.dataDir, asideName(START)))).toBe(false);
    expect(fs.readFileSync(path.join(t.userDataDir, 'voice-settings.json'), 'utf8')).toBe('{"v":2}');
  });

  it('stop_failed: nothing is touched, the daemon is started again', async () => {
    const t = await withBackup({ stopFails: true });
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    t.svc.onRenderer({ type: 'restore_confirm', pendingId: t.last().pending!.id, word: 'restaurar' });
    await until(() => t.last().lastRestore !== undefined, 'failed');
    expect(t.last().lastRestore).toMatchObject({ ok: false, code: 'stop_failed' });
    expect(t.starts).toHaveLength(1);
    expect(t.detached).toEqual([]);
    expect(t.order).toEqual(['pause', 'stop', 'resume', 'start']);
    expect(fs.readFileSync(path.join(t.userDataDir, 'voice-settings.json'), 'utf8')).toBe('{"v":2}');
    expect(t.events.map((e) => e.event)).toEqual(['restore_started', 'restore_failed']);
  });

  it('the in-progress marker is in backup.json before the daemon stops (stamp + the asides it creates) and gone after every outcome', async () => {
    let seen: unknown;
    let afterCopy: unknown;
    const marker = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'backup.json'), 'utf8')).restoreInProgress;
    const t = await withBackup({ onStop: () => void (seen = marker(t.userDataDir)), onAfterRestore: () => void (afterCopy = marker(t.userDataDir)) });
    await pickAndConfirm(t);
    expect(t.last().lastRestore).toEqual({ at: START, ok: true });
    expect(seen).toEqual({ at: START, asides: [path.join(t.dataDir, asideName(START)), path.join(t.userDataDir, asideName(START))] });
    // once every backup file is in place the marker says so (an interruption from there on is not rolled back)
    expect(afterCopy).toEqual({ at: START, asides: [path.join(t.dataDir, asideName(START)), path.join(t.userDataDir, asideName(START))], phase: 'copied' });
    expect(t.prefs()).not.toHaveProperty('restoreInProgress');
    // a failed stop (nothing moved): written before, cleared after too
    let seen2: unknown;
    const t2 = await withBackup({ stopFails: true, stopImpl: async () => void (seen2 = JSON.parse(fs.readFileSync(path.join(t2.userDataDir, 'backup.json'), 'utf8')).restoreInProgress) });
    await pickAndConfirm(t2);
    expect(t2.last().lastRestore).toMatchObject({ ok: false, code: 'stop_failed' });
    expect(seen2).toMatchObject({ at: START });
    expect(t2.prefs()).not.toHaveProperty('restoreInProgress');
    // a swap failure (rolled back): cleared too
    const t3 = await withBackup({ onStop: () => fs.rmSync(path.join(t3.folder, 'profile', 'routines.json')) });
    await pickAndConfirm(t3);
    expect(t3.last().lastRestore).toMatchObject({ ok: false, code: 'swap_failed' });
    expect(t3.prefs()).not.toHaveProperty('restoreInProgress');
    // with recordings in the backup: their sibling aside is listed too
    expect(restoreAsideDirs({ dataDir: t.dataDir, userDataDir: t.userDataDir, recordingsDir: t.recordingsDir }, START)).toEqual([path.join(t.dataDir, asideName(START)), path.join(t.userDataDir, asideName(START)), recordingsAsidePath(t.recordingsDir, START)]);
  });

  it('rollback_incomplete without jarbas.db: the database unit is put back from the aside, then the daemon starts', async () => {
    const t = await withBackup({ onStop: () => fs.rmSync(path.join(t.folder, 'profile', 'routines.json')) });
    const db = path.join(t.dataDir, 'jarbas.db');
    const rename = fs.promises.rename;
    let refused = 0;
    // the rollback's put-back of the database fails once (EIO: not retried) — the undo cannot finish
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === db && String(from).includes('restore-aside-') && refused++ === 0) throw Object.assign(new Error(`EIO: ${String(to)}`), { code: 'EIO' });
      return rename(from, to);
    });
    await pickAndConfirm(t);
    expect(t.last().lastRestore).toEqual({ at: START, ok: false, code: 'rollback_incomplete' });
    expect(refused).toBe(2);
    expect(fs.existsSync(db)).toBe(true);
    expect(t.order).toEqual(['pause', 'stop', 'detach', 'resume', 'start']);
    expect(t.fails).toEqual([]);
    expect(t.svc.mayStartDaemon()).toBe(true);
    expect(t.logs.some((l) => l.extra?.code === 'restore_db_recovery')).toBe(true);
    noPathInLogs(t);
  });

  it('rollback_incomplete and jarbas.db still absent after the put-back: the daemon is NOT started, the fixed error text; the file back frees it', async () => {
    const t = await withBackup({ onStop: () => fs.rmSync(path.join(t.folder, 'profile', 'routines.json')) });
    const db = path.join(t.dataDir, 'jarbas.db');
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === db && String(from).includes('restore-aside-')) throw Object.assign(new Error(`EPERM: ${String(to)}`), { code: 'EPERM' });
      return rename(from, to);
    });
    await pickAndConfirm(t);
    expect(t.last().lastRestore).toEqual({ at: START, ok: false, code: 'rollback_incomplete' });
    expect(fs.existsSync(db)).toBe(false);
    expect(t.starts).toEqual([]);
    expect(t.order).toEqual(['pause', 'stop', 'detach', 'resume', 'fail']);
    expect(t.fails).toEqual([INTERRUPTED_DETAIL]);
    expect(INTERRUPTED_DETAIL).toBe('restauração interrompida: os seus arquivos estão nas cópias antigas');
    expect(t.svc.mayStartDaemon()).toBe(false);
    expect(t.logs.some((l) => l.extra?.code === 'restore_db_missing')).toBe(true);
    // the hold survives a restart: the marker stays (no database), and a new service on the same dirs holds the daemon
    expect(t.prefs()).toHaveProperty('restoreInProgress');
    const again = reopen(t);
    expect(await again.svc.start()).toBe(false); // the put-back still fails (the file is still held)
    expect(again.starts).toEqual([]);
    expect(again.fails).toEqual([INTERRUPTED_DETAIL]);
    expect(again.svc.mayStartDaemon()).toBe(false);
    // the lock is gone: the next start puts the database back, clears the marker and lets the daemon start
    vi.restoreAllMocks();
    const third = reopen(t);
    expect(await third.svc.start()).toBe(true);
    expect(fs.existsSync(db)).toBe(true);
    expect(t.prefs()).not.toHaveProperty('restoreInProgress');
    expect(t.prefs().lastRestore).toEqual({ at: START, ok: false, code: 'rollback_incomplete' });
    // …and the holds in memory lift once the database is back
    expect(again.svc.mayStartDaemon()).toBe(true);
    expect(t.svc.mayStartDaemon()).toBe(true);
    noPathInLogs(t);
  });

  it('the hold survives a restart without a marker too: rollback_incomplete recorded and no jarbas.db → start() holds; a database back lifts it', async () => {
    const t = setup();
    fs.rmSync(path.join(t.dataDir, 'jarbas.db'));
    write(path.join(t.userDataDir, 'backup.json'), JSON.stringify({ version: 1, auto: { enabled: false }, lastRestore: { at: 1, ok: false, code: 'rollback_incomplete' } }));
    expect(await t.svc.start()).toBe(false);
    expect(t.fails).toHaveLength(1);
    write(path.join(t.dataDir, 'jarbas.db'), 'back');
    expect(t.svc.mayStartDaemon()).toBe(true);
    // a first run (no restore ever) without a database is never held
    const fresh = setup();
    fs.rmSync(path.join(fresh.dataDir, 'jarbas.db'));
    expect(await fresh.svc.start()).toBe(true);
    expect(fresh.fails).toEqual([]);
  });

  it('the confirmation counts the live worker sessions (terminal ones and the brain not counted); a failed listing leaves it out', async () => {
    const s = (role: 'worker' | 'brain', status: SessionInfo['status']): Partial<SessionInfo> => ({ role, status });
    const t = await withBackup({ sessions: [s('worker', 'running'), s('worker', 'done'), s('brain', 'running'), s('worker', 'waiting_user'), s('worker', 'stopped'), s('worker', 'stalled')] });
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    expect(t.last().pending!.activeSessions).toBe(3);
    const t2 = await withBackup({ sessions: 'fail' });
    t2.pick(t2.folder);
    t2.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t2.last().pending !== undefined, 'pending');
    expect(t2.last().pending).not.toHaveProperty('activeSessions');
    noPathInLogs(t2);
  });

  it('restore_cancel drops the pending plan; a backup_run while a restore is pending is still allowed', async () => {
    const t = await withBackup();
    t.pick(t.folder);
    t.svc.onRenderer({ type: 'restore_pick' });
    await until(() => t.last().pending !== undefined, 'pending');
    t.clock.advance(1000);
    t.pick(t.dest);
    t.svc.onRenderer({ type: 'backup_run', recordings: false });
    await until(() => t.backups().length === 2 && t.last().busy === undefined, 'second backup');
    expect(t.last().pending).toBeDefined();
    t.svc.onRenderer({ type: 'restore_cancel' });
    await until(() => t.last().pending === undefined, 'cancelled');
    expect(t.events.map((e) => e.event)).toEqual(['backup_created']);
  });
});

describe('BackupService — an interrupted restore found at start (crash, kill, the quit cap)', () => {
  const AT = START - 3_600_000;
  /** The disk as a restore stamped AT left it mid-swap: the database (and more) moved aside; the marker in backup.json. */
  function interrupted(o: Options & { dbAside?: boolean; phase?: 'copied' } = {}) {
    const t = setup(o);
    const asideData = path.join(t.dataDir, asideName(AT));
    const asideProfile = path.join(t.userDataDir, asideName(AT));
    const asides = [asideData, asideProfile];
    fs.mkdirSync(asideData, { recursive: true });
    fs.mkdirSync(asideProfile, { recursive: true });
    if (o.dbAside ?? true) fs.renameSync(path.join(t.dataDir, 'jarbas.db'), path.join(asideData, 'jarbas.db'));
    else fs.rmSync(path.join(t.dataDir, 'jarbas.db'));
    write(path.join(asideData, 'voice', 'wake', 'jarbas-user.onnx'), 'my model');
    fs.renameSync(path.join(t.userDataDir, 'voice-settings.json'), path.join(asideProfile, 'voice-settings.json'));
    // its place already taken (the backup's copy landed): this one stays aside, never overwritten
    write(path.join(asideProfile, 'routines.json'), '{"mine":true}');
    if (o.recordings) {
      const rec = recordingsAsidePath(t.recordingsDir, AT);
      fs.renameSync(t.recordingsDir, rec);
      asides.push(rec);
    }
    write(path.join(t.userDataDir, 'backup.json'), JSON.stringify({ version: 1, auto: { enabled: false }, restoreInProgress: { at: AT, asides, ...(o.phase ? { phase: o.phase } : {}) } }));
    return { ...t, asideData, asideProfile };
  }
  const originalDb = (t: { dataDir: string }) => readCountsOf(path.join(t.dataDir, 'jarbas.db'));

  it('jarbas.db missing: the copy had not finished — partial files to restore-partial, the asides back (database first), rollback_incomplete, marker cleared', async () => {
    const t = interrupted({ recordings: true });
    expect(await t.svc.start()).toBe(true);
    expect(t.svc.mayStartDaemon()).toBe(true);
    expect(originalDb(t)).toBe(1);
    expect(fs.readFileSync(path.join(t.dataDir, 'voice', 'wake', 'jarbas-user.onnx'), 'utf8')).toBe('my model');
    expect(fs.readFileSync(path.join(t.userDataDir, 'voice-settings.json'), 'utf8')).toBe('{"v":1}');
    expect(walk(t.recordingsDir)).toEqual(['20261015-080000/01.wav']);
    expect(fs.existsSync(recordingsAsidePath(t.recordingsDir, AT))).toBe(false);
    expect(fs.existsSync(t.asideData)).toBe(false);
    expect(fs.existsSync(t.asideProfile)).toBe(false);
    // the copy in place whose original waited aside: quarantined (never deleted), the original back
    expect(fs.readFileSync(path.join(t.userDataDir, 'routines.json'), 'utf8')).toBe('{"mine":true}');
    expect(fs.readFileSync(path.join(t.userDataDir, partialName(AT), 'routines.json'), 'utf8')).toBe('{"r":1}');
    expect(t.last()).toMatchObject({ lastRestore: { at: AT, ok: false, code: 'rollback_incomplete' }, error: 'rollback_incomplete', asides: 0 });
    expect(t.prefs()).not.toHaveProperty('restoreInProgress');
    expect(t.prefs().lastRestore).toEqual({ at: AT, ok: false, code: 'rollback_incomplete' });
    // the service never starts the daemon itself at boot (index.ts does, after this), and nothing was held
    expect(t.starts).toEqual([]);
    expect(t.fails).toEqual([]);
    t.connect();
    await until(() => t.events.length === 1, 'audited');
    expect(t.events).toEqual([{ event: 'restore_failed', detail: { code: 'rollback_incomplete' } }]);
    noPathInLogs(t);
  });

  it('marker without phase and a partial jarbas.db in place (crash during the copy): the partial db quarantined, the real one back, the daemon may start', async () => {
    const t = interrupted();
    write(path.join(t.dataDir, 'jarbas.db'), 'PARTIAL COPY');
    expect(await t.svc.start()).toBe(true);
    expect(t.svc.mayStartDaemon()).toBe(true);
    expect(originalDb(t)).toBe(1); // the user's real database (one memory), not the partial copy
    expect(fs.readFileSync(path.join(t.dataDir, partialName(AT), 'jarbas.db'), 'utf8')).toBe('PARTIAL COPY');
    expect(t.last().lastRestore).toEqual({ at: AT, ok: false, code: 'rollback_incomplete' });
    expect(t.fails).toEqual([]);
    expect(t.prefs()).not.toHaveProperty('restoreInProgress');
    noPathInLogs(t);
  });

  it("marker with phase 'copied' (every backup file was in place): no rollback — the conservative warning, the asides kept, the daemon may start", async () => {
    const t = interrupted({ phase: 'copied' });
    write(path.join(t.dataDir, 'jarbas.db'), 'RESTORED');
    expect(await t.svc.start()).toBe(true);
    expect(fs.readFileSync(path.join(t.dataDir, 'jarbas.db'), 'utf8')).toBe('RESTORED');
    expect(fs.existsSync(path.join(t.asideData, 'jarbas.db'))).toBe(true);
    expect(fs.existsSync(path.join(t.asideProfile, 'voice-settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(t.dataDir, partialName(AT)))).toBe(false);
    expect(t.last()).toMatchObject({ lastRestore: { at: AT, ok: false, code: 'rollback_incomplete' }, asides: 2 });
    expect(t.fails).toEqual([]);
    expect(t.prefs()).not.toHaveProperty('restoreInProgress');
    // the two-step delete applies
    t.svc.onRenderer({ type: 'restore_aside_delete' });
    await settle();
    expect(fs.existsSync(t.asideData)).toBe(true);
  });

  it('jarbas.db absent everywhere after the recovery: start() says no, held with the no-old-copies text; the marker kept; the file back frees it', async () => {
    const t = interrupted({ dbAside: false });
    expect(await t.svc.start()).toBe(false);
    // everything else came back, so no old copy is left to bring the database from
    expect(t.fails).toEqual([INTERRUPTED_NO_ASIDES_DETAIL]);
    expect(t.svc.heldDetail).toBe(INTERRUPTED_NO_ASIDES_DETAIL);
    expect(INTERRUPTED_NO_ASIDES_DETAIL).not.toContain('estão nas cópias antigas');
    expect(t.starts).toEqual([]);
    expect(t.svc.mayStartDaemon()).toBe(false);
    expect(t.last()).toMatchObject({ lastRestore: { at: AT, ok: false, code: 'rollback_incomplete' }, error: 'rollback_incomplete' });
    expect(t.logs.some((l) => l.extra?.code === 'restore_db_missing')).toBe(true);
    expect(fs.readFileSync(path.join(t.userDataDir, 'voice-settings.json'), 'utf8')).toBe('{"v":1}');
    expect(t.prefs()).toHaveProperty('restoreInProgress'); // the next start tries again
    write(path.join(t.dataDir, 'jarbas.db'), 'put back by hand');
    expect(t.svc.mayStartDaemon()).toBe(true);
    noPathInLogs(t);
  });

  it('nothing had moved: jarbas.db in place → swap_failed; jarbas.db missing and no old copy at all → held with the no-old-copies text', async () => {
    const t2 = setup();
    write(path.join(t2.userDataDir, 'backup.json'), JSON.stringify({ version: 1, auto: { enabled: false }, restoreInProgress: { at: AT, asides: [path.join(t2.dataDir, asideName(AT))] } }));
    expect(await t2.svc.start()).toBe(true);
    expect(t2.last().lastRestore).toEqual({ at: AT, ok: false, code: 'swap_failed' });
    expect(t2.fails).toEqual([]);
    expect(t2.prefs()).not.toHaveProperty('restoreInProgress');
    const t3 = setup();
    fs.rmSync(path.join(t3.dataDir, 'jarbas.db'));
    write(path.join(t3.userDataDir, 'backup.json'), JSON.stringify({ version: 1, auto: { enabled: false }, restoreInProgress: { at: AT, asides: [path.join(t3.dataDir, asideName(AT))] } }));
    expect(await t3.svc.start()).toBe(false);
    expect(t3.fails).toEqual([INTERRUPTED_NO_ASIDES_DETAIL]);
  });
});

describe('BackupService — destinations (spec §5)', () => {
  it('the recordings root is never a destination nor a source (dest_forbidden / source_forbidden)', async () => {
    const t = setup({ recordings: true });
    await t.svc.start();
    t.connect();
    for (const [i, bad] of [t.recordingsDir, path.join(t.recordingsDir, '20261015-080000')].entries()) {
      t.pick(bad);
      t.svc.onRenderer({ type: 'backup_run', recordings: false });
      await until(() => t.events.length === 2 * i + 1 && t.last().busy === undefined, 'dest refused');
      expect(t.events.at(-1)).toEqual({ event: 'backup_failed', detail: { code: 'dest_forbidden' } });
      t.svc.onRenderer({ type: 'restore_pick' });
      await until(() => t.events.length === 2 * i + 2, 'source refused');
      expect(t.events.at(-1)).toEqual({ event: 'restore_failed', detail: { code: 'source_forbidden' } });
      expect(t.last().error).toBe('source_forbidden');
      t.svc.onRenderer({ type: 'backup_auto_folder' });
      await until(() => t.last().error === 'dest_forbidden', 'auto folder refused');
    }
    expect(walk(t.recordingsDir)).toEqual(['20261015-080000/01.wav']);
    expect(t.last().auto.folder).toBeUndefined();
  });

  it('an unresolvable destination (an unplugged drive: a dangling link) is dest_unwritable, not dest_forbidden — from the dialog and the daily run', async () => {
    const t = setup();
    await t.svc.start();
    t.connect();
    const dangling = path.join(t.base, 'unplugged');
    fs.symlinkSync(path.join(t.base, 'no-such-drive'), dangling, 'junction');
    t.pick(dangling);
    t.svc.onRenderer({ type: 'backup_run', recordings: false });
    await until(() => t.last().lastBackup !== undefined, 'refused');
    expect(t.last()).toMatchObject({ error: 'dest_unwritable', lastBackup: { ok: false, code: 'dest_unwritable' } });
    // the daily folder went away the same way (the drive unplugged after it was picked)
    t.pick(t.autoDir);
    t.svc.onRenderer({ type: 'backup_auto_set', enabled: true });
    await until(() => t.events.some((e) => e.event === 'backup_auto'), 'first auto');
    fs.rmSync(t.autoDir, { recursive: true, force: true });
    fs.symlinkSync(path.join(t.base, 'no-such-drive'), t.autoDir, 'junction');
    t.clock.advance(24 * 3600_000);
    await until(() => t.events.filter((e) => e.event === 'backup_auto').length === 2, 'second auto');
    expect(t.events.at(-1)).toEqual({ event: 'backup_auto', detail: { ok: false, code: 'dest_unwritable' } });
    noPathInLogs(t);
  });
});

describe('BackupService — automatic daily backup (spec §3)', () => {
  it('backup_auto_set picks the folder once; the 30 s tick runs the first backup of the day, stamps lastRunAt first, audits backup_auto, prunes to 7', async () => {
    const t = setup();
    await t.svc.start();
    t.connect();
    // 8 older backups already there: after today's run only 7 remain
    for (let i = 1; i <= 8; i++) {
      const dir = path.join(t.autoDir, `jarbas-backup-2026-09-${String(i).padStart(2, '0')}-030000`);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
    }
    t.pick(undefined);
    t.svc.onRenderer({ type: 'backup_auto_set', enabled: true });
    await settle();
    expect(t.last().auto).toEqual({ enabled: false }); // cancelled: stays off
    t.pick(t.autoDir);
    t.svc.onRenderer({ type: 'backup_auto_set', enabled: true });
    await until(() => t.last().auto.enabled, 'enabled');
    expect(t.last().auto).toMatchObject({ enabled: true, folder: t.autoDir });
    expect(t.prefs().auto).toMatchObject({ enabled: true, folder: t.autoDir });
    // enabling runs the check at once (lastRunAt absent → due)
    await until(() => t.last().lastBackup !== undefined, 'auto backup');
    expect(t.prefs().auto.lastRunAt).toBe(START);
    expect(t.last().lastBackup).toMatchObject({ ok: true, files: 3 });
    await until(() => t.events.length === 2, 'audited');
    expect(t.events.map((e) => e.event)).toEqual(['backup_created', 'backup_auto']);
    expect(t.events[1]).toEqual({ event: 'backup_auto', detail: { ok: true } });
    await until(() => t.backups(t.autoDir).length === 7, 'pruned');
    expect(t.backups(t.autoDir)[0]).toBe('jarbas-backup-2026-09-03-030000');
    // the next ticks of the same day: nothing
    t.clock.advance(30_000);
    t.clock.advance(30_000);
    await settle();
    expect(t.events).toHaveLength(2);
    // the next day: the first tick past midnight is due (lastRunAt is stamped with that tick's time, synchronously,
    // so the ticks that follow during the same advance are not due again); the folder name differs (another day)
    t.clock.advance(24 * 3600_000);
    await until(() => t.events.length === 4, 'next day');
    expect(t.prefs().auto.lastRunAt).toBe(new Date(2026, 9, 16, 0, 0, 0, 0).getTime());
    await until(() => t.backups(t.autoDir).length === 7, 'pruned again');
    // disabled: no more runs, the folder is kept for later
    t.svc.onRenderer({ type: 'backup_auto_set', enabled: false });
    await until(() => !t.last().auto.enabled, 'disabled');
    expect(t.last().auto.folder).toBe(t.autoDir);
    t.clock.advance(24 * 3600_000);
    await settle();
    expect(t.events).toHaveLength(4);
  });

  it('auto: a vanished folder fails once per day (dest_unwritable), audited backup_auto ok:false, not retried every tick', async () => {
    const t = setup();
    await t.svc.start();
    t.connect();
    t.pick(t.autoDir);
    t.svc.onRenderer({ type: 'backup_auto_set', enabled: true });
    await until(() => t.events.length === 2, 'first auto backup');
    fs.rmSync(t.autoDir, { recursive: true, force: true });
    t.clock.advance(24 * 3600_000);
    await until(() => t.events.length === 4, 'failed auto backup');
    expect(t.events.slice(2)).toEqual([{ event: 'backup_failed', detail: { code: 'dest_unwritable' } }, { event: 'backup_auto', detail: { ok: false, code: 'dest_unwritable' } }]);
    expect(t.last().error).toBe('dest_unwritable');
    const stamped = t.prefs().auto.lastRunAt;
    for (let i = 0; i < 10; i++) t.clock.advance(30_000);
    await settle();
    expect(t.events).toHaveLength(4);
    expect(t.prefs().auto.lastRunAt).toBe(stamped);
    noPathInLogs(t);
  });

  it('no daily run while disconnected or busy; backup_auto_folder changes the folder (forbidden refused)', async () => {
    const t = setup({ connected: false });
    await t.svc.start();
    t.pick(t.autoDir);
    t.svc.onRenderer({ type: 'backup_auto_set', enabled: true });
    await until(() => t.last().auto.enabled, 'enabled');
    t.clock.advance(60_000);
    await settle();
    expect(t.prefs().auto.lastRunAt).toBeUndefined();
    t.connect();
    await until(() => t.events.length === 2, 'runs on connect');
    // disconnected again: the next day's tick does nothing until the connection opens
    t.svc.onDaemonDisconnected();
    t.clock.advance(24 * 3600_000);
    await settle();
    expect(t.events).toHaveLength(2);
    t.svc.onDaemonConnected();
    await until(() => t.events.length === 4, 'next day on connect');
    const other = path.join(t.base, 'other');
    fs.mkdirSync(other);
    t.pick(t.dataDir);
    t.svc.onRenderer({ type: 'backup_auto_folder' });
    await until(() => t.last().error === 'dest_forbidden', 'refused');
    expect(t.last().auto.folder).toBe(t.autoDir);
    t.pick(other);
    t.svc.onRenderer({ type: 'backup_auto_folder' });
    await until(() => t.last().auto.folder === other, 'changed');
    expect(t.last().error).toBeUndefined();
  });

  it('a dialog backup that starts while the daily stamp is being saved: the stamp goes back, nothing audited, a later tick runs it', async () => {
    const t = setup({ connected: false });
    await t.svc.start();
    t.pick(t.autoDir);
    t.svc.onRenderer({ type: 'backup_auto_set', enabled: true });
    await until(() => t.last().auto.enabled, 'enabled');
    const release = t.holdSnapshot();
    t.pick(t.dest);
    // the connection opens: the daily check stamps lastRunAt and starts saving it; the dialog's backup (picked at once)
    // becomes busy before that save ends
    t.connect();
    t.svc.onRenderer({ type: 'backup_run', recordings: false });
    await until(() => t.last().busy === 'backup', 'manual running');
    await settle();
    expect(t.prefs().auto.lastRunAt).toBeUndefined();
    expect(t.events.filter((e) => e.event === 'backup_auto')).toEqual([]);
    release();
    await until(() => t.last().busy === undefined && t.backups().length === 1, 'manual done');
    expect(t.backups(t.autoDir)).toEqual([]);
    // the next tick (same day): today's automatic backup runs
    t.clock.advance(30_000);
    await until(() => t.events.some((e) => e.event === 'backup_auto'), 'auto ran');
    expect(t.events.filter((e) => e.event === 'backup_auto')).toEqual([{ event: 'backup_auto', detail: { ok: true } }]);
    expect(t.backups(t.autoDir)).toHaveLength(1);
    expect(t.prefs().auto.lastRunAt).toBe(START + 30_000);
  });

  it('enabling with a forbidden folder is refused (stays off)', async () => {
    const t = setup();
    await t.svc.start();
    t.connect();
    t.pick(t.userDataDir);
    t.svc.onRenderer({ type: 'backup_auto_set', enabled: true });
    await until(() => t.last().error === 'dest_forbidden', 'refused');
    expect(t.last().auto).toEqual({ enabled: false });
    expect(t.events).toEqual([]);
  });

  it('a renderer reload gets the state again (resend); close stops the ticks', async () => {
    const t = setup();
    await t.svc.start();
    const before = t.states().length;
    t.svc.resend();
    expect(t.states().length).toBe(before + 1);
    t.svc.close();
    t.pick(t.autoDir);
    t.svc.onRenderer({ type: 'backup_auto_set', enabled: true });
    t.clock.advance(60_000);
    await settle();
    expect(t.events).toEqual([]);
  });
});
