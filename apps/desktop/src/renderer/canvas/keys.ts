/** Keyboard helpers for the terminal windows (pure). */

/** The protocol's `send_keys.data` limit. */
export const MAX_SEND_KEYS = 10_000;

/** Splits terminal input (e.g. a large paste) into ordered pieces of at most `max` units, never inside a surrogate pair. */
export function splitKeys(data: string, max = MAX_SEND_KEYS): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < data.length) {
    let end = Math.min(data.length, i + max);
    const c = data.charCodeAt(end - 1);
    if (end < data.length && c >= 0xd800 && c <= 0xdbff && end - 1 > i) end--;
    out.push(data.slice(i, end));
    i = end;
  }
  return out;
}

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Window shortcuts of the canvas (Lote F): cycle the windows and close the focused one. */
export type WindowShortcut = 'next' | 'prev' | 'close';

/**
 * Ctrl+Tab / Ctrl+Shift+Tab cycle the windows; Ctrl+Shift+W closes the focused one (what its red button does: it asks
 * only while the session runs). Plain Ctrl+W stays with the shell (readline: delete the word before the cursor).
 */
export function windowShortcut(e: KeyLike): WindowShortcut | undefined {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return undefined;
  if (e.key === 'Tab') return e.shiftKey ? 'prev' : 'next';
  if (e.shiftKey && e.key.toLowerCase() === 'w') return 'close';
  return undefined;
}

/** Canvas zoom: Ctrl + (or =) in, Ctrl − out, Ctrl+0 back to 100 %. Ctrl+Shift+− stays with the shell (readline: undo). */
export type ZoomShortcut = 'in' | 'out' | 'reset';
export function zoomShortcut(e: KeyLike): ZoomShortcut | undefined {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return undefined;
  if (e.key === '+' || (e.key === '=' && !e.shiftKey)) return 'in';
  if (e.shiftKey) return undefined;
  return e.key === '-' ? 'out' : e.key === '0' ? 'reset' : undefined;
}

/** App shortcuts the terminals must not swallow: Ctrl/Cmd+J (conversation), Ctrl/Cmd+N (new session), the window and the zoom shortcuts. */
export function isReservedShortcut(e: KeyLike): boolean {
  if (windowShortcut(e) || zoomShortcut(e)) return true;
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return false;
  const k = e.key.toLowerCase();
  return k === 'j' || k === 'n';
}

/**
 * Whether xterm handles this key. With `reservedShortcuts` (the canvas, the default) the app's shortcuts bubble to the
 * app; without (a session window, which has no such shortcuts) every key goes to the pty.
 */
export function terminalHandlesKey(e: KeyLike, reservedShortcuts = true): boolean {
  return !(reservedShortcuts && isReservedShortcut(e));
}

/**
 * Clipboard keys of the terminal: Ctrl+Shift+C copies the selection; Ctrl+C copies it only while something is selected
 * (without a selection it is the interrupt and goes to the pty); Ctrl+Shift+A selects all (plain Ctrl+A is the shell's).
 * Paste (Ctrl+V, Ctrl+Shift+V) is left to the browser's paste event on xterm's textarea.
 */
export type TerminalClipboardAction = 'copy' | 'select_all';
export function terminalClipboardAction(e: KeyLike, hasSelection: boolean): TerminalClipboardAction | undefined {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return undefined;
  const k = e.key.toLowerCase();
  if (k === 'c') return e.shiftKey || hasSelection ? 'copy' : undefined;
  if (k === 'a' && e.shiftKey) return 'select_all';
  return undefined;
}

/** Terminal size within `resize_session` bounds (cols 10–500, rows 5–200); undefined for non-numbers. */
export function clampTermSize(cols: number, rows: number): { cols: number; rows: number } | undefined {
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return undefined;
  return { cols: Math.min(500, Math.max(10, Math.floor(cols))), rows: Math.min(200, Math.max(5, Math.floor(rows))) };
}
