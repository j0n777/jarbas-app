import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RoutineStore, SAMPLE_ROUTINES } from '../../src/main/routines/store';

/* Windows refuses to rename over a file another program has open (an antivirus, a backup, a reader): a moment later it works. */
describe('a settings file being read by another program', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-save-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('the save waits for the reader instead of being lost', async () => {
    const file = path.join(dir, 'routines.json');
    const store = new RoutineStore(file, () => {});
    await store.save([]);
    const fd = fs.openSync(file, 'r');
    setTimeout(() => fs.closeSync(fd), 120);
    await store.save(SAMPLE_ROUTINES);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).routines).toHaveLength(SAMPLE_ROUTINES.length);
    expect(fs.readdirSync(dir)).toEqual(['routines.json']);
  });
});
