import { FitAddon } from '@xterm/addon-fit';
import { type ITheme, Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef } from 'react';
import type { OutputListener } from '../state/output';
import type { Rpc } from '../rpc';
import { createDebounce } from './debounce';
import { createInputSender } from './input';
import { copyText, pasteIntoFocused } from './clipboard';
import { clampTermSize, terminalClipboardAction, terminalHandlesKey } from './keys';
import { installMouseShim } from './mouse';
import { TERMINAL_LINK_HANDLER, connectTermIO } from './term-io';

/** Dark theme matching the window body (#0c131d) of the approved mockup. */
export const TERMINAL_THEME: ITheme = {
  background: '#0c131d',
  foreground: '#cfe0ee',
  cursor: '#7fd6ff',
  cursorAccent: '#0c131d',
  selectionBackground: '#2f86c966',
  scrollbarSliderBackground: '#22344a99',
  scrollbarSliderHoverBackground: '#2a4058cc',
  scrollbarSliderActiveBackground: '#2f86c9cc',
  black: '#1a2433',
  red: '#ff6b6b',
  green: '#4fd68a',
  yellow: '#ffcf6b',
  blue: '#4aa8ff',
  magenta: '#c792ea',
  cyan: '#5fd0ff',
  white: '#c9d4e3',
  brightBlack: '#56708a',
  brightRed: '#ff8b8b',
  brightGreen: '#6fe39a',
  brightYellow: '#ffe1a0',
  brightBlue: '#79c5ff',
  brightMagenta: '#dcb0f5',
  brightCyan: '#9ae6ff',
  brightWhite: '#ffffff',
};

const RESIZE_DEBOUNCE_MS = 150;
const isWindows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);

export interface TerminalProps {
  sessionId: string;
  /** Input and resizes are only sent while the session is alive. */
  live: boolean;
  /** This window has the keyboard. */
  focused: boolean;
  rpc: Rpc;
  subscribeOutput(sessionId: string, cb: OutputListener): () => void;
  /** A piece of input (e.g. part of a paste) was refused; the rest of it was not sent. */
  onInputError?(message: string): void;
  /** Ctrl/Cmd+J and +N stay with the app (default true: the canvas); false sends them to the pty (a session window). */
  reservedShortcuts?: boolean;
  /** Typed input reaches the session (default true); false drops it, e.g. while a confirmation covers the terminal. */
  inputEnabled?: boolean;
}

/**
 * A real terminal (xterm.js). Output comes from the store's per-session buffer (backlog first, then live) and is
 * written in batches per animation frame; keystrokes go to the daemon as `send_keys` (split at 10k), except while the
 * backlog is being parsed (see `connectTermIO`); size changes go as `resize_session` (debounced). Links in the output
 * do nothing. Unmounting (minimize) disposes xterm; the store keeps the buffer.
 */
export function Terminal({ sessionId, live, focused, rpc, subscribeOutput, onInputError, reservedShortcuts = true, inputEnabled = true }: TerminalProps) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<XTerm | null>(null);
  const liveRef = useRef(live);
  liveRef.current = live;
  const reservedRef = useRef(reservedShortcuts);
  reservedRef.current = reservedShortcuts;
  const inputRef = useRef(inputEnabled);
  inputRef.current = inputEnabled;
  const onError = useRef(onInputError);
  onError.current = onInputError;

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const t = new XTerm({
      fontFamily: '"Cascadia Mono", Consolas, ui-monospace, Menlo, monospace',
      fontSize: 13,
      cursorBlink: true,
      scrollback: 5000,
      theme: TERMINAL_THEME,
      allowProposedApi: false,
      linkHandler: TERMINAL_LINK_HANDLER,
      ...(isWindows ? { windowsPty: { backend: 'conpty' as const } } : {}),
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(el);
    term.current = t;
    // App shortcuts (Ctrl+J, Ctrl+N) are not terminal input on the canvas: xterm ignores them and they bubble to the
    // app. A session window has no such shortcuts, so there they reach the pty (reservedShortcuts={false}).
    // Lote F: Ctrl+C with a selection (and Ctrl+Shift+C) copies it instead of sending the interrupt; Ctrl+Shift+A selects all.
    t.attachCustomKeyEventHandler((e) => {
      if (e.type === 'keydown') {
        const act = terminalClipboardAction(e, t.hasSelection());
        if (act === 'copy') {
          if (t.hasSelection()) {
            copyText(t.getSelection());
            t.clearSelection();
          }
          return false;
        }
        if (act === 'select_all') {
          t.selectAll();
          return false;
        }
      }
      return terminalHandlesKey(e, reservedRef.current);
    });
    // Right click (Windows Terminal style): copies the selection, or pastes when nothing is selected. Never the
    // native menu over the terminal (it would act on xterm's hidden textarea).
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      if (t.hasSelection()) {
        copyText(t.getSelection());
        t.clearSelection();
      } else if (liveRef.current && inputRef.current) {
        t.focus();
        pasteIntoFocused();
      }
    };
    el.addEventListener('contextmenu', onContextMenu);

    const sender = createInputSender(
      (data) => rpc.request({ type: 'send_keys', sessionId, data }),
      (message) => onError.current?.(message),
    );
    // Output (backlog, then live) in frame batches; input to the session, except what xterm answers while replaying
    // the backlog (terminal queries in old output must never reach the shell).
    const io = connectTermIO({
      term: t,
      schedule: (cb) => {
        const h = requestAnimationFrame(cb);
        return () => cancelAnimationFrame(h);
      },
      subscribe: (cb) => subscribeOutput(sessionId, cb),
      sendInput: (data) => sender.push(data),
      isLive: () => liveRef.current,
      acceptsInput: () => inputRef.current,
    });

    // Correct mouse cells while the canvas is zoomed (xterm mixes scaled and unscaled pixels).
    const uninstallShim = installMouseShim(el);

    let sent = '';
    const resize = createDebounce((size: { cols: number; rows: number }) => {
      const key = `${size.cols}x${size.rows}`;
      if (!liveRef.current || key === sent) return;
      sent = key;
      rpc.request({ type: 'resize_session', sessionId, ...size }).catch(() => {
        sent = '';
      });
    }, RESIZE_DEBOUNCE_MS);

    let frame = 0;
    const refit = () => {
      frame = 0;
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      const size = clampTermSize(t.cols, t.rows);
      if (size) resize.call(size);
    };
    const observer = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(refit);
    });
    observer.observe(el);
    frame = requestAnimationFrame(refit);

    return () => {
      el.removeEventListener('contextmenu', onContextMenu);
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      resize.cancel();
      io.dispose();
      uninstallShim();
      term.current = null;
      t.dispose();
    };
  }, [sessionId, rpc, subscribeOutput]);

  useEffect(() => {
    const t = term.current;
    if (!t) return;
    if (focused) t.focus();
    else t.blur();
  }, [focused]);

  return <div ref={host} className="jw-term" />;
}
