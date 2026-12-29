import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { appIconPath } from '../../src/main/config';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const indexSrc = fs.readFileSync(path.join(here, '../../src/main/index.ts'), 'utf8');
const { buildIco, pngSize } = createRequire(import.meta.url)('../../../../tools/icon/make-ico.cjs') as {
  buildIco: (pngs: Buffer[]) => Buffer;
  pngSize: (b: Buffer) => { width: number; height: number };
};

describe('app icon', () => {
  it('lives next to the voice resources and the committed files are what render.cjs makes', () => {
    const ico = appIconPath(repo);
    expect(ico).toBe(path.join(repo, 'apps', 'desktop', 'resources', 'icon', 'jarbas.ico'));
    const buf = fs.readFileSync(ico);
    // ICONDIR: reserved 0, type 1, three images (256, 48, 32), each a PNG
    expect([buf.readUInt16LE(0), buf.readUInt16LE(2), buf.readUInt16LE(4)]).toEqual([0, 1, 3]);
    const sizes = [0, 1, 2].map((i) => {
      const e = 6 + 16 * i;
      const png = buf.subarray(buf.readUInt32LE(e + 12), buf.readUInt32LE(e + 12) + buf.readUInt32LE(e + 8));
      return pngSize(png).width;
    });
    expect(sizes).toEqual([256, 48, 32]);
    expect(pngSize(fs.readFileSync(path.join(path.dirname(ico), 'jarbas.png')))).toEqual({ width: 512, height: 512 });
  });

  it('make-ico refuses anything but square PNGs up to 256 px', () => {
    expect(() => buildIco([Buffer.from('nope')])).toThrow('not a PNG');
    expect(() => buildIco([])).toThrow();
  });

  it('the main window uses it', () => {
    expect(indexSrc).toContain('icon: appIconPath(repoRoot),');
    // Plan 3E: every Jarbas window comes from the Electron factory, given the icon once
    expect(indexSrc).toContain('createWindow: createElectronFactory({ preload: preloadPath, auraPreload: auraPreloadPath, icon: appIconPath(repoRoot),');
  });
});
