import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BackupPrefsStore, DEFAULT_BACKUP_PREFS, type BackupPrefs } from '../../src/main/backup/store';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-backup-store-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('BackupPrefsStore (<userData>/backup.json, the VoicePrefsStore pattern)', () => {
  it('no file: the defaults (auto off, nothing recorded); round-trip; invalid or corrupt → defaults + log', async () => {
    const file = path.join(dir, 'backup.json');
    const logs: string[] = [];
    const s = new BackupPrefsStore(file, (m) => void logs.push(m));
    expect(await s.load()).toEqual({ version: 1, auto: { enabled: false } });
    expect(DEFAULT_BACKUP_PREFS).toEqual({ version: 1, auto: { enabled: false } });
    const p: BackupPrefs = { version: 1, auto: { enabled: true, folder: 'D:\\Jarbas Backups', lastRunAt: 5 }, lastBackup: { at: 7, ok: true, bytes: 10, files: 2, recordings: false, folder: 'D:\\Jarbas Backups\\jarbas-backup-2026-10-07-101010' }, lastRestore: { at: 9, ok: false, code: 'swap_failed' } };
    await s.save(p);
    expect(await s.load()).toEqual(p);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(p);
    fs.writeFileSync(file, JSON.stringify({ ...p, token: 'x' }));
    expect(await s.load()).toEqual(DEFAULT_BACKUP_PREFS);
    fs.writeFileSync(file, 'not json');
    expect(await s.load()).toEqual(DEFAULT_BACKUP_PREFS);
    expect(logs).toEqual(['backup: settings file invalid; using the defaults', 'backup: settings file invalid; using the defaults']);
    await expect(s.save({ ...p, auto: { enabled: 'yes' } } as never)).rejects.toThrow('preferências de backup inválidas');
    expect(fs.readFileSync(file, 'utf8')).toBe('not json'); // an invalid save writes nothing
  });

  it('the restore in-progress marker round-trips; an extra key or a bad shape inside it is invalid (defaults)', async () => {
    const file = path.join(dir, 'marker', 'backup.json');
    const s = new BackupPrefsStore(file, () => {});
    const p: BackupPrefs = { version: 1, auto: { enabled: false }, restoreInProgress: { at: 5, asides: ['D:\\data\\restore-aside-2026-10-07-101010'] } };
    await s.save(p);
    expect(await s.load()).toEqual(p);
    fs.writeFileSync(file, JSON.stringify({ ...p, restoreInProgress: { ...p.restoreInProgress, extra: 1 } }));
    expect(await s.load()).toEqual(DEFAULT_BACKUP_PREFS);
    fs.writeFileSync(file, JSON.stringify({ ...p, restoreInProgress: { at: -1, asides: [] } }));
    expect(await s.load()).toEqual(DEFAULT_BACKUP_PREFS);
  });

  it('saves are atomic and serialized (no tmp left, the last one wins)', async () => {
    const file = path.join(dir, 'serial', 'backup.json');
    const s = new BackupPrefsStore(file, () => {});
    await Promise.all([1, 2, 3].map((n) => s.save({ version: 1, auto: { enabled: true, folder: `D:\\b${n}` } })));
    expect((await s.load()).auto.folder).toBe('D:\\b3');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['backup.json']);
  });
});
