/*
 * Plan 3E: native message boxes one at a time, app-wide (the session window's close question, the "Autônomo total"
 * confirmation, the retraining box, main's info boxes): with several windows two could otherwise be open at once, each
 * modal to a different window. A box that fails never blocks the next.
 */

/** A queue of its own (tests); the app uses the shared `nativeDialog`. */
export function createNativeQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  };
}

/** The app-wide chain every native message box in main goes through. */
export const nativeDialog = createNativeQueue();

/**
 * A box on the chain, modal to `parent` only if that window is still alive when the box really opens (it may wait
 * behind another box while its window is destroyed by a mode switch or a dismissal): else parentless.
 */
export function queuedBox<P extends { isDestroyed(): boolean }, O, R>(
  show: (parent: P | undefined, opts: O) => Promise<R>,
  parent: P | undefined,
  opts: O,
  queue: <T>(fn: () => Promise<T>) => Promise<T> = nativeDialog,
): Promise<R> {
  return queue(() => show(parent && !parent.isDestroyed() ? parent : undefined, opts));
}
