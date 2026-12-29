import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CanvasWindowStore, fitToDisplays } from '../../src/main/window-state';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-canvas-')), 'canvas-window.json');
const D1 = { x: 0, y: 0, w: 1920, h: 1040 };
const D2 = { x: 1920, y: 0, w: 1280, h: 700 };

describe('CanvasWindowStore (<userData>/canvas-window.json)', () => {
  it('first run: undefined; a save round-trips with the maximized flag; no tmp file left', async () => {
    const file = tmpFile();
    const s = new CanvasWindowStore(file, () => {});
    expect(await s.load()).toBeUndefined();
    await s.save({ x: 10, y: 20, w: 1200, h: 800, maximized: true });
    expect(await new CanvasWindowStore(file, () => {}).load()).toEqual({ x: 10, y: 20, w: 1200, h: 800, maximized: true });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['canvas-window.json']);
  });

  it('an invalid file (bad JSON, extra keys, tiny size, wrong types) is ignored with a log line; an invalid save writes nothing', async () => {
    const file = tmpFile();
    const logs: string[] = [];
    const s = new CanvasWindowStore(file, (m) => logs.push(m));
    for (const raw of ['{', '{"x":1,"y":1,"w":800,"h":600,"maximized":false,"z":1}', '{"x":1,"y":1,"w":10,"h":10,"maximized":false}', '{"x":"1","y":1,"w":800,"h":600,"maximized":false}']) {
      fs.writeFileSync(file, raw);
      expect(await s.load()).toBeUndefined();
    }
    expect(logs).toHaveLength(4);
    fs.rmSync(file);
    await expect(s.save({ x: 1, y: 1, w: 5, h: 5, maximized: false })).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('fitToDisplays: the saved bounds on the displays that exist now', () => {
  it('a window already inside a work area keeps its bounds', () => {
    expect(fitToDisplays({ x: 100, y: 80, w: 1200, h: 800 }, [D1, D2], D1)).toEqual({ x: 100, y: 80, w: 1200, h: 800 });
    expect(fitToDisplays({ x: 2000, y: 50, w: 900, h: 600 }, [D1, D2], D1)).toEqual({ x: 2000, y: 50, w: 900, h: 600 });
  });

  it('the monitor is gone: the window comes back onto the primary display', () => {
    // saved on the second monitor, which is no longer connected
    expect(fitToDisplays({ x: 2000, y: 50, w: 900, h: 600 }, [D1], D1)).toEqual({ x: 1020, y: 50, w: 900, h: 600 });
    // saved on a monitor to the left that no longer exists
    expect(fitToDisplays({ x: -1500, y: 100, w: 1000, h: 700 }, [D1], D1)).toEqual({ x: 0, y: 100, w: 1000, h: 700 });
  });

  it('larger than the display it lands on: shrunk to the work area', () => {
    expect(fitToDisplays({ x: 0, y: 0, w: 4000, h: 3000 }, [D1], D1)).toEqual({ x: 0, y: 0, w: 1920, h: 1040 });
  });

  it('half off the edge is pulled fully inside the display with the most overlap', () => {
    expect(fitToDisplays({ x: 1500, y: 900, w: 800, h: 500 }, [D1, D2], D1)).toEqual({ x: 1120, y: 540, w: 800, h: 500 });
  });
});
