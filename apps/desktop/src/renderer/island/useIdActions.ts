import { useCallback, useEffect, useRef, useState } from 'react';
import { errMsg } from '../rpc';

export interface IdActions<A extends unknown[]> {
  /** Ids whose action is in flight (or done: on success it stays disabled until the daemon's push removes the item). */
  inflight: ReadonlySet<number>;
  /** The last failure per id (cleared on a new attempt). */
  errors: Readonly<Record<number, string>>;
  run(id: number, ...args: A): void;
}

/**
 * One async action per listed item (answer a memory proposal, archive a stale task…): in-flight set, per-id errors
 * (cleared on a new attempt), and both forgotten once the id is no longer in `live`.
 */
export function useIdActions<A extends unknown[]>(
  act: (id: number, ...args: A) => Promise<unknown>,
  live: readonly number[],
  format: (e: unknown) => string = errMsg,
): IdActions<A> {
  const [inflight, setInflight] = useState<ReadonlySet<number>>(() => new Set());
  const [errors, setErrors] = useState<Readonly<Record<number, string>>>({});
  const actRef = useRef(act);
  actRef.current = act;
  const formatRef = useRef(format);
  formatRef.current = format;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const listed = live.join(',');
  useEffect(() => {
    const ids = new Set(listed === '' ? [] : listed.split(',').map(Number));
    setInflight((s) => ([...s].every((id) => ids.has(id)) ? s : new Set([...s].filter((id) => ids.has(id)))));
    setErrors((e) =>
      Object.keys(e).every((id) => ids.has(Number(id))) ? e : Object.fromEntries(Object.entries(e).filter(([id]) => ids.has(Number(id)))),
    );
  }, [listed]);

  const run = useCallback((id: number, ...args: A) => {
    setInflight((s) => (s.has(id) ? s : new Set(s).add(id)));
    setErrors((e) => {
      if (!(id in e)) return e;
      const { [id]: _, ...rest } = e;
      return rest;
    });
    actRef.current(id, ...args).then(
      () => undefined,
      (e: unknown) => {
        if (!alive.current) return;
        setInflight((s) => {
          if (!s.has(id)) return s;
          const n = new Set(s);
          n.delete(id);
          return n;
        });
        setErrors((x) => ({ ...x, [id]: formatRef.current(e) }));
      },
    );
  }, []);

  return { inflight, errors, run };
}
