// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/renderer');
const read = (p: string) => fs.readFileSync(path.join(dir, p), 'utf8');

describe('visual fixes (css)', () => {
  it('Mudancas panel: the "adicionada"/"removida" words are screen-reader only (sr-only clip)', () => {
    const css = read('canvas/changes.css');
    const rule = /\.jch-panel \.jsk-tag \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/position:\s*absolute/);
    expect(rule).toMatch(/width:\s*1px/);
    expect(rule).toMatch(/height:\s*1px/);
    expect(rule).toMatch(/clip(-path)?:/);
    expect(rule).toMatch(/overflow:\s*hidden/);
  });

  it('dialog field labels: a checkbox row (.jdlg-check) keeps normal case and left alignment', () => {
    const css = read('dialogs/dialogs.css');
    expect(css).toMatch(/\.jdlg-field > label:not\(\.jdlg-preset\):not\(\.jdlg-check\)/);
  });

  it('Voz dialog: the title stays put and the body scrolls inside a viewport-bounded box', () => {
    const css = read('dialogs/dialogs.css');
    expect(css).toMatch(/\.jdlg-voice \{[^}]*overflow:\s*hidden/);
    expect(css).toMatch(/\.jdlg-voice \{[^}]*box-sizing:\s*border-box/);
    expect(css).toMatch(/\.jdlg-scroll \{[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(/\.jdlg-scroll \{[^}]*min-height:\s*0/);
  });
});
