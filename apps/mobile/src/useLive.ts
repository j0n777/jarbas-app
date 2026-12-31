import { useCallback, useEffect, useRef, useState } from 'react';
import type { RemoteState } from '@jarbas/protocol';
import { ApiError } from './api';
import type { Deps } from './deps';

export interface Live {
  /** The last picture of the PC, in memory only. Stale unless `link` is 'live'. */
  data: RemoteState | null;
  link: 'connecting' | 'live' | 'offline';
  lastContact: number | null;
  refresh: () => void;
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16_000, 30_000];
/** The SSE heartbeat is a comment the page never sees, so a probe is what notices a silently dead connection. */
export const PROBE_MS = 20_000;

/**
 * GET /api/state plus the SSE stream, reconnecting with back-off. Anything that may have hidden changes from us (the
 * app went to the background, an error) drops `link` from 'live' until a fresh state arrives: old cards are never
 * answerable.
 */
export function useLive(deps: Deps, onLoggedOut: (code: string) => void): Live {
  const [data, setData] = useState<RemoteState | null>(null);
  const [link, setLink] = useState<Live['link']>('connecting');
  const [lastContact, setLastContact] = useState<number | null>(null);
  const out = useRef(onLoggedOut);
  out.current = onLoggedOut;
  const restart = useRef<() => void>(() => {});

  useEffect(() => {
    let source: ReturnType<Deps['events']> | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    /** Answers of a connection that was dropped meanwhile are ignored. */
    let turn = 0;

    const got = (s: RemoteState) => {
      attempt = 0;
      setData(s);
      setLastContact(deps.now());
      setLink('live');
    };
    const close = () => {
      turn += 1;
      clearTimeout(retry);
      retry = undefined;
      source?.close();
      source = null;
    };
    const fail = (e?: unknown) => {
      if (e instanceof ApiError && (e.code === 'login' || e.code === 'not_paired')) {
        close();
        out.current(e.code);
        return;
      }
      close();
      setLink('offline');
      retry = setTimeout(connect, BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]);
      attempt += 1;
    };
    const probe = () => {
      const mine = turn;
      deps.api.state().then(
        (s) => mine === turn && got(s),
        (e) => mine === turn && fail(e),
      );
    };
    function connect() {
      close();
      const mine = turn;
      source = deps.events('/api/events');
      source.addEventListener('state', (ev) => {
        if (mine !== turn) return;
        try {
          got(JSON.parse((ev as MessageEvent<string>).data) as RemoteState);
        } catch {
          fail();
        }
      });
      // EventSource hides the HTTP status: the probe tells a dead session (login) from a sleeping PC.
      source.addEventListener('error', () => {
        if (mine !== turn) return;
        source?.close();
        deps.api.state().then(
          () => mine === turn && fail(),
          (e) => mine === turn && fail(e),
        );
      });
      probe();
    }
    const stale = () => {
      close();
      setLink('connecting');
    };
    const visibility = () => {
      if (document.visibilityState === 'hidden') stale();
      else connect();
    };
    const online = () => {
      attempt = 0;
      connect();
    };
    const offline = () => fail();
    restart.current = online;
    const timer = setInterval(() => {
      if (source && document.visibilityState !== 'hidden') probe();
    }, PROBE_MS);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    connect();
    return () => {
      close();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
    };
  }, [deps]);

  return { data, link, lastContact, refresh: useCallback(() => restart.current(), []) };
}
