import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKUP_AUTO_CHECK_MS, BACKUP_KEEP, autoBackupDue, pruneBackups } from '../../src/main/backup/auto';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-backup-auto-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
/** Local-time instants. */
const at = (day: number, h: number, m = 0) => new Date(2026, 9, day, h, m, 0, 0).getTime();

describe('autoBackupDue (daily: the first check of each local day with the connection open)', () => {
  it('due without a lastRunAt, and once lastRunAt is before today 00:00; never twice a day; a clock set back does not repeat', () => {
    expect(autoBackupDue(at(15, 9), undefined)).toBe(true);
    expect(autoBackupDue(at(15, 9, 1), at(15, 9))).toBe(false);
    expect(autoBackupDue(at(15, 23, 59), at(15, 0, 1))).toBe(false);
    expect(autoBackupDue(at(16, 0, 0), at(15, 23, 59))).toBe(true);
    expect(autoBackupDue(at(16, 18), at(15, 9))).toBe(true); // the app opened only in the evening: still today's
    expect(autoBackupDue(at(15, 8), at(15, 9))).toBe(false); // lastRunAt in the future (clock set back): not again
    expect(autoBackupDue(at(14, 10), at(15, 9))).toBe(false); // set back less than 24 h (to the day before): not again either
    expect(autoBackupDue(at(14, 9), at(15, 9))).toBe(false); // exactly 24 h ahead: not yet
    expect(autoBackupDue(at(14, 8, 59), at(15, 9))).toBe(true); // more than 24 h ahead: a stale future stamp, due
    expect(autoBackupDue(at(15, 9), new Date(2027, 0, 1).getTime())).toBe(true); // a stamp months ahead never blocks the backups
    expect(autoBackupDue(at(15, 0, 0), at(15, 0, 0))).toBe(false);
    expect(autoBackupDue(Number.NaN, undefined)).toBe(false);
    expect(autoBackupDue(Number.POSITIVE_INFINITY, undefined)).toBe(false);
    expect(BACKUP_AUTO_CHECK_MS).toBe(30_000);
    expect(BACKUP_KEEP).toBe(7);
  });

  it('a whole day simulated in 30 s checks runs exactly once', () => {
    let last: number | undefined = at(14, 22);
    let runs = 0;
    for (let t = at(15, 0, 0) - 60_000; t < at(16, 0, 0); t += BACKUP_AUTO_CHECK_MS) {
      if (autoBackupDue(t, last)) {
        last = t; // stamped before the run (3R pattern)
        runs++;
      }
    }
    expect(runs).toBe(1);
    expect(last).toBe(at(15, 0, 0));
  });
});

describe('pruneBackups (keep the newest 7 jarbas-backup-* folders with a manifest; nothing else is touched)', () => {
  it('removes the oldest valid backups beyond keep; keeps odd names, folders without manifest, files, links', async () => {
    const dir = path.join(root, 'auto');
    fs.mkdirSync(dir);
    // created newest first: the order on disk / mtime never decides, only the name
    const names = Array.from({ length: 9 }, (_, i) => `jarbas-backup-2026-10-${String(i + 1).padStart(2, '0')}-030000`);
    for (const nm of [...names].reverse()) {
      fs.mkdirSync(path.join(dir, nm, 'data'), { recursive: true });
      fs.writeFileSync(path.join(dir, nm, 'manifest.json'), '{}');
      fs.writeFileSync(path.join(dir, nm, 'data', 'jarbas.db'), 'x');
    }
    fs.mkdirSync(path.join(dir, 'jarbas-backup-2026-01-01-000000')); // no manifest: not ours to delete
    fs.mkdirSync(path.join(dir, 'my-notes'));
    fs.writeFileSync(path.join(dir, 'my-notes', 'manifest.json'), '{}');
    fs.writeFileSync(path.join(dir, 'jarbas-backup-2026-01-02-000000'), 'a file');
    fs.mkdirSync(path.join(dir, 'jarbas-backup-2026-01-03-000000'));
    fs.mkdirSync(path.join(dir, 'jarbas-backup-2026-01-03-000000', 'manifest.json')); // a directory named manifest.json: not a backup
    fs.mkdirSync(path.join(dir, 'jarbas-backup-2026-01-04-000000'));
    fs.writeFileSync(path.join(dir, 'jarbas-backup-2026-01-04-000000', 'manifest.json'), 'half a manifest {'); // does not parse: not a finished backup
    fs.mkdirSync(path.join(dir, 'jarbas-backup-2026-1-05-000000'));
    fs.writeFileSync(path.join(dir, 'jarbas-backup-2026-1-05-000000', 'manifest.json'), '{}'); // not the exact name pattern
    // a link named like an old backup, to a folder that looks like one: never followed, never removed
    const target = path.join(root, 'elsewhere');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'manifest.json'), '{}');
    fs.symlinkSync(target, path.join(dir, 'jarbas-backup-2025-01-01-000000'), 'junction');
    expect(await pruneBackups(dir)).toBe(2);
    const left = fs.readdirSync(dir).sort();
    expect(left).not.toContain(names[0]);
    expect(left).not.toContain(names[1]);
    for (const nm of names.slice(2)) expect(left).toContain(nm);
    for (const keep of ['jarbas-backup-2026-01-01-000000', 'my-notes', 'jarbas-backup-2026-01-02-000000', 'jarbas-backup-2026-01-03-000000', 'jarbas-backup-2026-01-04-000000', 'jarbas-backup-2026-1-05-000000', 'jarbas-backup-2025-01-01-000000']) expect(left).toContain(keep);
    expect(fs.existsSync(path.join(target, 'manifest.json'))).toBe(true);
    expect(await pruneBackups(dir)).toBe(0);
    expect(await pruneBackups(dir, 3)).toBe(4);
    const after = fs.readdirSync(dir).filter((x) => names.includes(x)).sort();
    expect(after).toEqual(names.slice(6));
    expect(fs.existsSync(path.join(target, 'manifest.json'))).toBe(true);
    expect(fs.lstatSync(path.join(dir, 'jarbas-backup-2025-01-01-000000')).isSymbolicLink()).toBe(true);
    expect(await pruneBackups(path.join(root, 'missing'))).toBe(0);
  });

  it('a non-finite keep falls back to BACKUP_KEEP (never deletes everything)', async () => {
    const dir = path.join(root, 'keep-guard');
    for (let i = 1; i <= 9; i++) {
      const nm = path.join(dir, `jarbas-backup-2026-10-${String(i).padStart(2, '0')}-030000`);
      fs.mkdirSync(nm, { recursive: true });
      fs.writeFileSync(path.join(nm, 'manifest.json'), '{}');
    }
    expect(await pruneBackups(dir, Number.NaN)).toBe(2);
    expect(await pruneBackups(dir, Number.POSITIVE_INFINITY)).toBe(0);
    expect(fs.readdirSync(dir)).toHaveLength(7);
  });
});
