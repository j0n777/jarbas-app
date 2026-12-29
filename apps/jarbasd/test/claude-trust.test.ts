import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { trustClaudeFolder } from '../src/claude-trust';

let home: string;
const cfg = () => path.join(home, '.claude.json');
const read = () => JSON.parse(fs.readFileSync(cfg(), 'utf8'));
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-trust-'));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('trustClaudeFolder', () => {
  it('adds the forward-slash key with the trust flag and keeps everything else', () => {
    const folder = path.join(home, 'Proj X');
    const old = folder; // a backslash key on Windows, as older Claude apps wrote it
    fs.writeFileSync(cfg(), JSON.stringify({ userID: 'u', projects: { [old]: { hasTrustDialogAccepted: true, allowedTools: ['a'] }, other: { x: 1 } } }));
    expect(trustClaudeFolder(home, folder)).toBe(true);
    const j = read();
    const key = path.resolve(folder).replace(/\\/g, '/');
    expect(j.projects[key].hasTrustDialogAccepted).toBe(true);
    expect(j.userID).toBe('u');
    expect(j.projects.other).toEqual({ x: 1 });
    expect(fs.readdirSync(home).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps the existing entry fields and does not rewrite when already trusted', () => {
    const key = path.resolve(home, 'p').replace(/\\/g, '/');
    fs.writeFileSync(cfg(), JSON.stringify({ projects: { [key]: { allowedTools: ['b'] } } }));
    expect(trustClaudeFolder(home, path.join(home, 'p'))).toBe(true);
    expect(read().projects[key]).toEqual({ allowedTools: ['b'], hasTrustDialogAccepted: true });
    const before = fs.statSync(cfg()).mtimeMs;
    const text = fs.readFileSync(cfg(), 'utf8');
    expect(trustClaudeFolder(home, path.join(home, 'p'))).toBe(true);
    expect(fs.readFileSync(cfg(), 'utf8')).toBe(text);
    expect(fs.statSync(cfg()).mtimeMs).toBe(before);
  });

  it('leaves a missing, unreadable or odd config alone', () => {
    expect(trustClaudeFolder(home, home)).toBe(false);
    expect(fs.existsSync(cfg())).toBe(false);
    for (const bad of ['{not json', '[]', '{"projects":[]}', '{"projects":{"X":5}}']) {
      const raw = bad.replace('"X"', JSON.stringify(path.resolve(home).replace(/\\/g, '/')));
      fs.writeFileSync(cfg(), raw);
      expect(trustClaudeFolder(home, home), bad).toBe(false);
      expect(fs.readFileSync(cfg(), 'utf8')).toBe(raw);
    }
  });
});
