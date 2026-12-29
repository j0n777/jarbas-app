import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DockPlacementStore } from '../../src/main/dock-placement';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-dock-')), 'dock-placement.json');

describe('DockPlacementStore (<userData>/dock-placement.json)', () => {
  it('first run → undefined; a save round-trips (with and without y); no tmp file left', async () => {
    const file = tmpFile();
    const s = new DockPlacementStore(file, () => {});
    expect(await s.load()).toBeUndefined();
    await s.save({ displayId: 2, y: 120 });
    expect(await new DockPlacementStore(file, () => {}).load()).toEqual({ displayId: 2, y: 120 });
    await s.save({ displayId: 1 });
    expect(await s.load()).toEqual({ displayId: 1 });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['dock-placement.json']);
  });

  it('an invalid file (bad JSON, extra keys, wrong types) → undefined and a log line; an invalid save writes nothing', async () => {
    const file = tmpFile();
    const logs: string[] = [];
    const s = new DockPlacementStore(file, (m) => logs.push(m));
    for (const raw of ['{', '{"displayId":1,"x":1}', '{"displayId":"1"}', '{"displayId":1.5}', '[]']) {
      fs.writeFileSync(file, raw);
      expect(await s.load()).toBeUndefined();
    }
    expect(logs).toHaveLength(5);
    fs.rmSync(file);
    await expect(s.save({ displayId: 'x' } as never)).rejects.toThrow();
    await expect(s.save({ displayId: 1, y: 1, extra: true } as never)).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });
});
