import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const EXEC_TIMEOUT_MS = 5000;
const EXEC_RETRY_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MAX_PID = 2 ** 31 - 1;

/**
 * Absolute path of a System32 tool. SystemRoot is read from the daemon's own `process.env` only,
 * never from a caller-supplied (agent) environment. Fails closed: throws if it is missing or not a
 * local-drive absolute path (rejects relative, drive-relative and UNC roots).
 */
export function system32(exe: string): string {
  const root = process.env.SystemRoot || process.env.SYSTEMROOT;
  if (!root || !/^[A-Za-z]:[\\/]/.test(root)) {
    throw new Error('SystemRoot is not set to an absolute local Windows path');
  }
  return path.win32.join(root, 'System32', exe);
}

const exists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** `'gone'` when the group does not exist (ESRCH), `'alive'` otherwise. */
const groupState = (pid: number): 'alive' | 'gone' => {
  try {
    process.kill(-pid, 0);
    return 'alive';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'alive';
  }
};

/**
 * Terminates `pid` and every descendant.
 *
 * POSIX: callers MUST have spawned the target as a process-group leader (node-pty sessions, or
 * `detached: true`); the whole group `-pid` is signalled. Only when no such group exists (ESRCH) do
 * we fall back to signalling the single pid.
 * Windows: `taskkill /T /F`; throws if the process is still alive afterwards.
 */
export async function killTree(pid: number, osName: NodeJS.Platform = process.platform): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1 || pid > MAX_PID) return;
  if (!exists(pid) && (osName === 'win32' || groupState(pid) === 'gone')) return;

  if (osName === 'win32') {
    const taskkill = system32('taskkill.exe'); // outside the try: a missing SystemRoot must surface
    try {
      await execFileAsync(taskkill, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: EXEC_TIMEOUT_MS,
      });
    } catch {
      // exit 128 = process not found (fine); anything else is judged by the liveness check below
    }
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && exists(pid)) await sleep(50);
    if (exists(pid)) throw new Error(`killTree: process ${pid} is still alive after taskkill`);
    return;
  }

  const useGroup = groupState(pid) === 'alive';
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(useGroup ? -pid : pid, sig);
    } catch {
      // gone
    }
  };
  const stillThere = () => (useGroup ? groupState(pid) === 'alive' : exists(pid));
  signal('SIGTERM');
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && stillThere()) await sleep(50);
  if (stillThere()) signal('SIGKILL');
}

/**
 * Resolves a bare command name to an absolute executable path (or undefined if not found/unsafe).
 * Throws on Windows if the daemon's own SystemRoot is unusable (fail closed); `env` is only the
 * search environment (PATH) and never influences which `where.exe` is executed.
 */
export async function resolveExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  osName: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const pathMod = osName === 'win32' ? path.win32 : path.posix;
  if (pathMod.isAbsolute(name)) {
    try {
      if (!fs.statSync(name).isFile()) return undefined;
      if (osName !== 'win32') fs.accessSync(name, fs.constants.X_OK);
      return name;
    } catch {
      return undefined;
    }
  }
  if (!SAFE_NAME.test(name) || name.startsWith('-')) return undefined;
  // cwd must not be user-writable: where.exe searches the current directory first.
  const cwd = osName === 'win32' ? path.win32.dirname(system32('where.exe')) : '/';
  // a search cut by its time limit says nothing about the program: on a busy PC it is asked once more, with room to spare
  const search = async (file: string, args: string[]) => {
    const opts = { env, cwd, windowsHide: true };
    try {
      return await execFileAsync(file, args, { ...opts, timeout: EXEC_TIMEOUT_MS });
    } catch (err) {
      if ((err as { killed?: boolean }).killed !== true) throw err;
      return await execFileAsync(file, args, { ...opts, timeout: EXEC_RETRY_TIMEOUT_MS });
    }
  };
  try {
    if (osName === 'win32') {
      const { stdout } = await search(path.win32.join(cwd, 'where.exe'), [name]);
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      return lines.find((l) => l.toLowerCase().endsWith('.exe')) ?? lines.find((l) => /\.(cmd|bat)$/i.test(l));
    }
    const { stdout } = await search('/bin/sh', ['-c', 'command -v -- "$1"', 'sh', name]);
    const out = stdout.trim();
    return path.posix.isAbsolute(out) ? out : undefined;
  } catch {
    return undefined;
  }
}
