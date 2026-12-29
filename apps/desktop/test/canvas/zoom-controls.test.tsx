// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextPageZoom } from '../../src/renderer/canvas/BrowserPane';
import { isReservedShortcut, zoomShortcut } from '../../src/renderer/canvas/keys';
import { type PanZoom, usePanZoom } from '../../src/renderer/canvas/usePanZoom';
import { stepZoom } from '../../src/renderer/canvas/viewport';
import { ZoomControls } from '../../src/renderer/canvas/ZoomControls';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} disconnect() {} };
afterEach(cleanup);

const key = (k: string, over = {}) => ({ key: k, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, ...over });

describe('zoom steps and keys', () => {
  it('goes to the next tenth in that direction and stops at the limits', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(0.93, 1)).toBe(1);
    expect(stepZoom(0.93, -1)).toBe(0.9);
    expect(stepZoom(1.1, -1)).toBe(1);
    expect(stepZoom(2, 1)).toBe(2);
    expect(stepZoom(0.4, -1)).toBe(0.4);
  });

  it('Ctrl + = − 0 zoom, and the terminal lets them through; Ctrl+Shift+− stays with the shell', () => {
    expect(zoomShortcut(key('+', { shiftKey: true }))).toBe('in');
    expect(zoomShortcut(key('='))).toBe('in');
    expect(zoomShortcut(key('-'))).toBe('out');
    expect(zoomShortcut(key('0'))).toBe('reset');
    expect(zoomShortcut(key('_', { shiftKey: true }))).toBeUndefined();
    expect(zoomShortcut(key('-', { ctrlKey: false }))).toBeUndefined();
    expect(zoomShortcut(key('-', { altKey: true }))).toBeUndefined();
    expect(isReservedShortcut(key('-'))).toBe(true);
  });

  it('the page zoom of the Navegador walks its steps and stops at the ends', () => {
    expect(nextPageZoom(1, 1)).toBe(1.1);
    expect(nextPageZoom(1, -1)).toBe(0.9);
    expect(nextPageZoom(2, 1)).toBe(2);
    expect(nextPageZoom(0.5, -1)).toBe(0.5);
  });
});

describe('ZoomControls on the real pan/zoom', () => {
  let pz: PanZoom;
  const onCommit = vi.fn();
  function Host({ onFit }: { onFit(): void }) {
    const c = useRef<HTMLDivElement>(null);
    const w = useRef<HTMLDivElement>(null);
    const g = useRef<HTMLDivElement>(null);
    pz = usePanZoom(c, w, g, { initial: { x: 0, y: 0, zoom: 1 }, onCommit });
    return (
      <div ref={c}>
        <div ref={g} />
        <div ref={w} data-testid="world" />
        <ZoomControls pz={pz} onFit={onFit} />
      </div>
    );
  }

  it('the buttons zoom, save the view and the label follows, also when the wheel or a restored layout zooms', () => {
    const onFit = vi.fn();
    render(<Host onFit={onFit} />);
    fireEvent.click(screen.getByRole('button', { name: 'Aumentar o zoom' }));
    expect(pz.view().zoom).toBe(1.1);
    expect(screen.getByTestId('world').style.transform).toContain('scale(1.1)');
    expect(onCommit).toHaveBeenLastCalledWith(expect.objectContaining({ zoom: 1.1 }));
    act(() => pz.set({ x: 0, y: 0, zoom: 2 }));
    const pct = screen.getByRole('button', { name: 'Zoom: 200%. Voltar a 100%' });
    expect((screen.getByRole('button', { name: 'Aumentar o zoom' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(pct);
    expect(pz.view().zoom).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Ajustar' }));
    expect(onFit).toHaveBeenCalledOnce();
  });
});
