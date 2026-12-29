import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const EXEC_TIMEOUT_MS = 5000;
const MAX_PID = 2 ** 31 - 1;

const validPid = (pid: number) => Number.isInteger(pid) && pid > 1 && pid <= MAX_PID;

/**
 * Pids of every process whose session id is `sid` (POSIX). A pty child is a session leader, so its
 * session contains the shell's background jobs even when they live in other process groups.
 * Uses `/usr/bin/pgrep -s <sid>` (macOS and Linux). Fallback when pgrep is missing:
 * `/bin/ps -A -o pid=,sid=` — the `sid` keyword is Linux procps only (macOS ps has no numeric sid).
 */
export async function listSessionPids(sid: number): Promise<number[]> {
  if (!validPid(sid)) return [];
  const opts = { timeout: EXEC_TIMEOUT_MS, cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } };
  try {
    const { stdout } = await execFileAsync('/usr/bin/pgrep', ['-s', String(sid)], opts);
    return stdout.split(/\s+/).filter(Boolean).map(Number).filter(validPid);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 1) return []; // pgrep: no match
    if (code !== 'ENOENT') throw err;
  }
  const { stdout } = await execFileAsync('/bin/ps', ['-A', '-o', 'pid=,sid='], opts); // Linux only
  const out: number[] = [];
  for (const line of stdout.split('\n')) {
    const [pid, sess] = line.trim().split(/\s+/).map(Number);
    if (pid !== undefined && sess === sid && validPid(pid)) out.push(pid);
  }
  return out;
}

export interface ReapOptions {
  /**
   * true only while the leader is known to be alive and ours (stop path, before exit was observed):
   * it then gets SIGHUP so an interactive shell hangs up its jobs. On the natural-exit path the
   * leader is dead, so its pid may already be recycled: never signal it directly.
   */
  hangup: boolean;
}

export interface ReapDeps {
  os?: NodeJS.Platform;
  list?: (sid: number) => Promise<number[]>;
  kill?: (pid: number, sig: NodeJS.Signals) => void;
  selfPid?: number;
  selfPpid?: number;
}

/**
 * Best-effort kill of everything left in the pty's session (POSIX). No-op on Windows: ConPTY
 * closes its clients and `killTree` on stop is the single authoritative kill there.
 *
 * All guards run BEFORE any signal: the session is listed first; if it contains the daemon (its pid
 * or parent — which also covers "sid is the daemon's own session") nothing is signalled. On the
 * natural-exit path an empty session returns, and a session that still lists the dead leader's pid
 * means that pid was recycled → abort. The group `-pid` is signalled only when members exist.
 */
export async function reapSession(pid: number, opts: ReapOptions, deps: ReapDeps = {}): Promise<void> {
  const osName = deps.os ?? process.platform;
  if (osName === 'win32') return;
  const selfPid = deps.selfPid ?? process.pid;
  const selfPpid = deps.selfPpid ?? process.ppid;
  if (!validPid(pid) || pid === selfPid || pid === selfPpid) return;
  const list = deps.list ?? listSessionPids;
  const kill =
    deps.kill ??
    ((p: number, sig: NodeJS.Signals) => {
      try {
        process.kill(p, sig);
      } catch {
        // gone or not ours
      }
    });

  const members = await list(pid);
  if (members.length === 0) return;
  if (members.includes(selfPid) || members.includes(selfPpid)) return;
  if (!opts.hangup && members.includes(pid)) return; // leader is dead: a live `pid` is a recycled pid

  if (opts.hangup) kill(pid, 'SIGHUP');
  for (const m of members) kill(m, 'SIGKILL');
  kill(-pid, 'SIGKILL');
}
