import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { type Notification, notify, withdrawNotification } from './notify';

const execFileAsync = promisify(execFile);

export type OsName = 'win32' | 'darwin' | 'linux';

export interface Platform {
  os: OsName;
  dataDir(): string;
  defaultShell(): { command: string; args: string[] };
  /** Creates `dir` (recursively) and restricts it to the current user only. */
  secureDir(dir: string): Promise<void>;
  /** Native OS notification (see `notify`); rejects on failure. */
  notify(n: Notification): Promise<void>;
  /** Best effort removal of a tagged notification from the OS history (Windows only; a no-op elsewhere). */
  withdrawNotification(id: { tag: string; group: string }): Promise<void>;
}

export function getPlatform(osName: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Platform {
  const name: OsName = osName === 'win32' || osName === 'darwin' ? osName : 'linux';
  const p = name === 'win32' ? path.win32 : path.posix;

  return {
    os: name,
    dataDir() {
      if (name === 'win32') return p.join(env.APPDATA || p.join(os.homedir(), 'AppData', 'Roaming'), 'Jarbas');
      if (name === 'darwin') return p.join(os.homedir(), 'Library', 'Application Support', 'Jarbas');
      return p.join(env.XDG_DATA_HOME || p.join(os.homedir(), '.local', 'share'), 'jarbas');
    },
    defaultShell() {
      if (name === 'win32') return { command: 'powershell.exe', args: ['-NoLogo'] };
      return { command: env.SHELL || (name === 'darwin' ? '/bin/zsh' : '/bin/bash'), args: ['-l'] };
    },
    notify: (n) => notify(n, { osName }),
    withdrawNotification: (id) => withdrawNotification(id, { osName }),
    async secureDir(dir) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      if (name === 'win32') {
        const username = os.userInfo().username;
        const account = env.USERDOMAIN ? `${env.USERDOMAIN}\\${username}` : username;
        // Remove inherited ACEs and grant full control to the current user only (inherited by children).
        await execFileAsync('icacls', [dir, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`]);
      } else {
        await fs.chmod(dir, 0o700);
      }
    },
  };
}

export * from './process';
export * from './env';
export * from './notify';
export * from './rotating-log';
