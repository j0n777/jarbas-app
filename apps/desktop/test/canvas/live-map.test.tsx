// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserPane, type BrowserGoTo } from '../../src/renderer/canvas/BrowserPane';
import { mapItem, menuGroups } from '../../src/renderer/quick-menu/QuickMenu';
import { LIVE_MAP_URL } from '../../src/shared/web-address';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const win = { x: 0, y: 0, w: 960, h: 640, z: 1, minimized: false, maximized: false };
const actions = { focus: vi.fn(), move: vi.fn(), resize: vi.fn(), toggleMaximize: vi.fn(), close: vi.fn() };
const pane = (goTo?: BrowserGoTo) => <BrowserPane win={win} focused zoom={() => 1} actions={actions} busy={false} onDecision={vi.fn()} goTo={goTo} />;

function mount(url: string) {
  const r = render(pane());
  let zoom = 1;
  const wv = r.container.querySelector('webview') as unknown as Record<string, unknown> & HTMLElement;
  const loadURL = vi.fn(async () => {});
  Object.assign(wv, { loadURL, getURL: () => url, getZoomFactor: () => zoom, setZoomFactor: vi.fn((z: number) => void (zoom = z)) });
  return { ...r, wv, loadURL };
}

describe('Mapa ao vivo', () => {
  it('is the last item of Capacidades, only where the host has a canvas', () => {
    const onMap = vi.fn();
    const cap = (map?: ReturnType<typeof mapItem>) => menuGroups(vi.fn(), undefined, {}, undefined, map).find((g) => g.title === 'Capacidades')!.items;
    expect(cap().some((i) => i.key === 'map')).toBe(false);
    const item = cap(mapItem(onMap)).at(-1)!;
    expect(item.label).toBe('Mapa ao vivo');
    item.onSelect();
    expect(onMap).toHaveBeenCalledOnce();
  });

  it('an open pane goes to the map, and one already on the site is left where it is', () => {
    const a = mount('https://www.google.com/');
    fireEvent(a.wv, new Event('dom-ready'));
    a.rerender(pane({ url: LIVE_MAP_URL, seq: 1 }));
    expect(a.loadURL).toHaveBeenCalledWith(LIVE_MAP_URL);
    cleanup();
    const b = mount('https://endtimes.live/?tab=map&event=1');
    fireEvent(b.wv, new Event('dom-ready'));
    b.rerender(pane({ url: LIVE_MAP_URL, seq: 1 }));
    expect(b.loadURL).not.toHaveBeenCalled();
  });

  it('asked before the page is ready, it goes there as soon as it is', () => {
    const a = mount('https://www.google.com/');
    a.rerender(pane({ url: LIVE_MAP_URL, seq: 1 }));
    expect(a.loadURL).not.toHaveBeenCalled();
    fireEvent(a.wv, new Event('dom-ready'));
    expect(a.loadURL).toHaveBeenCalledExactlyOnceWith(LIVE_MAP_URL);
  });

  it('the pane zooms its page and goes back to 100 %', () => {
    const a = mount('https://endtimes.live/');
    fireEvent(a.wv, new Event('dom-ready'));
    fireEvent.click(screen.getByRole('button', { name: 'Aumentar a página' }));
    expect(a.wv.setZoomFactor).toHaveBeenLastCalledWith(1.1);
    fireEvent.click(screen.getByRole('button', { name: 'Zoom da página: 110%. Voltar a 100%' }));
    expect(a.wv.setZoomFactor).toHaveBeenLastCalledWith(1);
  });
});
