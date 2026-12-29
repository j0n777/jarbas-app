import { useEffect, useRef, useState } from 'react';
import { HOME_URL, addressToUrl } from '../../shared/web-address';
import { isRealClick } from '../real-click';
import { BROWSER_WIN_ID } from './browser-id';
import { type WinState, resizeFrom, snap } from './layout';

/** The pane's own session: the user logs in once and stays logged in (main forces the same value at attach). */
const PARTITION = 'persist:jarbas-web';

export interface BrowserPaneActions {
  focus(): void;
  move(x: number, y: number): void;
  fit?(r: { x: number; y: number; w: number; h: number }, how: 'move' | 'resize'): { x: number; y: number; w: number; h: number };
  resize(w: number, h: number): void;
  toggleMaximize(): void;
  close(): void;
}

/** A page the user asked for from the Menu while the pane is open; `seq` tells one request from the next. */
export interface BrowserGoTo {
  url: string;
  seq: number;
}

/** The page zoom steps of the pane's − / + buttons. */
export const PAGE_ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;
export const nextPageZoom = (z: number, dir: 1 | -1): number =>
  (dir > 0 ? PAGE_ZOOMS.find((s) => s > z + 0.01) : PAGE_ZOOMS.findLast((s) => s < z - 0.01)) ?? (dir > 0 ? PAGE_ZOOMS[PAGE_ZOOMS.length - 1]! : PAGE_ZOOMS[0]);

const sameSite = (a: string, b: string): boolean => {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
};

export interface BrowserPaneProps {
  win: WinState;
  focused: boolean;
  /** Current canvas zoom (screen px per world px), read at drag time. */
  zoom(): number;
  actions: BrowserPaneActions;
  /** The page the webview starts at (read once, when the pane opens). */
  initialUrl?: string | undefined;
  /** Where to go now, when the pane was already open (a page of the same site stays as it is). */
  goTo?: BrowserGoTo | undefined;
  /** A tool call is running: "Jarbas está usando". */
  busy: boolean;
  /** A final click main is holding for the user. */
  confirm?: { id: string; name: string } | undefined;
  onDecision(id: string, click: boolean): void;
}

/** The bar for a held final click: only a real, trusted mouse click on [Clicar] lets it through. */
export function ConfirmBar({ confirm, onDecision }: { confirm: { id: string; name: string }; onDecision(id: string, click: boolean): void }) {
  return (
    <div className="jb-confirm" data-ui="browser-confirm" role="alertdialog" aria-label="Confirmar ação do Jarbas">
      <span className="jb-confirm-text">
        O Jarbas quer clicar em «<b>{confirm.name || 'elemento sem nome'}</b>».
      </span>
      <button type="button" className="jw-btn jw-btn-danger" onClick={(e) => isRealClick(e, true) && onDecision(confirm.id, true)}>
        Clicar
      </button>
      <button type="button" className="jw-btn" onClick={() => onDecision(confirm.id, false)}>
        Cancelar
      </button>
    </div>
  );
}

/**
 * The Navegador: a canvas window with a `<webview>` (persistent session) the brain drives through main's MCP server and
 * the user can use by hand. Same chrome as a session window (red closes it — the page goes with it —, green maximizes);
 * no minimize, which would hide a page the brain is working on.
 */
export function BrowserPane({ win, focused, zoom, actions, initialUrl, goTo, busy, confirm, onDecision }: BrowserPaneProps) {
  const el = useRef<HTMLDivElement>(null);
  const view = useRef<Electron.WebviewTag | null>(null);
  const ready = useRef(false);
  // the webview's src is read when it attaches: it must not change on later renders
  const start = useRef(initialUrl ?? HOME_URL);
  const [address, setAddress] = useState(start.current);
  const field = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState('');
  const [loading, setLoading] = useState(false);
  const [pageZoom, setPageZoom] = useState(1);
  /** Asked for before the guest was ready: loaded at dom-ready. */
  const wanted = useRef<string | undefined>(undefined);

  useEffect(() => {
    const wv = view.current;
    if (!wv) return;
    const safe = <T,>(fn: () => T): T | undefined => {
      try {
        return fn();
      } catch {
        return undefined; // before dom-ready the webview's methods throw
      }
    };
    const sync = () => {
      const u = safe(() => wv.getURL());
      // never overwrite what the user is typing
      if (u && document.activeElement !== field.current) setAddress(u);
      // Chromium keeps the zoom per site: the label follows the page that is showing
      setPageZoom(safe(() => wv.getZoomFactor()) ?? 1);
    };
    const onReady = () => {
      ready.current = true;
      sync();
      const url = wanted.current;
      wanted.current = undefined;
      if (url) void wv.loadURL(url).catch(() => {});
    };
    const onTitle = (e: Event) => setTitle(String((e as Event & { title?: string }).title ?? ''));
    const onLoad = (on: boolean) => () => setLoading(on);
    const offs: [string, EventListener][] = [
      ['dom-ready', onReady],
      ['did-navigate', sync],
      ['did-navigate-in-page', sync],
      ['page-title-updated', onTitle],
      ['did-start-loading', onLoad(true)],
      ['did-stop-loading', () => (setLoading(false), sync())],
    ];
    for (const [n, h] of offs) wv.addEventListener(n, h);
    return () => {
      for (const [n, h] of offs) wv.removeEventListener(n, h);
    };
  }, []);

  useEffect(() => {
    if (!goTo) return;
    const wv = view.current;
    if (!wv || !ready.current) {
      wanted.current = goTo.url;
      return;
    }
    if (!sameSite(wv.getURL(), goTo.url)) void wv.loadURL(goTo.url).catch(() => {});
  }, [goTo]);

  const go = () => {
    field.current?.blur();
    const url = addressToUrl(address);
    if (!url || !ready.current) return;
    void view.current?.loadURL(url).catch(() => {});
  };
  const call = (fn: (wv: Electron.WebviewTag) => void) => () => {
    const wv = view.current;
    if (!wv || !ready.current) return;
    try {
      fn(wv);
    } catch {
      /* the guest is gone or not ready */
    }
  };

  const zoomPage = (z: number) =>
    call((wv) => {
      wv.setZoomFactor(z);
      setPageZoom(z);
    });

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0 || win.maximized || !el.current) return;
    if ((e.target as Element).closest('button, input')) return;
    e.preventDefault();
    const node = el.current;
    const from = { px: e.clientX, py: e.clientY, x: win.x, y: win.y };
    let last = { x: win.x, y: win.y };
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    node.classList.add('is-dragging');
    const move = (ev: PointerEvent) => {
      const z = zoom();
      last = { x: from.x + (ev.clientX - from.px) / z, y: from.y + (ev.clientY - from.py) / z };
      node.style.left = `${last.x}px`;
      node.style.top = `${last.y}px`;
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      node.classList.remove('is-dragging');
      if (last.x === from.x && last.y === from.y) return;
      const dropped = { x: snap(last.x), y: snap(last.y), w: win.w, h: win.h };
      const { x, y } = actions.fit?.(dropped, 'move') ?? dropped;
      node.style.left = `${x}px`;
      node.style.top = `${y}px`;
      actions.move(x, y);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  const startResize = (e: React.PointerEvent) => {
    if (e.button !== 0 || win.maximized || !el.current) return;
    e.preventDefault();
    e.stopPropagation();
    const node = el.current;
    const from = { px: e.clientX, py: e.clientY };
    let size = { w: win.w, h: win.h };
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const z = zoom();
      size = resizeFrom(win, (ev.clientX - from.px) / z, (ev.clientY - from.py) / z);
      node.style.width = `${size.w}px`;
      node.style.height = `${size.h}px`;
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      if (size.w === win.w && size.h === win.h) return;
      const sized = { x: win.x, y: win.y, w: Math.round(size.w), h: Math.round(size.h) };
      const { w, h } = actions.fit?.(sized, 'resize') ?? sized;
      node.style.width = `${w}px`;
      node.style.height = `${h}px`;
      actions.resize(w, h);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  const style: React.CSSProperties = win.maximized ? { zIndex: 2_000_000 + win.z } : { left: win.x, top: win.y, width: win.w, height: win.h, zIndex: win.z };

  return (
    <div
      ref={el}
      data-window={BROWSER_WIN_ID}
      className={`jw jb${focused ? ' is-focused' : ''}${win.maximized ? ' is-max' : ''}`}
      style={style}
      onPointerDownCapture={(e) => {
        if (e.button === 0 && !(e.currentTarget as Element).closest('.space-pan')) actions.focus();
      }}
      // a click inside the page never reaches this window's pointer handlers: the webview taking the focus raises it
      onFocus={() => !focused && actions.focus()}
    >
      <div className="jw-bar" onPointerDown={startDrag} onDoubleClick={(e) => !(e.target as Element).closest('button, input') && actions.toggleMaximize()}>
        <div className="jw-lights">
          <button type="button" className="jw-light jw-red" title="Fechar o navegador" aria-label="Fechar o navegador" onClick={actions.close} />
          <button
            type="button"
            className="jw-light jw-green"
            title={win.maximized ? 'Restaurar' : 'Maximizar'}
            aria-label={win.maximized ? 'Restaurar' : 'Maximizar'}
            onClick={actions.toggleMaximize}
          />
        </div>
        <div className="jw-title">
          <span className="jw-title-text">{title || 'Navegador'}</span>
          {busy && <span className="jw-badge tone-busy jb-busy">Jarbas está usando</span>}
        </div>
      </div>
      <div className="jb-toolbar" data-ui="browser-toolbar">
        <button type="button" className="jb-nav" aria-label="Voltar" title="Voltar" onClick={call((wv) => wv.canGoBack() && wv.goBack())}>
          ←
        </button>
        <button type="button" className="jb-nav" aria-label={loading ? 'Parar' : 'Recarregar'} title={loading ? 'Parar' : 'Recarregar'} onClick={call((wv) => (loading ? wv.stop() : wv.reload()))}>
          {loading ? '×' : '↻'}
        </button>
        <input
          className="jb-address"
          aria-label="Endereço"
          value={address}
          spellCheck={false}
          ref={field}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setAddress(e.target.value)}
          onKeyDown={(e) => {
            // typed keys belong to the field: never the canvas shortcuts
            e.stopPropagation();
            if (e.key === 'Enter') go();
            else if (e.key === 'Escape') e.currentTarget.blur();
          }}
        />
        <button type="button" className="jb-nav" aria-label="Diminuir a página" title="Diminuir a página" disabled={nextPageZoom(pageZoom, -1) >= pageZoom} onClick={zoomPage(nextPageZoom(pageZoom, -1))}>
          −
        </button>
        <button type="button" className="jb-nav jb-zoom" aria-label={`Zoom da página: ${Math.round(pageZoom * 100)}%. Voltar a 100%`} title="Voltar a 100%" onClick={zoomPage(1)}>
          {Math.round(pageZoom * 100)}%
        </button>
        <button type="button" className="jb-nav" aria-label="Aumentar a página" title="Aumentar a página" disabled={nextPageZoom(pageZoom, 1) <= pageZoom} onClick={zoomPage(nextPageZoom(pageZoom, 1))}>
          +
        </button>
      </div>
      {confirm && <ConfirmBar confirm={confirm} onDecision={onDecision} />}
      <div className="jw-body jb-body">
        {/* partition first: Electron reads it when the guest attaches */}
        <webview ref={view} className="jb-view" partition={PARTITION} src={start.current} />
      </div>
      {!win.maximized && <div className="jw-resize" role="button" aria-label="Redimensionar janela" onPointerDown={startResize} title="Redimensionar" />}
    </div>
  );
}
