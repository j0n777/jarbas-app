import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/renderer');
const css = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
const rule = (src: string, selector: string): string => {
  const i = src.indexOf(`${selector} {`);
  if (i < 0) throw new Error(`rule ${selector} not found`);
  return src.slice(i, src.indexOf('}', i));
};

describe('text selection rules (Lote F)', () => {
  const canvas = css('canvas/canvas.css');

  it('the canvas root no longer blocks selection: chat messages and cards inside it can be selected and copied', () => {
    expect(rule(canvas, '.jc-canvas')).toMatch(/user-select: text;/);
    expect(rule(canvas, '.jc-canvas')).not.toMatch(/user-select: none/);
  });

  it('only the chrome opts out (grid, world layer, windows, task frames, buttons, dock bar); the terminal body and fields stay selectable', () => {
    const start = canvas.indexOf('.jc-grid,');
    const block = canvas.slice(start, canvas.indexOf('}', start));
    for (const sel of ['.jc-grid', '.jc-world', '.jw', '.jt-frame', '.jd-dock', '.jc-canvas button']) expect(block).toContain(sel);
    expect(block).toMatch(/user-select: none;/);
    expect(rule(canvas, '.jw-body')).toMatch(/user-select: text;/);
    expect(canvas).toMatch(/\.jw input,\s*\.jw textarea \{\s*user-select: text;/);
  });

  it('drag regions are only the title strip and the dock grip, never content', () => {
    const all = css('canvas/titlebar.css') + css('appearance/appearance.css');
    const regions = [...all.matchAll(/([^{}]+)\{[^}]*-webkit-app-region: drag/g)].map((m) => m[1]!);
    expect(regions).toHaveLength(2);
    expect(regions[0]).toContain('.jt-bar');
    expect(regions[1]).toContain('.jx-grip');
    expect(css('dock/dock.css')).not.toContain('app-region: drag');
    expect(css('dialogs/dialogs.css')).not.toContain('app-region: drag');
  });

  it('focus rings are visible (2px) on the window lights, the mode switch and the browser buttons', () => {
    expect(canvas).toMatch(/\.jw-light:focus-visible \{ outline: 2px/);
    expect(canvas).toMatch(/\.jc-mode button:focus-visible,[\s\S]*?outline: 2px/);
    expect(canvas).toMatch(/\.jb-nav:focus-visible \{ outline: 2px/);
  });

  it('one thin dark scrollbar for the canvas page and for the dialogs window', () => {
    expect(rule(canvas, '.jc-canvas')).toMatch(/scrollbar-width: thin;/);
    expect(css('dialogs/dialogs.css')).toMatch(/:root \{ scrollbar-width: thin;/);
  });
});
