import { type RefObject, useEffect, useRef } from 'react';
import { GRID } from './layout';
import { type Insets, type Rect, type Viewport, fitRects, panBy, wheelZoomFactor, zoomAt } from './viewport';

export interface PanZoomOptions {
  initial: Viewport;
  /** End of a gesture (pan, wheel burst, fit): persist. Never called per frame. */
  onCommit(v: Viewport): void;
  /** Pointer down on the empty canvas (not on a window or a UI element). */
  onBackgroundDown?(): void;
  /** Double click on the empty canvas ("ajustar tudo"). */
  onBackgroundDoubleClick?(): void;
  /** Screen insets kept free by "fit" and by maximized windows (island on top, dock at the bottom). */
  insets?: Insets;
}

/** Side margin of a maximized window. */
const MAX_SIDE_MARGIN = 16;

export interface PanZoom {
  view(): Viewport;
  set(v: Viewport): void;
  /** Re-positions maximized windows (call after React rendered the world layer). */
  relayout(): void;
  fit(rects: readonly Rect[]): void;
  /** Zooms around the centre of the free area (the buttons and Ctrl +/−/0), clamped. */
  zoomTo(zoom: number): void;
  /** Told the zoom every time it changes (never on a plain pan); returns the unsubscribe. */
  onZoom(fn: (zoom: number) => void): () => void;
  screen(): { w: number; h: number };
}

/** Anything a gesture must not start from: windows, frame headers and floating UI mark themselves with these attributes. */
const isBackground = (t: EventTarget | null) =>
  !(t instanceof Element) || (!t.closest('[data-window]') && !t.closest('[data-ui]') && !t.closest('[data-frame-head]'));

const isEditable = (el: Element | null) =>
  !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.tagName === 'SELECT' || (el as HTMLElement).isContentEditable);

/**
 * Pan and zoom of the canvas without React renders: the viewport lives in a ref and is applied as one CSS transform
 * on the world layer (plus the grid's background offset/size). Gestures: drag the background, middle button or
 * space+drag anywhere to pan; Ctrl+wheel zooms around the cursor (0.4×–2×); a plain wheel over the background pans.
 */
export function usePanZoom(
  container: RefObject<HTMLDivElement | null>,
  world: RefObject<HTMLDivElement | null>,
  grid: RefObject<HTMLDivElement | null>,
  options: PanZoomOptions,
): PanZoom {
  const view = useRef<Viewport>(options.initial);
  const opts = useRef(options);
  opts.current = options;
  const api = useRef<PanZoom | null>(null);
  const zoomListeners = useRef(new Set<(zoom: number) => void>());

  const apply = (v: Viewport) => {
    const zoomed = v.zoom !== view.current.zoom;
    view.current = v;
    const w = world.current;
    if (w) w.style.transform = `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.zoom})`;
    const g = grid.current;
    if (g) {
      const s = GRID * v.zoom;
      g.style.backgroundSize = `${s}px ${s}px`;
      g.style.backgroundPosition = `${v.x}px ${v.y}px`;
    }
    placeMaximized(v);
    if (zoomed) for (const fn of zoomListeners.current) fn(v.zoom);
  };

  /**
   * Maximized windows stay in the world layer (same parent: xterm is never re-mounted) and are pinned to the screen
   * with the inverse transform: placed at the screen rect converted to world units and scaled by 1/zoom.
   */
  const placeMaximized = (v: Viewport) => {
    const w = world.current;
    const c = container.current;
    if (!w || !c) return;
    const ins = opts.current.insets ?? {};
    const sx = (ins.left ?? 0) + MAX_SIDE_MARGIN;
    const sy = ins.top ?? 0;
    const sw = Math.max(0, c.clientWidth - sx - (ins.right ?? 0) - MAX_SIDE_MARGIN);
    const sh = Math.max(0, c.clientHeight - sy - (ins.bottom ?? 0));
    for (const el of w.children) {
      if (!(el instanceof HTMLElement) || !el.hasAttribute('data-window')) continue;
      if (el.classList.contains('is-max')) {
        el.style.left = `${(sx - v.x) / v.zoom}px`;
        el.style.top = `${(sy - v.y) / v.zoom}px`;
        el.style.width = `${sw}px`;
        el.style.height = `${sh}px`;
        el.style.transform = `scale(${1 / v.zoom})`;
      } else if (el.style.transform) el.style.transform = '';
    }
  };

  if (!api.current) {
    api.current = {
      view: () => view.current,
      set: (v) => {
        apply(v);
        opts.current.onCommit(v);
      },
      fit: (rects) => {
        const el = container.current;
        if (!el || rects.length === 0) return;
        const v = fitRects(rects, { w: el.clientWidth, h: el.clientHeight }, 32, opts.current.insets);
        apply(v);
        opts.current.onCommit(v);
      },
      zoomTo: (zoom) => {
        const el = container.current;
        if (!el) return;
        const ins = opts.current.insets ?? {};
        const at = {
          x: ((ins.left ?? 0) + el.clientWidth - (ins.right ?? 0)) / 2,
          y: ((ins.top ?? 0) + el.clientHeight - (ins.bottom ?? 0)) / 2,
        };
        const v = zoomAt(view.current, zoom, at);
        if (v === view.current) return;
        apply(v);
        opts.current.onCommit(v);
      },
      onZoom: (fn) => {
        zoomListeners.current.add(fn);
        return () => void zoomListeners.current.delete(fn);
      },
      screen: () => ({ w: container.current?.clientWidth ?? 0, h: container.current?.clientHeight ?? 0 }),
      relayout: () => placeMaximized(view.current),
    };
  }

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    apply(view.current);

    let space = false;
    let drag: { id: number; x: number; y: number } | undefined;
    let wheelTimer: ReturnType<typeof setTimeout> | undefined;
    const moving = (on: boolean) => {
      // will-change only while moving: a permanently promoted, scaled layer renders text blurry.
      if (world.current) world.current.style.willChange = on ? 'transform' : '';
    };
    const commitSoon = () => {
      if (wheelTimer) clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        wheelTimer = undefined;
        moving(false);
        opts.current.onCommit(view.current);
      }, 150);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        // zooming the canvas: the terminal under the cursor must not scroll too
        e.preventDefault();
        e.stopPropagation();
        const r = el.getBoundingClientRect();
        moving(true);
        apply(zoomAt(view.current, view.current.zoom * wheelZoomFactor(e.deltaY, e.deltaMode), { x: e.clientX - r.left, y: e.clientY - r.top }));
        commitSoon();
      } else if (isBackground(e.target)) {
        e.preventDefault();
        const k = e.deltaMode === 1 ? 33 : 1;
        moving(true);
        apply(panBy(view.current, -e.deltaX * k, -e.deltaY * k));
        commitSoon();
      }
      // otherwise the window under the cursor (xterm) scrolls itself
    };

    const onDown = (e: PointerEvent) => {
      const bg = isBackground(e.target);
      const pan = e.button === 1 || (e.button === 0 && (space || bg));
      if (bg && e.button === 0) opts.current.onBackgroundDown?.();
      if (!pan) return;
      e.preventDefault();
      e.stopPropagation(); // a pan started over a window must not also drag/focus it
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
      el.setPointerCapture(e.pointerId);
      el.classList.add('is-panning');
      moving(true);
    };
    const onMove = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      drag.x = e.clientX;
      drag.y = e.clientY;
      apply(panBy(view.current, dx, dy));
    };
    const onUp = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = undefined;
      el.classList.remove('is-panning');
      moving(false);
      opts.current.onCommit(view.current);
    };
    const onDbl = (e: MouseEvent) => {
      if (isBackground(e.target)) opts.current.onBackgroundDoubleClick?.();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // Space belongs to editable fields and to the floating UI's buttons (island, dialogs) when they have the focus.
      if (e.code !== 'Space' || e.repeat || isEditable(document.activeElement) || document.activeElement?.closest('[data-ui]')) return;
      e.preventDefault();
      space = true;
      el.classList.add('space-pan');
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      space = false;
      el.classList.remove('space-pan');
    };
    const onBlur = () => {
      space = false;
      el.classList.remove('space-pan');
    };

    // capture: runs before xterm's own wheel handler inside the windows
    el.addEventListener('wheel', onWheel, { passive: false, capture: true });
    const resizeObserver = new ResizeObserver(() => placeMaximized(view.current));
    resizeObserver.observe(el);
    el.addEventListener('pointerdown', onDown, { capture: true });
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    el.addEventListener('dblclick', onDbl);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      if (wheelTimer) clearTimeout(wheelTimer);
      el.removeEventListener('wheel', onWheel, { capture: true });
      resizeObserver.disconnect();
      el.removeEventListener('pointerdown', onDown, { capture: true });
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      el.removeEventListener('dblclick', onDbl);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return api.current;
}
