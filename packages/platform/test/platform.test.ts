import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPlatform } from '../src/index';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('platform', () => {
  it('uses APPDATA on Windows', () => {
    const p = getPlatform('win32', { APPDATA: 'C:\\Users\\x\\AppData\\Roaming' });
    expect(p.dataDir()).toBe('C:\\Users\\x\\AppData\\Roaming\\Jarbas');
    expect(p.defaultShell().command).toBe('powershell.exe');
  });

  it('falls back when APPDATA / XDG_DATA_HOME / SHELL are empty', () => {
    const win = getPlatform('win32', { APPDATA: '' }).dataDir();
    expect(path.win32.isAbsolute(win)).toBe(true);
    expect(win).toBe(path.win32.join(os.homedir(), 'AppData', 'Roaming', 'Jarbas'));
    const linux = getPlatform('linux', { XDG_DATA_HOME: '', SHELL: '' });
    expect(linux.dataDir()).toBe(path.posix.join(os.homedir(), '.local', 'share', 'jarbas'));
    expect(linux.defaultShell().command).toBe('/bin/bash');
  });

  it('uses Application Support on macOS', () => {
    const p = getPlatform('darwin', { SHELL: '/bin/zsh' });
    expect(p.dataDir().endsWith('Library/Application Support/Jarbas')).toBe(true);
    expect(p.defaultShell()).toEqual({ command: '/bin/zsh', args: ['-l'] });
  });

  it('creates a directory readable only by the current user', async () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-plat-')), 'data');
    tmpDirs.push(path.dirname(dir));
    await getPlatform().secureDir(dir);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    if (process.platform === 'win32') {
      const acl = execFileSync('icacls', [dir], { encoding: 'utf8' });
      expect(acl).not.toMatch(/BUILTIN\\Users|Everyone|Authenticated Users/i);
      expect(acl.toLowerCase()).toContain(os.userInfo().username.toLowerCase());
    } else {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
  });
});
