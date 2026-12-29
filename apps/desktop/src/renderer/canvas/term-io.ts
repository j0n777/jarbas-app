import { createWriteBatcher } from './write-batcher';

/** The part of xterm the I/O wiring uses (tests pass a fake). */
export interface TermLike {
  write(data: string, done: () => void): void;
  onData(cb: (data: string) => void): { dispose(): void };
  /** Input that is not UTF-8 text, one byte per char (legacy X10 mouse reports). */
  onBinary(cb: (data: string) => void): { dispose(): void };
}

export interface TermIOOptions {
  term: TermLike;
  /** requestAnimationFrame-like; returns a cancel function. */
  schedule(cb: () => void): () => void;
  /** The session's output: the backlog (synchronously, during the call, if any), then live chunks. */
  subscribe(cb: (text: string) => void): () => void;
  /** Terminal input to the session (`send_keys`). */
  sendInput(data: string): void;
  /** Whether the session is alive (input is only sent then). */
  isLive(): boolean;
  /** Whether input is accepted right now (false while a confirmation covers the terminal); absent → always. */
  acceptsInput?(): boolean;
}

/**
 * Output into xterm (batched per frame) and xterm's input out to the session. While the backlog of a fresh xterm (a
 * window restored, a reload) is being parsed, everything xterm "types" is dropped: the backlog may contain terminal
 * queries (cursor position ESC[6n, device attributes…) that xterm answers through onData, and those answers would
 * reach the shell as stray input long after the program that asked is gone. Only input after the backlog was fully
 * parsed — the user's own, or answers to live queries — is forwarded.
 */
export function connectTermIO(o: TermIOOptions): { dispose(): void } {
  const batcher = createWriteBatcher({ write: (data, done) => o.term.write(data, done), schedule: o.schedule });
  let replaying = true;
  let disposed = false;
  const forward = (data: string) => {
    if (disposed || replaying || !o.isLive() || o.acceptsInput?.() === false) return;
    o.sendInput(data);
  };
  const input = o.term.onData(forward);
  const binary = o.term.onBinary((data) => {
    // send_keys is UTF-8 text: below 128 the bytes arrive as they are; above, they would not, so the report is dropped
    if (data.length > 0 && [...data].every((c) => c.charCodeAt(0) < 0x80)) forward(data);
  });
  const unsubscribe = o.subscribe((text) => batcher.push(text));
  // Everything pushed so far is the backlog; the gate opens once xterm has parsed all of it.
  batcher.whenWritten(() => {
    replaying = false;
  });
  return {
    dispose() {
      disposed = true;
      unsubscribe();
      batcher.dispose();
      input.dispose();
      binary.dispose();
    },
  };
}

/**
 * xterm's `linkHandler`: links in terminal output (OSC 8 hyperlinks written by a program or agent) do nothing when
 * activated. Without it xterm would `confirm()` and `window.open()` the URI; in 3A no link leaves the app.
 */
export const TERMINAL_LINK_HANDLER = {
  activate(_event: MouseEvent, _text: string, _range: unknown): void {
    // deliberately nothing
  },
  allowNonHttpProtocols: false,
} as const;
