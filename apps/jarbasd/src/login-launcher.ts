import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountProvider } from '@jarbas/protocol';
import { ACCOUNT_COMMANDS, AccountError } from './accounts';

/*
 * Item 0 §1 — opens the Windows console with the tool's OWN login command, outside Jarbas. The only command that can run
 * comes from a closed table by provider (LOGIN_ARGS); the executable is the absolute path the daemon resolved, checked
 * by a strict pattern; the script travels as PowerShell -EncodedCommand (base64 of UTF-16LE), so no character of it is
 * ever seen by cmd.exe. The renderer sends only the provider (an enum).
 */
export const LOGIN_ARGS: Readonly<Record<AccountProvider, readonly string[]>> = {
  claude: ['auth', 'login'],
  codex: ['login'],
  opencode: ['auth', 'login'],
};

/** A drive-absolute path made of plain segments, ending in an executable/batch name. No quote, `$`, backtick, `%`, `&`, `^`, `;`, control character or UNC. */
const SAFE_EXE = /^[A-Za-z]:\\(?:[A-Za-z0-9 _.()-]+\\)*[A-Za-z0-9 _.()-]+\.(?:exe|cmd|bat)$/i;
const SAFE_ROOT = /^[A-Za-z]:\\[A-Za-z0-9_.\\-]*$/;

export function buildLoginCommand(provider: AccountProvider, exe: string, env?: { SystemRoot?: string }): { file: string; args: string[]; script: string } {
  const root = env?.SystemRoot ?? 'C:\\Windows';
  if (!SAFE_ROOT.test(root)) throw new AccountError('launch_failed');
  if (!SAFE_EXE.test(exe) || exe.split('\\').some((seg) => seg === '.' || seg === '..')) throw new AccountError('launch_failed');
  const script = `Write-Host 'Jarbas: conclua o login nesta janela e depois feche-a.'; & '${exe}' ${LOGIN_ARGS[provider].join(' ')}`;
  const powershell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return {
    file: path.win32.join(root, 'System32', 'cmd.exe'),
    args: ['/d', '/c', 'start', '', powershell, '-NoLogo', '-NoExit', '-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    script,
  };
}

export interface LoginLauncher {
  launch(provider: AccountProvider): Promise<void>;
}

export function windowsLoginLauncher(o: {
  resolve(name: string): Promise<string | undefined>;
  spawn?: typeof nodeSpawn;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}): LoginLauncher {
  return {
    async launch(provider) {
      if ((o.platform ?? process.platform) !== 'win32') throw new AccountError('unsupported_platform');
      const exe = await o.resolve(ACCOUNT_COMMANDS[provider].binary);
      if (!exe) throw new AccountError('not_installed');
      const env = o.env ?? process.env;
      const cmd = buildLoginCommand(provider, exe, { SystemRoot: env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows' });
      const spawnFn = o.spawn ?? nodeSpawn;
      await new Promise<void>((resolve, reject) => {
        try {
          const child = spawnFn(cmd.file, cmd.args, { detached: true, stdio: 'ignore', windowsHide: false, shell: false });
          child.once('error', () => reject(new AccountError('launch_failed')));
          child.once('spawn', () => resolve());
          child.unref();
        } catch {
          reject(new AccountError('launch_failed'));
        }
      });
    },
  };
}

/**
 * TEST ONLY: records the request and flips the provider to logged in in the fake accounts file (what the user finishing
 * the login in the console window would cause). Never spawns anything.
 */
export function fakeLoginLauncher(o: { logFile: string; accountsFile: string }): LoginLauncher {
  return {
    async launch(provider) {
      fs.appendFileSync(o.logFile, `${JSON.stringify({ provider })}\n`);
      let current: Record<string, unknown> = {};
      try {
        const j: unknown = JSON.parse(fs.readFileSync(o.accountsFile, 'utf8'));
        if (typeof j === 'object' && j !== null) current = j as Record<string, unknown>;
      } catch {
        // no file yet
      }
      fs.writeFileSync(o.accountsFile, JSON.stringify({ ...current, [provider]: 'logged_in' }));
    },
  };
}
