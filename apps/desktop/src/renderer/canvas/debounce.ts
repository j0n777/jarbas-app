export interface Debounced<T> {
  call(v: T): void;
  /** Runs the pending call now (if any). */
  flush(): void;
  cancel(): void;
}

const defaultSchedule = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

/** Trailing debounce keeping the last value. The scheduler is injectable for tests. */
export function createDebounce<T>(fn: (v: T) => void, ms: number, schedule: (fn: () => void, ms: number) => () => void = defaultSchedule): Debounced<T> {
  let cancel: (() => void) | undefined;
  let pending: { v: T } | undefined;
  const run = () => {
    cancel = undefined;
    const p = pending;
    pending = undefined;
    if (p) fn(p.v);
  };
  return {
    call(v) {
      pending = { v };
      cancel?.();
      cancel = schedule(run, ms);
    },
    flush() {
      cancel?.();
      run();
    },
    cancel() {
      cancel?.();
      cancel = undefined;
      pending = undefined;
    },
  };
}
