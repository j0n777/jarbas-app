import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FirstRunStore } from '../../src/main/first-run';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-firstrun-'));
  dirs.push(d);
  return d;
};

describe('FirstRunStore', () => {
  it('a missing, corrupt or unknown-shape file is pending (and says so in the log, never a crash)', async () => {
    const dir = tmp();
    const file = path.join(dir, 'first-run.json');
    const log = vi.fn();
    expect(await new FirstRunStore(file, log).load()).toEqual({ status: 'pending' });
    for (const bad of ['{bad', '{"version":1,"status":"pending"}', '{"version":2,"status":"done"}', '{"version":1,"status":"done","x":1}', '[]']) {
      fs.writeFileSync(file, bad);
      expect(await new FirstRunStore(file, log).load(), bad).toEqual({ status: 'pending' });
    }
    expect(log).toHaveBeenCalled();
  });

  it('saves done and skipped atomically and reads them back; no tmp file is left', async () => {
    const dir = tmp();
    const file = path.join(dir, 'first-run.json');
    const store = new FirstRunStore(file, vi.fn());
    expect(await store.save('skipped')).toEqual({ status: 'skipped' });
    expect(await new FirstRunStore(file, vi.fn()).load()).toEqual({ status: 'skipped' });
    await Promise.all([store.save('done'), store.save('skipped'), store.save('done')]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, status: 'done' });
    expect(fs.readdirSync(dir)).toEqual(['first-run.json']);
  });

  it('refuses a status that is not done/skipped', async () => {
    await expect(new FirstRunStore(path.join(tmp(), 'f.json'), vi.fn()).save('pending' as never)).rejects.toThrow();
  });
});
