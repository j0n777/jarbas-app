/**
 * xterm.js computes mouse cells from `getBoundingClientRect()` (screen pixels, scaled by the canvas zoom) and its
 * cell size (layout pixels, unscaled). Under a CSS scale ≠ 1 clicks and selections land on the wrong cell. This shim
 * catches mouse events in the capture phase and re-dispatches copies whose client coordinates are mapped into the
 * unscaled space of xterm's screen element. Only active while the effective scale is not 1.
 */

/** Client coordinate `client` relative to an element starting at `start` (screen px), mapped to unscaled px. */
export const unscaleClient = (client: number, start: number, scale: number): number => (scale === 1 ? client : start + (client - start) / scale);

/** Rendered width / layout width (1 when the layout width is unknown). */
export const effectiveScale = (renderedWidth: number, layoutWidth: number): number => (layoutWidth > 0 && renderedWidth > 0 ? renderedWidth / layoutWidth : 1);

const HOST_EVENTS = ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'contextmenu', 'wheel'] as const;
/** xterm follows a selection drag with listeners on the document. */
const DOC_EVENTS = ['mousemove', 'mouseup'] as const;

function copy(e: MouseEvent, x: number, y: number): MouseEvent {
  const init: MouseEventInit = {
    bubbles: e.bubbles,
    cancelable: e.cancelable,
    composed: e.composed,
    view: e.view,
    detail: e.detail,
    screenX: e.screenX,
    screenY: e.screenY,
    clientX: x,
    clientY: y,
    ctrlKey: e.ctrlKey,
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    metaKey: e.metaKey,
    button: e.button,
    buttons: e.buttons,
    relatedTarget: e.relatedTarget,
  };
  if (e instanceof WheelEvent) return new WheelEvent(e.type, { ...init, deltaX: e.deltaX, deltaY: e.deltaY, deltaZ: e.deltaZ, deltaMode: e.deltaMode });
  return new MouseEvent(e.type, init);
}

/** Installs the shim on `host` (the element containing xterm). Returns the uninstall function. */
export function installMouseShim(host: HTMLElement): () => void {
  const ours = new WeakSet<Event>();
  let dragging = false;

  const redispatch = (e: Event) => {
    if (ours.has(e) || !(e instanceof MouseEvent)) return;
    const screen = host.querySelector<HTMLElement>('.xterm-screen');
    if (!screen) return;
    const r = screen.getBoundingClientRect();
    const scale = effectiveScale(r.width, screen.offsetWidth);
    if (Math.abs(scale - 1) < 1e-3) return;
    const target = e.target;
    if (!target) return;
    e.stopImmediatePropagation();
    // The original's default action (focus, text selection) still happens; its copy is what xterm sees.
    const c = copy(e, unscaleClient(e.clientX, r.left, scale), unscaleClient(e.clientY, r.top, scale));
    ours.add(c);
    const allowed = target.dispatchEvent(c);
    if (!allowed && e.cancelable) e.preventDefault();
  };

  const onHost = (e: Event) => {
    if (e.type === 'mousedown') dragging = true;
    redispatch(e);
  };
  const onDoc = (e: Event) => {
    if (!dragging || host.contains(e.target as Node)) return; // inside the host the host listener handles it
    if (e.type === 'mouseup') dragging = false;
    redispatch(e);
  };
  const onDocUp = (e: Event) => {
    if (e.type === 'mouseup' && !ours.has(e)) setTimeout(() => (dragging = false), 0);
  };

  for (const t of HOST_EVENTS) host.addEventListener(t, onHost, { capture: true, passive: false });
  for (const t of DOC_EVENTS) window.addEventListener(t, onDoc, { capture: true });
  window.addEventListener('mouseup', onDocUp, { capture: true });
  return () => {
    for (const t of HOST_EVENTS) host.removeEventListener(t, onHost, { capture: true });
    for (const t of DOC_EVENTS) window.removeEventListener(t, onDoc, { capture: true });
    window.removeEventListener('mouseup', onDocUp, { capture: true });
  };
}
