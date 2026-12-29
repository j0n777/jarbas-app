import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repo = path.resolve(__dirname, '../../..');

describe('source encoding', () => {
  it('keeps every tracked .ts/.mjs file under packages/ and apps/ valid UTF-8', () => {
    const files = execFileSync('git', ['ls-files', 'packages', 'apps'], { cwd: repo, encoding: 'utf8' })
      .split('\n')
      .filter((f) => /\.(ts|mjs)$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    const bad = files.filter((f) => {
      const buf = fs.readFileSync(path.join(repo, f));
      return !Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);
    });
    expect(bad).toEqual([]);
  });
});
