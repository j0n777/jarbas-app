// End-to-end check of Plan 3S-1 (backup/restore), spec §6, with the scripted brain and the native folder picker
// replaced in main.
//
//   pnpm --filter @jarbas/desktop build && node apps/desktop/test/e2e/backup-check.mjs [screenshotDir]
//
// The real app (main, preload, bridge, supervised jarbasd) on a temporary --data-dir (never the real %APPDATA% nor
// ~/Documents), JARBAS_TEST_BRAIN=scripted, JARBAS_TEST_VOICE=fake and JARBAS_TEST_HOME (the recordings root lives in a
// temporary stand-in for `~`, never the real home). No microphone, no `claude`. Needs a display; not part of `pnpm test`.
//
// Scenario: a memory and a routine exist → a forbidden destination is refused → a backup into a temp folder: the
// manifest is re-checked by this script, the copy of the database holds the memory, nothing excluded (and never the
// read token) is inside → the data changes → a "newer" backup is refused → restore with the typed word: the daemon is
// replaced, the memory and the routine come back, the aside folders exist, the audit holds codes only → the daily
// automatic backup runs within its first tick → "Apagar cópias antigas".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright-core';
import { seedVoiceSetupDone } from './seed-voice.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../..');
const repoRoot = path.resolve(appDir, '../..');
/** The protocol version the manifest must carry: read from its source of truth, never pinned here. */
const PROTOCOL_VERSION = Number(/PROTOCOL_VERSION\s*=\s*(\d+)/.exec(fs.readFileSync(path.join(repoRoot, 'packages', 'protocol', 'src', 'version.ts'), 'utf8'))?.[1]);
const win32 = process.platform === 'win32';
const shots = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), 'jarbas-backup-shots'));
fs.mkdirSync(shots, { recursive: true });

const log = (...a) => console.log('[e2e]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The canvas window by its page URL: with the HUD window (hud.html) and the audio window around, `firstWindow()` can be any of them. */
async function canvasWindow(app) {
  await app.firstWindow();
  const until = Date.now() + 60_000;
  for (;;) {
    const page = app.windows().find((w) => w.url().includes('index.html'));
    if (page) return page;
    if (Date.now() > until) throw new Error('no canvas window (index.html) within 60 s');
    await new Promise((r) => setTimeout(r, 200));
  }
}
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  log(ok ? 'OK  ' : 'FAIL', name, detail);
};
/** Polls `fn` until truthy; a throw (e.g. the page's execution context destroyed by a reload) counts as "not yet". */
async function waitFor(fn, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch (e) {
      lastError = e;
      v = undefined;
    }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}${lastError ? ` (last error: ${lastError instanceof Error ? lastError.message.split('\n')[0] : lastError})` : ''}`);
    await sleep(100);
  }
}
const reached = (fn, what, timeoutMs) => waitFor(fn, what, timeoutMs).catch(() => false);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const forceKill = (pid) => {
  if (!alive(pid)) return;
  if (win32) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
};
const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** The manifest's own digest (kept equal by hand to apps/desktop/src/main/backup/manifest.ts manifestDigest). */
const digest = (files) => {
  const h = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) h.update(`${f.path}\u0000${f.bytes}\u0000${f.sha256}\n`);
  return h.digest('hex');
};
function walk(dir, rel = '') {
  const out = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...walk(path.join(dir, d.name), r));
    else out.push(r);
  }
  return out.sort();
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-e2e-backup-'));
const dataDir = path.join(tmp, 'data');
seedVoiceSetupDone(dataDir);
const userData = path.join(dataDir, 'desktop');
const routinesFile = path.join(userData, 'routines.json');
const backupPrefs = path.join(userData, 'backup.json');
const backupDest = path.join(tmp, 'Jarbas Backups');
const autoDest = path.join(tmp, 'auto');
const newerRoot = path.join(tmp, 'newer');
/** The stand-in for `~` (accepted by main only inside the fake gate): the recordings root, never the real home. */
const home = path.join(tmp, 'home');
for (const d of [backupDest, autoDest, newerRoot, home]) fs.mkdirSync(d, { recursive: true });
const runtime = path.join(dataDir, 'run', 'daemon.json');
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'JARBAS_TEST_HUD' || !k.toUpperCase().startsWith('JARBAS_')));

const pids = new Map();
let launches = 0;
async function launch() {
  const a = await electron.launch({
    executablePath: electronPath,
    args: [appDir, '--data-dir', dataDir],
    cwd: repoRoot,
    env: { ...baseEnv, JARBAS_TEST_BRAIN: 'scripted', JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HOME: home },
  });
  pids.set(`electron-${++launches}`, a.process().pid);
  return a;
}
const readRuntime = () => {
  try {
    return JSON.parse(fs.readFileSync(runtime, 'utf8'));
  } catch {
    return undefined;
  }
};
let daemons = 0;
async function connected(page) {
  await page.waitForSelector('.jc-canvas', { timeout: 60_000 });
  await page.waitForFunction(() => !document.querySelector('[data-ui="conn"]'), null, { timeout: 90_000 });
  const r = readRuntime();
  if (r && ![...pids.values()].includes(r.pid)) pids.set(`jarbasd-${++daemons}`, r.pid);
  return r;
}
/** A daemon request through the renderer's bridge; answers {ok:false, error:'e2e_timeout'} after 15 s instead of hanging. */
const request = (page, req) =>
  page.evaluate(
    (r) =>
      new Promise((resolve) => {
        const id = `e2e:${Math.random().toString(36).slice(2)}`;
        const timer = setTimeout(() => {
          off();
          resolve({ type: 'response', id, ok: false, error: 'e2e_timeout' });
        }, 15_000);
        const off = window.jarbas.on((m) => {
          if (m.type === 'response' && m.id === id) {
            clearTimeout(timer);
            off();
            resolve(m);
          }
        });
        window.jarbas.send({ type: 'request', id, req: r });
      }),
    req,
  );
const sendToMain = (page, msg) => page.evaluate((m) => window.jarbas.send(m), msg);
/** The native folder picker, replaced in main: the next pick answers `folder` (null = cancelled). */
const stubPicker = (app, folder) =>
  app.evaluate(({ dialog }, f) => {
    dialog.showOpenDialog = async () => (f === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [f] });
  }, folder);
function auditRowsOf(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare('SELECT id, actor, action, detail FROM audit ORDER BY id')
      .all()
      .map((r) => ({ ...r, d: (() => { try { return JSON.parse(r.detail); } catch { return undefined; } })() }));
  } finally {
    db.close();
  }
}
const auditRows = () => auditRowsOf(path.join(dataDir, 'jarbas.db'));
const rowsOf = (action, rows = auditRows()) => rows.filter((r) => r.action === action);
/** The exact keys of every backup/restore audit row (spec §4): codes and counts only. */
const AUDIT_KEYS = { desktop_backup_created: 'bytes,files,recordings', desktop_backup_failed: 'code', desktop_restore_started: 'backupAt', desktop_restore_failed: 'code', desktop_restore_done: '', desktop_backup_auto: 'ok', snapshot_db: 'bytes,userVersion' };
/**
 * Codes-only sweep of one database's desktop_* and snapshot_db rows: exactly `expected` ({action: count}), each row with
 * exactly its keys, and no path, slash or folder name anywhere in a detail.
 */
function auditSweep(label, rows, expected) {
  const ours = rows.filter((r) => r.action.startsWith('desktop_') || r.action === 'snapshot_db');
  const counts = {};
  for (const r of ours) counts[r.action] = (counts[r.action] ?? 0) + 1;
  const sorted = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))));
  check(`${label}: exactly the expected backup/restore audit rows`, sorted(counts) === sorted(expected), `${sorted(counts)} vs ${sorted(expected)}`);
  const leaky = ours.filter((r) => r.detail.includes(path.basename(tmp)) || r.detail.toLowerCase().includes('jarbas-backup') || r.detail.includes('\\') || r.detail.includes('/'));
  check(`${label}: no desktop_*/snapshot_db row carries a path or a folder name`, leaky.length === 0, JSON.stringify(leaky.map((r) => `${r.action} ${r.detail}`)));
  const bad = ours.filter((r) => !(r.action in AUDIT_KEYS) || Object.keys(r.d ?? {}).sort().join(',') !== AUDIT_KEYS[r.action]);
  check(`${label}: every such row has exactly the expected keys`, bad.length === 0, JSON.stringify(bad.map((r) => `${r.action} ${r.detail}`)));
}
const memories = async (page) => {
  const r = await request(page, { type: 'list_memories' });
  return r.ok ? r.result.memories : [];
};
const readRoutines = () => {
  try {
    return JSON.parse(fs.readFileSync(routinesFile, 'utf8'));
  } catch {
    return undefined;
  }
};
const readPrefs = () => {
  try {
    return JSON.parse(fs.readFileSync(backupPrefs, 'utf8'));
  } catch {
    return undefined;
  }
};
const backupsIn = (dir) => fs.readdirSync(dir).filter((n) => /^jarbas-backup-\d{4}-\d{2}-\d{2}-\d{6}$/.test(n)).sort();
/** restore-aside-AAAA-MM-DD-HHMMSS (apps/desktop/src/main/backup/restore.ts ASIDE_RE). */
const ASIDE = /^restore-aside-\d{4}-\d{2}-\d{2}-\d{6}$/;
const asides = () => [...fs.readdirSync(dataDir), ...fs.readdirSync(userData)].filter((n) => ASIDE.test(n));

// ---- renderer helpers ----
const dialog = (page) => page.locator('[role="dialog"][aria-modal="true"]');
const dialogTitle = (page) => dialog(page).locator('h2').innerText().catch(() => '');
const button = (page, name) => dialog(page).getByRole('button', { name, exact: true });
const statusText = (page) => dialog(page).locator('[data-ui="backup-status"]').innerText().catch(() => '');
const alertText = (page) => dialog(page).getByRole('alert').innerText().catch(() => '');
const shot = (page, name) => page.screenshot({ path: path.join(shots, name) });
async function openBackup(page) {
  if ((await dialogTitle(page)) === 'Backup') return;
  await page.locator('[data-ui="island"]').hover();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Backup', exact: true }).click();
  await waitFor(async () => (await dialogTitle(page)) === 'Backup', 'backup dialog');
}
async function closeDialog(page) {
  if ((await dialog(page).count()) === 0) return;
  await page.keyboard.press('Escape');
  await waitFor(async () => (await dialog(page).count()) === 0, 'dialog closed');
}
const ROUTINE = { id: 'e2e-rotina', name: 'E2E rotina', enabled: false, trigger: { kind: 'start' }, actions: [{ kind: 'speak', text: 'oi' }] };

let app;
let exitCode = 0;
const t0 = Date.now();
try {
  app = await launch();
  const page = await canvasWindow(app);
  const first = await connected(page);
  log('connected', first?.pid);
  const readToken = first?.readToken;
  check('run/daemon.json holds the read token (the value the backup must never contain)', typeof readToken === 'string' && readToken.length > 20);

  // ---- 1. data to back up: a memory and a routine ----
  const mem = await request(page, { type: 'add_memory', category: 'fato', text: 'o backup funciona' });
  check('a memory was added', mem.ok === true, JSON.stringify(mem.error ?? ''));
  await sendToMain(page, { type: 'routines_set', routine: ROUTINE });
  const saved = await reached(() => readRoutines()?.routines.some((r) => r.id === 'e2e-rotina'), 'routine saved', 20_000);
  check('a routine was saved in the profile', !!saved);

  // ---- 2. forbidden destinations (the data dir, a folder inside it, the repo root) are refused ----
  {
    const inside = path.join(dataDir, 'sub', 'deeper');
    fs.mkdirSync(inside, { recursive: true });
    await openBackup(page);
    check('the Backup dialog opens with "nenhum backup ainda"', (await statusText(page)).includes('nenhum backup'), await statusText(page));
    const forbidden = [
      ['the data dir', dataDir],
      ['a folder inside the data dir', inside],
      ['the repository root', repoRoot],
    ];
    for (const [i, [what, dir]] of forbidden.entries()) {
      await stubPicker(app, dir);
      await button(page, 'Fazer backup agora').click();
      // each attempt is its own audit row (the alert alone could be the previous attempt's)
      const rows = await reached(() => (rowsOf('desktop_backup_failed').length === i + 1 ? rowsOf('desktop_backup_failed') : false), `backup_failed #${i + 1} audited`, 10_000);
      check(`backing up into ${what} is refused: desktop_backup_failed {code: dest_forbidden}`, !!rows && JSON.stringify(rows.at(-1).d) === JSON.stringify({ code: 'dest_forbidden' }), JSON.stringify(rows ? rows.at(-1).d : rowsOf('desktop_backup_failed').map((r) => r.d)));
      const alert = await alertText(page);
      check(`…the dialog shows the dest_forbidden label (${what})`, alert.includes('não pode ser usada'), alert);
      check(`…nothing written in ${what}`, backupsIn(dir).length === 0 && fs.readdirSync(dir).every((n) => !n.startsWith('jarbas-backup')));
    }
    check('…nothing written anywhere', backupsIn(backupDest).length === 0 && backupsIn(dataDir).length === 0 && backupsIn(userData).length === 0);
    fs.rmSync(path.join(dataDir, 'sub'), { recursive: true, force: true });
    await shot(page, '3s1-forbidden.png');
  }

  // ---- 3. the backup ----
  let folder;
  {
    await stubPicker(app, backupDest);
    await openBackup(page);
    await button(page, 'Fazer backup agora').click();
    const done = await reached(async () => (await statusText(page)).includes('último backup:'), 'backup done', 60_000);
    check('"Fazer backup agora" finishes with "último backup: …"', !!done, await statusText(page));
    await shot(page, '3s1-backup.png');
    const names = backupsIn(backupDest);
    check('one jarbas-backup-<AAAA-MM-DD-HHMMSS> folder was created in the picked destination', names.length === 1, names.join(','));
    folder = path.join(backupDest, names[0] ?? 'none');
    const files = walk(folder);
    check('it holds data/jarbas.db, profile/voice-settings.json, profile/routines.json and manifest.json', ['data/jarbas.db', 'manifest.json', 'profile/routines.json', 'profile/voice-settings.json'].every((f) => files.includes(f)), files.join(','));
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
    check('manifest v1 with app/protocol/db versions and sorted entries', manifest.version === 1 && manifest.protocolVersion === PROTOCOL_VERSION && Number.isInteger(manifest.db?.userVersion) && manifest.db.userVersion === manifest.db.migrations && manifest.recordings === false && JSON.stringify(manifest.files.map((f) => f.path)) === JSON.stringify([...manifest.files.map((f) => f.path)].sort()), JSON.stringify({ v: manifest.version, p: manifest.protocolVersion, db: manifest.db }));
    check('the manifest lists exactly the files in the folder', JSON.stringify(manifest.files.map((f) => f.path)) === JSON.stringify(files.filter((f) => f !== 'manifest.json')), files.join(','));
    const hashesOk = manifest.files.every((f) => fs.statSync(path.join(folder, ...f.path.split('/'))).size === f.bytes && sha(path.join(folder, ...f.path.split('/'))) === f.sha256);
    check('every file matches its manifest entry (size and SHA-256) and the manifest digest matches', hashesOk && digest(manifest.files) === manifest.sha256);
    // positive control: the digest helper is sensitive (a changed byte count changes it)
    check('…(control: the digest changes when an entry changes)', digest(manifest.files.map((f, i) => (i === 0 ? { ...f, bytes: f.bytes + 1 } : f))) !== manifest.sha256);
    check('no absolute path of the origin inside the manifest', !fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8').includes(path.basename(tmp)));
    // never: daemon.json, run/, sessions/, the lock, engines, status.json
    check('nothing excluded is inside (daemon.json, run/, sessions/, daemon.lock.db, engines, status.json)', !files.some((f) => /daemon\.json|daemon\.lock|^run\/|\/run\/|sessions\/|engines|status\.json|backups\//.test(f)), files.join(','));
    // positive control: the token is really findable by this grep in the file that holds it
    check('…(control: the grep finds the read token in run/daemon.json itself)', fs.readFileSync(runtime, 'latin1').includes(readToken));
    const leaky = files.filter((f) => {
      const text = fs.readFileSync(path.join(folder, f), 'latin1');
      return text.includes(readToken) || text.includes('controlToken');
    });
    check('the read token (and the word controlToken) appear in no file of the backup', leaky.length === 0, leaky.join(','));
    const copy = new DatabaseSync(path.join(folder, 'data', 'jarbas.db'), { readOnly: true });
    try {
      check('the copied database passes quick_check, holds the memory and the audit', copy.prepare('PRAGMA quick_check').get().quick_check === 'ok' && copy.prepare("SELECT count(*) AS n FROM memories WHERE status = 'ativa'").get().n === 1 && copy.prepare('SELECT count(*) AS n FROM audit').get().n > 0);
    } finally {
      copy.close();
    }
    check("the daemon's snapshot was deleted (nothing left under <dataDir>/backups)", !fs.existsSync(path.join(dataDir, 'backups')) || fs.readdirSync(path.join(dataDir, 'backups')).length === 0);
    const created = await reached(() => rowsOf('desktop_backup_created').at(-1)?.d, 'backup_created audited', 10_000);
    check('…audited as desktop_backup_created {bytes, files, recordings} (counts only)', !!created && Object.keys(created).sort().join(',') === 'bytes,files,recordings' && created.files === manifest.files.length && created.recordings === false, JSON.stringify(created));
    check('…and snapshot_db {bytes, userVersion}', rowsOf('snapshot_db').some((r) => Object.keys(r.d ?? {}).sort().join(',') === 'bytes,userVersion'));
    check('backup.json records the last backup', readPrefs()?.lastBackup?.ok === true, JSON.stringify(readPrefs()?.lastBackup));
    await closeDialog(page);
  }

  // ---- 4. the data changes ----
  await request(page, { type: 'add_memory', category: 'fato', text: 'segunda memória, depois do backup' });
  // the routine service ignores edits while a backup has it suspended (it resumes a moment after the backup ends): send until it takes
  await waitFor(async () => {
    await sendToMain(page, { type: 'routines_delete', id: 'e2e-rotina' });
    await new Promise((r) => setTimeout(r, 300));
    return !readRoutines()?.routines.some((r) => r.id === 'e2e-rotina');
  }, 'routine deleted');
  check('after the backup: two memories, the routine deleted', (await memories(page)).length === 2);

  // ---- 5. a backup "of a newer version" is refused ----
  {
    const newer = path.join(newerRoot, path.basename(folder));
    fs.cpSync(folder, newer, { recursive: true });
    const m = JSON.parse(fs.readFileSync(path.join(newer, 'manifest.json'), 'utf8'));
    fs.writeFileSync(path.join(newer, 'manifest.json'), JSON.stringify({ ...m, db: { userVersion: 999, migrations: 999 } }));
    await stubPicker(app, newer);
    await openBackup(page);
    await button(page, 'Restaurar de uma pasta…').click();
    const alert = await reached(async () => ((await alertText(page)).includes('versão mais nova') ? await alertText(page) : false), 'newer alert', 15_000);
    check('a backup with a higher user_version is refused: "backup de uma versão mais nova"', !!alert, String(alert));
    const failedRow = await reached(() => rowsOf('desktop_restore_failed').some((r) => r.detail !== undefined && JSON.stringify(r.d) === JSON.stringify({ code: 'newer_version' })), 'restore_failed audited', 10_000);
    check('…no confirmation group, audited desktop_restore_failed exactly {code: newer_version}', (await dialog(page).getByRole('group', { name: 'Confirmar restauração' }).count()) === 0 && !!failedRow, JSON.stringify(rowsOf('desktop_restore_failed').map((r) => r.d)));
    await closeDialog(page);
  }

  // ---- 5b. codes only in the live database BEFORE the restore (these rows move to the aside database) ----
  auditSweep('live db before the restore', auditRows(), { desktop_backup_failed: 3, snapshot_db: 1, desktop_backup_created: 1, desktop_restore_failed: 1 });

  // ---- 6. the restore ----
  {
    await stubPicker(app, folder);
    await openBackup(page);
    await button(page, 'Restaurar de uma pasta…').click();
    const group = dialog(page).getByRole('group', { name: 'Confirmar restauração' });
    await waitFor(async () => (await group.count()) === 1, 'pending restore', 15_000);
    const text = await group.innerText();
    check('the confirmation shows the backup date and the counts read from the snapshot (1 memória)', text.includes('1 memória') && text.includes('Backup de'), text.replace(/\n/g, ' ').slice(0, 200));
    const restore = group.getByRole('button', { name: 'Restaurar', exact: true });
    await group.getByLabel('Digite restaurar para confirmar').fill('sim');
    check('"Restaurar" stays disabled with another word', await restore.isDisabled());
    await group.getByLabel('Digite restaurar para confirmar').fill('restaurar');
    await waitFor(async () => !(await restore.isDisabled()), 'restore enabled');
    await shot(page, '3s1-confirm.png');
    // a marker on this page's window: it disappears only if main really reloads the renderer after the swap
    await page.evaluate(() => {
      window.__e2eMarker = 1;
    });
    check('…(control: the reload marker is set on the page before the restore)', (await page.evaluate(() => window.__e2eMarker)) === 1);
    await restore.click();
    const second = await waitFor(
      async () => {
        const r = readRuntime();
        return r && r.pid !== first.pid && alive(r.pid) ? r : undefined;
      },
      'new daemon',
      90_000,
    );
    pids.set(`jarbasd-${++daemons}`, second.pid);
    const reloaded = await reached(() => page.evaluate(() => window.__e2eMarker === undefined), 'page reloaded', 60_000);
    check('the renderer page was reloaded after the restore (the marker is gone)', !!reloaded);
    await waitFor(async () => {
      await connected(page);
      return true;
    }, 'reconnected after the reload', 120_000);
    check('the daemon was stopped and a new one started; the app reconnected', !alive(first.pid), `${first.pid} -> ${second.pid}`);
    check('the restored database has one memory again', (await reached(async () => (await memories(page)).length === 1, 'one memory', 20_000)) === true);
    check('the routine is back in the profile', readRoutines()?.routines.some((r) => r.id === 'e2e-rotina') === true);
    const aside = asides();
    check('the previous data is aside in <dataDir>/restore-aside-<ts>/ and <userData>/restore-aside-<ts>/', aside.length === 2, aside.join(','));
    const asideData = fs.readdirSync(dataDir).find((n) => ASIDE.test(n));
    const asideRows = asideData ? auditRowsOf(path.join(dataDir, asideData, 'jarbas.db')) : [];
    const started = rowsOf('desktop_restore_started', asideRows).at(-1)?.d;
    check('desktop_restore_started {backupAt} was audited before the stop (it lives in the aside database)', !!started && Object.keys(started).join(',') === 'backupAt' && Number.isInteger(started.backupAt), JSON.stringify(started));
    check('…(control: the aside database holds the second memory, the restored one does not)', asideData !== undefined && (() => {
      const db = new DatabaseSync(path.join(dataDir, asideData, 'jarbas.db'), { readOnly: true });
      try {
        return db.prepare("SELECT count(*) AS n FROM memories WHERE status = 'ativa'").get().n === 2;
      } finally {
        db.close();
      }
    })());
    // codes only in the aside database (the pre-restore rows plus restore_started), swept before it is deleted
    auditSweep('aside db', asideRows, { desktop_backup_failed: 3, snapshot_db: 1, desktop_backup_created: 1, desktop_restore_failed: 1, desktop_restore_started: 1 });
    const doneRow = await reached(() => rowsOf('desktop_restore_done').at(-1), 'restore_done audited', 20_000);
    check('desktop_restore_done {} is audited in the restored database once the new daemon is up', !!doneRow && JSON.stringify(doneRow.d) === '{}', JSON.stringify(doneRow?.d));
    await openBackup(page);
    const restoredStatus = await reached(async () => ((await statusText(page)).includes('restaurado em') ? await statusText(page) : false), 'restored status', 15_000);
    check('the dialog says "restaurado em …" and offers to delete the 2 aside folders', !!restoredStatus && (await button(page, 'Apagar cópias antigas (2)').count()) === 1, await statusText(page));
    await shot(page, '3s1-restored.png');
    const prefs = JSON.parse(fs.readFileSync(path.join(userData, 'backup.json'), 'utf8'));
    check('the restore in-progress marker is gone from backup.json after the restore', !('restoreInProgress' in prefs) && prefs.lastRestore?.ok === true, JSON.stringify(Object.keys(prefs)));
    // two real clicks: the first only arms the confirmation (nothing deleted yet)
    await button(page, 'Apagar cópias antigas (2)').click();
    const delGroup = dialog(page).getByRole('group', { name: 'Apagar cópias antigas' });
    await waitFor(async () => (await delGroup.count()) === 1, 'delete confirmation', 10_000);
    check('the first "Apagar cópias antigas" click only arms the confirmation (the asides are still there)', asides().length === 2, asides().join(','));
    await delGroup.getByRole('button', { name: 'Apagar mesmo assim (2)' }).click();
    check('"Apagar mesmo assim" removes them', !!(await reached(() => asides().length === 0, 'asides gone', 10_000)), asides().join(','));
    await closeDialog(page);
  }

  // ---- 7. the daily automatic backup ----
  {
    await stubPicker(app, autoDest);
    await openBackup(page);
    check('…(control: the auto folder is empty before the toggle)', backupsIn(autoDest).length === 0);
    await dialog(page).getByRole('checkbox', { name: 'Backup automático diário (mantém os 7 últimos)' }).click();
    const prefs = await reached(() => (readPrefs()?.auto?.enabled === true ? readPrefs() : false), 'auto enabled', 10_000);
    check('the daily toggle picks the folder once and records it in backup.json', !!prefs && prefs.auto.folder === autoDest, JSON.stringify(prefs?.auto));
    const made = await reached(() => backupsIn(autoDest).length >= 1, 'auto backup', 45_000);
    check('the first automatic backup runs within the first tick', !!made, backupsIn(autoDest).join(','));
    const autoFolder = backupsIn(autoDest)[0];
    const autoManifest = autoFolder !== undefined ? await reached(() => fs.existsSync(path.join(autoDest, autoFolder, 'manifest.json')), 'auto manifest', 20_000) : false;
    check('…and its folder holds a manifest.json (a finished backup)', !!autoManifest, autoFolder ?? 'none');
    const autoRow = await reached(() => rowsOf('desktop_backup_auto').at(-1)?.d, 'backup_auto audited', 10_000);
    check('…audited as desktop_backup_auto {ok: true}; lastRunAt stamped', JSON.stringify(autoRow) === JSON.stringify({ ok: true }) && Number.isInteger(readPrefs()?.auto?.lastRunAt), JSON.stringify(autoRow));
    await shot(page, '3s1-auto.png');
    await closeDialog(page);
  }

  // ---- 8. the audit holds codes and counts only ----
  {
    // the restored database: the backup's copy (the 3 refusals, audited before the snapshot; snapshot_db is audited
    // after it, so it is not in the copy) + restore_done + the automatic backup (snapshot_db, backup_created, backup_auto)
    auditSweep('restored live db', auditRows(), { desktop_backup_failed: 3, desktop_restore_done: 1, snapshot_db: 1, desktop_backup_created: 1, desktop_backup_auto: 1 });
    check('nothing of this run landed in the stand-in home', fs.readdirSync(home).length === 0, fs.readdirSync(home).join(','));
  }
} catch (e) {
  exitCode = 1;
  log('ERROR', e instanceof Error ? e.stack : e);
} finally {
  try {
    const page = app?.windows()[0];
    if (page) await shot(page, '3s1-final.png').catch(() => {});
  } catch {
    /* best effort */
  }
  await app?.close().catch(() => {});
  const gone = await reached(async () => !fs.existsSync(runtime), 'daemon exit', 15_000);
  check('daemon exited with the app', !!gone);
  const dead = await reached(async () => [...pids.values()].every((p) => !alive(p)), 'processes exit', 15_000);
  const left = [...pids].filter(([, p]) => alive(p)).map(([l, p]) => `${l}:${p}`);
  check('no tracked process left (electron and both daemons)', !!dead, left.join(','));
  for (const [, p] of pids) forceKill(p);
}

const failed = results.filter((r) => !r.ok);
log(`run took ${Math.round((Date.now() - t0) / 1000)} s`);
log(`${results.length - failed.length}/${results.length} checks passed${exitCode ? ' (aborted by an error)' : ''}; screenshots in ${shots}`);
assert.ok(results.length > 0);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
} catch (e) {
  log('could not remove the temp dir', tmp, e instanceof Error ? e.message : e);
}
process.exit(failed.length > 0 || exitCode ? 1 : 0);
