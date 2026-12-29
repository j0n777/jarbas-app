import fs from 'node:fs';
import path from 'node:path';
import { redact } from '@jarbas/core';
import { createRotatingLog, type RotatingLog } from '@jarbas/platform';
import type { Logger } from './server';

/*
 * Why did the daemon go away? 35 starts against 16 stops in 14 days, and nothing said how the 19 others ended. Every
 * way out leaves a trail: an audit row `daemon_exit {code, reason}` (the first reason wins) and a line in the rotating
 * file `<dataDir>/logs/jarbasd.log` (5 files, size-capped, the log redaction on every line). Reasons are fixed codes;
 * an error text goes to the file only, redacted, never into the audit.
 */

export const DAEMON_LOG_DIR = 'logs';
export const DAEMON_LOG_FILE = 'jarbasd.log';

/** What the daemon's log takes on disk: the active file and its rotated copies (health.logBytes). 0 when there is none. */
export function daemonLogBytes(dataDir: string): number {
  const dir = path.join(dataDir, DAEMON_LOG_DIR);
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /^jarbasd(\.\d+)?\.log$/.test(f))
      .reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
  } catch {
    return 0; // no log yet, or a rotation renamed a file meanwhile
  }
}

export type ExitReason = 'shutdown_request' | 'stdin_closed' | 'uncaught_exception' | 'unhandled_rejection' | 'before_exit' | 'exit' | (string & {});

export interface ExitTrailDeps {
  dataDir: string;
  /** The audit write (the daemon's, once it exists); may throw when the store is already closed. */
  audit(action: string, detail: Record<string, unknown>): void;
  /** The daemon's stderr logger: every file line is also sent there. */
  log: Logger;
  file?: RotatingLog;
}

export interface ExitTrail {
  /** A file-and-stderr logger (what the daemon should use as its `log`). */
  log: Logger;
  /** Records `daemon_exit` once (the first reason wins); later calls only add a line to the file. */
  note(reason: ExitReason, code: number | null, error?: unknown): void;
  /** A non-fatal event worth a trail (an unhandled rejection): one audit row and one file line, no exit. */
  warn(action: string, error: unknown): void;
}

export function createExitTrail(d: ExitTrailDeps): ExitTrail {
  const file = d.file ?? createRotatingLog({ file: path.join(d.dataDir, DAEMON_LOG_DIR, DAEMON_LOG_FILE), redact });
  const log: Logger = (msg, extra) => {
    d.log(msg, extra);
    file(msg, extra);
  };
  let audited = false;
  const textOf = (error: unknown): string | undefined => (error === undefined ? undefined : error instanceof Error ? (error.stack ?? error.message) : String(error));
  const note: ExitTrail['note'] = (reason, code, error) => {
    const text = textOf(error);
    file('daemon_exit', { code, reason, pid: process.pid, ...(text !== undefined ? { error: text.slice(0, 4000) } : {}) });
    if (audited) return;
    try {
      d.audit('daemon_exit', { code, reason, pid: process.pid });
      audited = true;
    } catch {
      // the store is closed or the process is dying: the file line above is the trail
    }
  };
  const warn: ExitTrail['warn'] = (action, error) => {
    file(action, { pid: process.pid, error: (textOf(error) ?? '').slice(0, 4000) });
    try {
      d.audit(action, { pid: process.pid });
    } catch {
      /* no store: the file line is the trail */
    }
  };
  return { log, note, warn };
}
