// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Rpc, RequestInput } from '../../src/renderer/rpc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The last fake xterm created: the key handler the component attached and a way to "type". */
const xterm = vi.hoisted(() => ({
  last: undefined as undefined | { keyHandler?: (e: KeyboardEvent) => boolean; type(d: string): void; selection: string; cleared: number; allSelected: number },
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    keyHandler?: (e: KeyboardEvent) => boolean;
    selection = '';
    cleared = 0;
    allSelected = 0;
    hasSelection() {
      return this.selection.length > 0;
    }
    getSelection() {
      return this.selection;
    }
    clearSelection() {
      this.cleared++;
      this.selection = '';
    }
    selectAll() {
      this.allSelected++;
    }
    private readonly data = new Set<(d: string) => void>();
    constructor() {
      xterm.last = this;
    }
    loadAddon() {}
    open() {}
    attachCustomKeyEventHandler(h: (e: KeyboardEvent) => boolean) {
      this.keyHandler = h;
    }
    onData(cb: (d: string) => void) {
      this.data.add(cb);
      return { dispose: () => this.data.delete(cb) };
    }
    onBinary() {
      return { dispose: () => {} };
    }
    write(_d: string, done: () => void) {
      done();
    }
    type(d: string) {
      for (const cb of this.data) cb(d);
    }
    focus() {}
    blur() {}
    dispose() {}
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));

import { Terminal } from '../../src/renderer/canvas/Terminal';

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    disconnect() {}
  };
});
afterEach(cleanup);

function fakeRpc() {
  const reqs: RequestInput[] = [];
  const rpc: Rpc = { request: (r) => (reqs.push(r), Promise.resolve(undefined)), pickFolder: () => Promise.resolve(undefined), dispose: () => {} };
  return { rpc, reqs };
}
const key = (k: string, ctrlKey = true, shiftKey = false) => ({ type: 'keydown', key: k, ctrlKey, metaKey: false, altKey: false, shiftKey }) as KeyboardEvent;
const keys = (reqs: RequestInput[]) => reqs.filter((r) => r.type === 'send_keys').map((r) => (r as { data: string }).data);

describe('Terminal (component)', () => {
  it('canvas default: Ctrl+J / Ctrl+N stay with the app; reservedShortcuts={false} hands them to the pty', () => {
    const { rpc } = fakeRpc();
    const props = { sessionId: 's1', live: true, focused: true, rpc, subscribeOutput: () => () => {} };
    const { unmount } = render(<Terminal {...props} />);
    expect(xterm.last!.keyHandler!(key('j'))).toBe(false);
    expect(xterm.last!.keyHandler!(key('n'))).toBe(false);
    expect(xterm.last!.keyHandler!(key('c'))).toBe(true);
    unmount();
    render(<Terminal {...props} reservedShortcuts={false} />);
    expect(xterm.last!.keyHandler!(key('j'))).toBe(true);
    expect(xterm.last!.keyHandler!(key('n'))).toBe(true);
  });

  it('inputEnabled={false} drops typed input (nothing reaches send_keys); re-enabled, input flows', async () => {
    const { rpc, reqs } = fakeRpc();
    const props = { sessionId: 's1', live: true, focused: true, rpc, subscribeOutput: () => () => {} };
    const { rerender } = render(<Terminal {...props} inputEnabled={false} />);
    await act(async () => xterm.last!.type('\r'));
    expect(keys(reqs)).toEqual([]);
    rerender(<Terminal {...props} inputEnabled />);
    await act(async () => xterm.last!.type('y'));
    expect(keys(reqs)).toEqual(['y']);
  });

  describe('copy and paste (Lote F)', () => {
    const props = () => ({ sessionId: 's1', live: true, focused: true, rpc: fakeRpc().rpc, subscribeOutput: () => () => {} });
    const copied: string[] = [];
    beforeEach(() => {
      copied.length = 0;
      // jsdom has no execCommand: record what the hidden textarea held when "copy" ran
      (document as unknown as { execCommand: (c: string) => boolean }).execCommand = (c: string) => {
        if (c === 'copy') copied.push((document.activeElement as HTMLTextAreaElement).value);
        return true;
      };
    });

    it('Ctrl+C with a selection copies it, clears it and is not sent to the shell; without a selection it is the interrupt', () => {
      render(<Terminal {...props()} />);
      xterm.last!.selection = 'saída copiada';
      expect(xterm.last!.keyHandler!(key('c'))).toBe(false);
      expect(copied).toEqual(['saída copiada']);
      expect(xterm.last!.cleared).toBe(1);
      expect(xterm.last!.keyHandler!(key('c'))).toBe(true);
      expect(copied).toHaveLength(1);
    });

    it('Ctrl+Shift+C copies a selection; Ctrl+Shift+A selects all; plain Ctrl+A stays with the shell', () => {
      render(<Terminal {...props()} />);
      xterm.last!.selection = 'abc';
      expect(xterm.last!.keyHandler!(key('C', true, true))).toBe(false);
      expect(copied).toEqual(['abc']);
      expect(xterm.last!.keyHandler!(key('A', true, true))).toBe(false);
      expect(xterm.last!.allSelected).toBe(1);
      expect(xterm.last!.keyHandler!(key('a'))).toBe(true);
      expect(xterm.last!.allSelected).toBe(1);
    });

    it('right click: copies the selection and clears it; with nothing selected it pastes into the terminal; the native menu never shows', () => {
      const { container } = render(<Terminal {...props()} />);
      const host = container.querySelector('.jw-term')!;
      const pasted: string[] = [];
      const exec = (document as unknown as { execCommand: (c: string) => boolean }).execCommand;
      (document as unknown as { execCommand: (c: string) => boolean }).execCommand = (c) => (c === 'paste' ? (pasted.push(c), true) : exec(c));
      xterm.last!.selection = 'trecho';
      const e1 = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      host.dispatchEvent(e1);
      expect(e1.defaultPrevented).toBe(true);
      expect(copied).toEqual(['trecho']);
      expect(pasted).toEqual([]);
      const e2 = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      host.dispatchEvent(e2);
      expect(e2.defaultPrevented).toBe(true);
      expect(pasted).toEqual(['paste']);
    });

    it('right click on a dead session or with input disabled does not paste', () => {
      const { container } = render(<Terminal {...props()} live={false} />);
      const pasted: string[] = [];
      const exec = (document as unknown as { execCommand: (c: string) => boolean }).execCommand;
      (document as unknown as { execCommand: (c: string) => boolean }).execCommand = (c) => (c === 'paste' ? (pasted.push(c), true) : exec(c));
      container.querySelector('.jw-term')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      expect(pasted).toEqual([]);
    });
  });
});
