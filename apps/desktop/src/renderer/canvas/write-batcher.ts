/**
 * Batches terminal output into at most one write per animation frame, with flow control: the next write waits for
 * the terminal to finish parsing the previous one (xterm's write callback). Pending text is bounded (oldest dropped,
 * with a one-line notice), so a flood can neither block the UI nor grow memory without limit. Pure: the frame
 * scheduler and the write are injected.
 */
export interface WriteBatcherOptions {
  /** Writes `data`; must call `done` once the terminal has processed it. */
  write(data: string, done: () => void): void;
  /** requestAnimationFrame-like; returns a cancel function. */
  schedule(cb: () => void): () => void;
  /** Most UTF-16 units written per frame (default 64 Ki). */
  maxChunk?: number;
  /** Most UTF-16 units kept waiting (default 1 Mi). */
  maxPending?: number;
}

export interface WriteBatcher {
  push(text: string): void;
  /**
   * Calls `cb` once everything pushed so far has been processed by the terminal (its write callbacks fired) or
   * dropped; immediately when nothing is pending. Text pushed later does not delay it. Never called after dispose.
   */
  whenWritten(cb: () => void): void;
  pendingUnits(): number;
  dispose(): void;
}

export const DROPPED_NOTICE = '\r\n\x1b[2m[… saída antiga descartada …]\x1b[0m\r\n';

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;

export function createWriteBatcher(o: WriteBatcherOptions): WriteBatcher {
  const maxChunk = Math.max(2, o.maxChunk ?? 64 * 1024);
  const maxPending = Math.max(1, o.maxPending ?? 1024 * 1024);
  let queue: string[] = [];
  let units = 0;
  let inflight = false;
  let cancel: (() => void) | undefined;
  let disposed = false;
  let noticePending = false;
  /** Units ever pushed / ever written-and-parsed or dropped (for whenWritten). */
  let pushedTotal = 0;
  let settledTotal = 0;
  let waiters: { target: number; cb: () => void }[] = [];

  const settle = (n: number) => {
    settledTotal += n;
    if (waiters.length === 0) return;
    const ready = waiters.filter((w) => w.target <= settledTotal);
    if (ready.length === 0) return;
    waiters = waiters.filter((w) => w.target > settledTotal);
    for (const w of ready) {
      try {
        w.cb();
      } catch {
        // a faulty waiter must not wedge the queue
      }
    }
  };

  const trim = () => {
    if (units <= maxPending) return;
    let excess = units - maxPending;
    let dropped = 0;
    while (excess > 0 && queue.length > 0) {
      const first = queue[0] as string;
      if (first.length <= excess) {
        queue.shift();
        units -= first.length;
        excess -= first.length;
        dropped += first.length;
      } else {
        // do not start the kept text with a lone low surrogate
        let cut = excess;
        if (isHigh(first.charCodeAt(cut - 1))) cut++;
        queue[0] = first.slice(cut);
        units -= cut;
        excess = 0;
        dropped += cut;
      }
    }
    noticePending = true;
    settle(dropped);
  };

  /** The next write and how many queued units it carries (the notice is not queued text). */
  const take = (): { data: string; units: number } => {
    const all = queue.join('');
    let n = Math.min(all.length, maxChunk);
    if (n < all.length && isHigh(all.charCodeAt(n - 1))) n--;
    const head = all.slice(0, n);
    const rest = all.slice(n);
    queue = rest.length > 0 ? [rest] : [];
    units = rest.length;
    if (noticePending) {
      noticePending = false;
      return { data: DROPPED_NOTICE + head, units: head.length };
    }
    return { data: head, units: head.length };
  };

  const kick = () => {
    if (disposed || inflight || cancel || (units === 0 && !noticePending)) return;
    cancel = o.schedule(frame);
  };

  function frame() {
    cancel = undefined;
    if (disposed || inflight) return;
    const { data, units: carried } = take();
    if (data.length === 0) return;
    inflight = true;
    let finished = false;
    const done = () => {
      if (finished || disposed) return;
      finished = true;
      inflight = false;
      settle(carried);
      kick();
    };
    try {
      o.write(data, done);
    } catch {
      done(); // a failing terminal must not wedge the queue
    }
  }

  return {
    push(text) {
      if (disposed || text.length === 0) return;
      queue.push(text);
      units += text.length;
      pushedTotal += text.length;
      trim();
      kick();
    },
    pendingUnits: () => units + (noticePending ? DROPPED_NOTICE.length : 0),
    whenWritten(cb) {
      if (disposed) return;
      if (settledTotal >= pushedTotal) return cb();
      waiters.push({ target: pushedTotal, cb });
    },
    dispose() {
      disposed = true;
      waiters = [];
      cancel?.();
      cancel = undefined;
      queue = [];
      units = 0;
    },
  };
}
