import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRotatingLog, scrubSecrets } from '../src/rotating-log';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotlog-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('createRotatingLog', () => {
  it('creates the folder and appends one JSON line per call', () => {
    const file = path.join(dir, 'logs', 'a.log');
    const log = createRotatingLog({ file });
    log('um', { n: 1 });
    log('dois');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.msg)).toEqual(['um', 'dois']);
    expect(lines[0].n).toBe(1);
  });

  it('rotates by size and keeps at most N files, dropping the oldest', () => {
    const file = path.join(dir, 'a.log');
    const log = createRotatingLog({ file, maxBytes: 200, files: 3 });
    for (let i = 0; i < 40; i++) log(`linha ${i} ${'x'.repeat(40)}`);
    const names = fs.readdirSync(dir).sort();
    expect(names).toEqual(['a.1.log', 'a.2.log', 'a.log']);
    for (const n of names) expect(fs.statSync(path.join(dir, n)).size).toBeLessThanOrEqual(260);
    // the newest line is in the active file
    expect(fs.readFileSync(file, 'utf8')).toContain('linha 39');
  });

  it('never writes a secret, whatever the shape (token, key=value, URL credentials, extra redact pass)', () => {
    const file = path.join(dir, 'a.log');
    const log = createRotatingLog({ file, redact: (l) => l.replaceAll('segredo-do-cliente', '[REDACTED]') });
    log('erro', {
      a: 'sk-ant-abcdefghijklmnop1234',
      b: 'ghp_abcdefghijklmnopqrstuvwxyz0123',
      c: 'api_key=ABCDEF123456',
      d: 'postgres://user:hunter2@host/db',
      e: 'Authorization: Bearer abcdefghijklmnop',
      f: 'segredo-do-cliente',
    });
    const text = fs.readFileSync(file, 'utf8');
    for (const s of ['sk-ant-abc', 'ghp_abc', 'ABCDEF123456', 'hunter2', 'abcdefghijklmnop', 'segredo-do-cliente']) expect(text).not.toContain(s);
    expect(text).toContain('[REDACTED]');
  });

  it('never throws, even when the folder cannot be created', () => {
    const blocker = path.join(dir, 'file');
    fs.writeFileSync(blocker, 'x');
    const log = createRotatingLog({ file: path.join(blocker, 'sub', 'a.log') });
    expect(() => log('x')).not.toThrow();
  });
});

describe('scrubSecrets', () => {
  it('leaves ordinary text alone', () => {
    expect(scrubSecrets('o Jarbas saiu (código 1)')).toBe('o Jarbas saiu (código 1)');
  });
});
