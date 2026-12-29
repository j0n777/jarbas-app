import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LayoutStore } from '../../src/main/layout-store';
import { DEFAULT_LAYOUT, type Layout } from '../../src/shared/ipc';

let dir: string;
let file: string;
const logs: string[] = [];
const log = (msg: string) => void logs.push(msg);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-layout-'));
  file = path.join(dir, 'layout.json');
  logs.length = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const sample: Layout = { version: 1, zoom: 1.5, pan: { x: 10, y: -20 }, windows: { abc: { x: 1, y: 2, w: 640, h: 400, minimized: true } } };

describe('LayoutStore', () => {
  it('returns the default when the file is missing', async () => {
    expect(await new LayoutStore(file, log).load()).toEqual(DEFAULT_LAYOUT);
  });

  it('round-trips a saved layout', async () => {
    const s = new LayoutStore(file, log);
    await s.save(sample);
    expect(await new LayoutStore(file, log).load()).toEqual(sample);
  });

  it('falls back to the default on corrupt JSON or an invalid shape', async () => {
    fs.writeFileSync(file, '{not json');
    expect(await new LayoutStore(file, log).load()).toEqual(DEFAULT_LAYOUT);
    fs.writeFileSync(file, JSON.stringify({ version: 1, zoom: 'big' }));
    expect(await new LayoutStore(file, log).load()).toEqual(DEFAULT_LAYOUT);
    expect(logs.length).toBe(2);
  });

  it('refuses to write an invalid layout', async () => {
    const s = new LayoutStore(file, log);
    await expect(s.save({ ...sample, zoom: -1 } as Layout)).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('writes atomically (no temp files left, never a half-written file) and keeps the latest of concurrent saves', async () => {
    const s = new LayoutStore(file, log);
    const saves = Array.from({ length: 20 }, (_, i) => s.save({ ...sample, zoom: 1 + i / 100 }));
    await Promise.all(saves);
    expect((await new LayoutStore(file, log).load()).zoom).toBe(1.19);
    expect(fs.readdirSync(dir)).toEqual(['layout.json']);
  });

  it('creates the parent directory', async () => {
    const nested = path.join(dir, 'a', 'b', 'layout.json');
    await new LayoutStore(nested, log).save(sample);
    expect(JSON.parse(fs.readFileSync(nested, 'utf8'))).toEqual(sample);
  });
});
