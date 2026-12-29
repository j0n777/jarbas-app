// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TitleBar } from '../../src/renderer/canvas/TitleBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(cleanup);

describe("TitleBar (the frameless canvas window's own controls)", () => {
  it('minimize, maximize/restore and close send frame_control, nothing else', () => {
    const send = vi.fn();
    render(<TitleBar api={{ send }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Minimizar' }));
    fireEvent.click(screen.getByRole('button', { name: /Maximizar|Restaurar/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(send.mock.calls).toEqual([
      [{ type: 'frame_control', action: 'minimize' }],
      [{ type: 'frame_control', action: 'toggle_maximize' }],
      [{ type: 'frame_control', action: 'close' }],
    ]);
  });

  it('the strip is the drag region; only the buttons (and the island over it) opt out', () => {
    const css = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/renderer/canvas/titlebar.css'), 'utf8');
    expect(css).toMatch(/\.jt-bar \{[^}]*-webkit-app-region: drag;/);
    expect(css).toMatch(/\.jt-controls \{[^}]*-webkit-app-region: no-drag;/);
    expect(css).toMatch(/\[data-ui='island'\] \{\s*-webkit-app-region: no-drag;/);
  });
});
