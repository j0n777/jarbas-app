import { useEffect, useState } from 'react';
import type { Store } from '../../state/store';
import { lastLine } from './model';

/** How much of a session's output tail is kept to find its last line (a line is never longer than this in practice). */
export const TAIL_KEEP = 4096;
/** The panels' last lines are re-read at most this often. */
export const LINES_FLUSH_MS = 500;
/** A session with no line yet re-reads the store's buffer this often (main's snapshot may land after the subscription). */
const BACKLOG_RECHECK_MS = 1500;

/** Appends a chunk to a tail, keeping only the last TAIL_KEEP code units. */
export function appendTail(prev: string, chunk: string, keep = TAIL_KEEP): string {
  const next = prev + chunk;
  return next.length > keep ? next.slice(next.length - keep) : next;
}

/**
 * The last output line of each listed session, as plain text. Output never enters React state in this app; here only the
 * resulting short strings do, flushed every LINES_FLUSH_MS (not per chunk).
 */
export function useSessionLines(store: Pick<Store, 'subscribeOutput'>, ids: readonly string[]): ReadonlyMap<string, string> {
  const [lines, setLines] = useState<ReadonlyMap<string, string>>(new Map());
  const key = ids.join('\u0000');
  useEffect(() => {
    const tails = new Map<string, string>();
    let dirty = false;
    const subs: (() => void)[] = [];
    for (const id of ids) {
      tails.set(id, '');
      subs.push(
        store.subscribeOutput(id, (text) => {
          tails.set(id, appendTail(tails.get(id) ?? '', text));
          dirty = true;
        }),
      );
    }
    const flush = () => {
      if (!dirty) return;
      dirty = false;
      setLines((prev) => {
        const next = new Map<string, string>();
        let same = prev.size === ids.length;
        for (const id of ids) {
          const l = lastLine(tails.get(id) ?? '');
          next.set(id, l);
          if (prev.get(id) !== l) same = false;
        }
        return same ? prev : next;
      });
    };
    const t = setInterval(flush, LINES_FLUSH_MS);
    // a snapshot that main sent after the subscription is not fed to listeners: a session with no line yet looks again
    const recheck = setInterval(() => {
      for (const id of ids) {
        if ((tails.get(id) ?? '') !== '') continue;
        const off = store.subscribeOutput(id, (text) => {
          const tail = appendTail('', text);
          if (tail !== '') {
            tails.set(id, tail);
            dirty = true;
          }
        });
        off();
      }
    }, BACKLOG_RECHECK_MS);
    return () => {
      clearInterval(t);
      clearInterval(recheck);
      for (const off of subs) off();
    };
    // `ids` is represented by `key`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key]);
  return lines;
}
