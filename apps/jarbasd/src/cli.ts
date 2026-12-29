import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { getPlatform } from '@jarbas/platform';
import { MONITOR_FOLDER, RESEARCH_FOLDER } from './bundled-skills';
import { DaemonAlreadyRunningError, type DaemonOptions, type RunningDaemon, startDaemon } from './daemon';
import { createExitTrail } from './exit-trail';
import type { Logger } from './server';

/** JSON lines on stderr (never stdout: that carries the `ready` line). */
export const log: Logger = (msg, extra) => {
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), msg, ...extra })}\n`);
};

/** Below the desktop supervisor's own wait (10 s after the stdin close), so the daemon's cleanup runs before it kills us. */
export const SHUTDOWN_DEADLINE_MS = 8000;

const errText = (err: unknown) => (err instanceof Error ? (err.stack ?? err.message) : String(err));

export interface StopDeps {
  /** The running daemon, once startDaemon() has resolved. */
  daemon(): Pick<RunningDaemon, 'shutdown' | 'cleanupSync'> | undefined;
  exit(code: number): void;
  log: Logger;
  deadlineMs?: number;
}

/**
 * The one way out of the process. A request arriving before the daemon exists is remembered (`pending()`) and
 * honoured by the caller right after start. Every exit path (done, failed, deadline) leaves no runtime file or lock.
 */
export function createStop(d: StopDeps): { stop(code: number): void; pending(): number | undefined } {
  const deadlineMs = d.deadlineMs ?? SHUTDOWN_DEADLINE_MS;
  let stopping = false;
  let pendingExit: number | undefined;
  const stop = (code: number) => {
    if (stopping) return;
    const daemon = d.daemon();
    if (!daemon) {
      pendingExit ??= code;
      return;
    }
    stopping = true;
    // Deliberately NOT unref'd: if shutdown stalls with nothing else alive, the loop would otherwise drain
    // and the process would exit 0 without having finished. Both outcomes end in process.exit anyway.
    const timer = setTimeout(() => {
      d.log('shutdown timed out', { afterMs: deadlineMs });
      daemon.cleanupSync();
      d.exit(1);
    }, deadlineMs);
    void daemon.shutdown().then(
      () => {
        clearTimeout(timer);
        d.exit(code);
      },
      (err) => {
        clearTimeout(timer);
        d.log('shutdown failed', { error: errText(err) });
        daemon.cleanupSync();
        d.exit(code || 1);
      },
    );
  };
  return { stop, pending: () => pendingExit };
}

export async function runCli(factories: DaemonOptions['factories'], extra: Pick<DaemonOptions, 'brain' | 'external' | 'accounts' | 'hermes' | 'remoteBridges' | 'media' | 'pc'> = {}): Promise<void> {
  let dataDir: string;
  let exitOnStdinClose = false;
  try {
    // pnpm 10 forwards a literal leading '--' (`pnpm start -- --data-dir X`); parseArgs would treat everything after it as positional.
    const args = process.argv.slice(2);
    if (args[0] === '--') args.shift();
    const { values } = parseArgs({ args, options: { 'data-dir': { type: 'string' }, 'exit-on-stdin-close': { type: 'boolean' } } });
    exitOnStdinClose = values['exit-on-stdin-close'] === true;
    dataDir = values['data-dir'] ?? getPlatform().dataDir();
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ type: 'error', message: err instanceof Error ? err.message : String(err) })}\n`);
    process.exit(2);
  }

  // stop() exists before the daemon so the network `shutdown` hook can be wired at start;
  // a request arriving before startDaemon() resolves is remembered and honoured right after.
  let daemon: RunningDaemon | undefined;
  // Every way out leaves a trail (audit `daemon_exit` + <dataDir>/logs/jarbasd.log); `log` below is the file-and-stderr one
  const trail = createExitTrail({
    dataDir,
    log,
    audit: (action, detail) => {
      if (!daemon) throw new Error('no daemon yet');
      daemon.audit.record('system', action, detail);
    },
  });
  const tlog = trail.log;
  const { stop, pending } = createStop({ daemon: () => daemon, exit: (code) => process.exit(code), log: tlog });
  const stopFor = (reason: string, code: number, error?: unknown) => {
    trail.note(reason, code, error);
    stop(code);
  };
  // Whatever ends the process from here on (an exit we did not route through stop() included) leaves no runtime file.
  process.on('exit', (code) => {
    trail.note('exit', code);
    daemon?.cleanupSync();
  });
  process.on('beforeExit', (code) => trail.note('before_exit', code));

  try {
    daemon = await startDaemon({ dataDir, factories, ...extra, bundled: { skills: true, projects: defaultProjects() }, log: tlog, onShutdownRequested: () => stopFor('shutdown_request', 0) });
    // The control token exists only here (stdout, read by the owning process) and in memory.
    process.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        port: daemon.port,
        controlToken: daemon.controlToken,
        readToken: daemon.readToken,
        nodeId: daemon.nodeId,
        pid: process.pid,
      })}\n`,
    );
    if (exitOnStdinClose) {
      // The owning console holds our stdin; when it goes away (even by crash) nobody can recover the control token.
      process.stdin.on('end', () => stopFor('stdin_closed', 0));
      process.stdin.on('close', () => stopFor('stdin_closed', 0));
      process.stdin.on('error', () => stopFor('stdin_closed', 0));
      process.stdin.resume();
    }
    process.once('SIGINT', () => stopFor('SIGINT', 0));
    process.once('SIGTERM', () => stopFor('SIGTERM', 0));
    // Windows console close / Ctrl+Break and a terminal hang-up elsewhere: same graceful path
    process.once('SIGBREAK', () => stopFor('SIGBREAK', 0));
    process.once('SIGHUP', () => stopFor('SIGHUP', 0));
    process.on('uncaughtException', (err) => {
      tlog('fatal uncaught exception', { error: errText(err) });
      stopFor('uncaught_exception', 1, err);
    });
    // A stray rejected promise must not take down every running session: log only (and leave a trail).
    process.on('unhandledRejection', (reason) => {
      tlog('unhandled rejection', { error: errText(reason) });
      trail.warn('daemon_unhandled_rejection', reason);
    });
    const early = pending();
    if (early !== undefined) stop(early);
  } catch (err) {
    if (err instanceof DaemonAlreadyRunningError) {
      process.stdout.write(`${JSON.stringify({ type: 'already_running', pid: err.pid })}\n`);
      process.exit(3);
    }
    tlog('failed to start', { error: errText(err) });
    trail.note('start_failed', 1, err);
    process.exit(1);
  }
}

/** Lote G: the folders research reports and monitor state live in, under Documents\Jarbas (registered as projects at every start). */
function defaultProjects(): { name: string; root: string }[] {
  const base = path.join(os.homedir(), 'Documents', 'Jarbas');
  return [
    { name: RESEARCH_FOLDER, root: path.join(base, RESEARCH_FOLDER) },
    { name: MONITOR_FOLDER, root: path.join(base, MONITOR_FOLDER) },
  ];
}
