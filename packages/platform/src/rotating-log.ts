import fs from 'node:fs';
import path from 'node:path';

/*
 * A size-capped rotating text log (`name.log`, `name.1.log` … `name.<files-1>.log`) written synchronously: it must work
 * in the last moments of a dying process, where nothing async runs. Every line goes through `scrubSecrets` (and the
 * caller's own `redact`, when given) before it touches the disk. It never throws: a log that cannot be written is lost,
 * never a reason to fail the thing being logged.
 */

export const LOG_MAX_BYTES = 512 * 1024;
export const LOG_FILES = 5;

/** A conservative scrub for a line of log: well-known token shapes and `secret-ish key = value` pairs. */
export function scrubSecrets(text: string): string {
  return text
    .replace(/(?<![A-Za-z0-9_-])(?:sk-ant-|sk-|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[abprs]-|hf_|npm_|AIza)[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(/(\bbearer[ \t]+)[A-Za-z0-9._~+/-]{8,}=*/gi, '$1[REDACTED]')
    .replace(/(\bauthorization"?\s*[:=][ \t]*"?(?:[A-Za-z][A-Za-z-]{0,20}[ \t]+)?)[^\s"',]+/gi, '$1[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s"'<>/@]{1,256}@/gi, '$1[REDACTED]@')
    .replace(/((?:password|passwd|senha|secret|token|api[_-]?key|private[_-]?key)[\w-]{0,40}"?\s*[=:]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"',}]+)/gi, '$1[REDACTED]');
}

export interface RotatingLogOptions {
  /** The active file, e.g. `<dataDir>/logs/jarbasd.log`; rotated copies sit beside it (`jarbasd.1.log`…). */
  file: string;
  /** Rotate once the active file would pass this size (default 512 KiB). */
  maxBytes?: number;
  /** How many files to keep, the active one included (default 5). */
  files?: number;
  /** An extra pass over each line, after `scrubSecrets` (the daemon passes the core's redaction). */
  redact?: (line: string) => string;
}

export type RotatingLog = ((msg: string, extra?: Record<string, unknown>) => void) & { readonly file: string };

const rotatedName = (file: string, n: number): string => {
  const ext = path.extname(file);
  return path.join(path.dirname(file), `${path.basename(file, ext)}.${n}${ext}`);
};

export function createRotatingLog(o: RotatingLogOptions): RotatingLog {
  const maxBytes = o.maxBytes ?? LOG_MAX_BYTES;
  const files = Math.max(1, o.files ?? LOG_FILES);
  const rotate = () => {
    // oldest out, then shift: log.3 -> log.4, … , log -> log.1
    fs.rmSync(rotatedName(o.file, files - 1), { force: true });
    for (let i = files - 2; i >= 1; i--) if (fs.existsSync(rotatedName(o.file, i))) fs.renameSync(rotatedName(o.file, i), rotatedName(o.file, i + 1));
    if (files > 1) fs.renameSync(o.file, rotatedName(o.file, 1));
    else fs.rmSync(o.file, { force: true });
  };
  const write = (msg: string, extra?: Record<string, unknown>) => {
    try {
      let line = JSON.stringify({ ts: new Date().toISOString(), msg, ...extra });
      line = scrubSecrets(line);
      if (o.redact) line = o.redact(line);
      line += '\n';
      fs.mkdirSync(path.dirname(o.file), { recursive: true });
      let size = 0;
      try {
        size = fs.statSync(o.file).size;
      } catch {
        size = 0;
      }
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) rotate();
      fs.appendFileSync(o.file, line);
    } catch {
      /* the log is best effort */
    }
  };
  return Object.assign(write, { file: o.file });
}
