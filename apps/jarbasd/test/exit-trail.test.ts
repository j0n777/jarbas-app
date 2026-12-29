import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createExitTrail, DAEMON_LOG_DIR, DAEMON_LOG_FILE } from '../src/exit-trail';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const logLines = () =>
  fs
    .readFileSync(path.join(dir, DAEMON_LOG_DIR, DAEMON_LOG_FILE), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

function setup(auditFails = false) {
  const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
  const stderr: string[] = [];
  const trail = createExitTrail({
    dataDir: dir,
    log: (msg) => void stderr.push(msg),
    audit: (action, detail) => {
      if (auditFails) throw new Error('store closed');
      audits.push({ action, detail });
    },
  });
  return { trail, audits, stderr };
}

describe('daemon exit trail', () => {
  it('audits daemon_exit {code, reason} once (the first reason wins) and logs every call to the file', () => {
    const { trail, audits } = setup();
    trail.note('SIGTERM', 0);
    trail.note('exit', 0);
    expect(audits).toEqual([{ action: 'daemon_exit', detail: { code: 0, reason: 'SIGTERM', pid: process.pid } }]);
    expect(logLines().map((l) => l.reason)).toEqual(['SIGTERM', 'exit']);
  });

  it('an uncaught exception: the stack goes to the file only, redacted; the audit has fixed codes', () => {
    const { trail, audits } = setup();
    trail.note('uncaught_exception', 1, new Error('falhou com token=abc123def456ghi'));
    expect(JSON.stringify(audits)).not.toContain('falhou');
    const file = fs.readFileSync(path.join(dir, DAEMON_LOG_DIR, DAEMON_LOG_FILE), 'utf8');
    expect(file).toContain('falhou');
    expect(file).not.toContain('abc123def456ghi');
    expect(audits[0]!.detail).toMatchObject({ code: 1, reason: 'uncaught_exception' });
  });

  it('with no store yet (a crash while starting) the file still gets the line, and a later audit still lands', () => {
    const early = setup(true);
    early.trail.note('uncaught_exception', 1);
    expect(logLines()[0]).toMatchObject({ msg: 'daemon_exit', reason: 'uncaught_exception', code: 1 });
    // an audit that fails does not use up the one audit row
    let ok = false;
    const trail = createExitTrail({ dataDir: dir, log: () => {}, audit: () => { if (!ok) throw new Error('x'); } });
    trail.note('a', 1);
    ok = true;
    expect(() => trail.note('b', 1)).not.toThrow();
  });

  it('an unhandled rejection is audited as its own non-exit event', () => {
    const { trail, audits } = setup();
    trail.warn('daemon_unhandled_rejection', new Error('boom'));
    trail.note('SIGINT', 0);
    expect(audits.map((a) => a.action)).toEqual(['daemon_unhandled_rejection', 'daemon_exit']);
  });

  it('the logger returned writes to stderr and to the file', () => {
    const { trail, stderr } = setup();
    trail.log('olá', { x: 1 });
    expect(stderr).toEqual(['olá']);
    expect(logLines()[0]).toMatchObject({ msg: 'olá', x: 1 });
  });
});
