import { sanitize } from '@jarbas/client';
import type { SessionBoard, SessionInfo } from '@jarbas/protocol';
import { useCallback, useEffect, useState } from 'react';
import { errMsg } from '../rpc';
import type { BoardActions } from './actions';

/**
 * The board as the daemon has it: read on open, when the connection (re)opens, when the Jarbas sessions change and when
 * the window gets the focus back; every change arrives as a push.
 */
export function useBoard(actions: BoardActions, connected: boolean, sessions: Record<string, SessionInfo>) {
  const [board, setBoard] = useState<SessionBoard>();
  const [error, setError] = useState<string>();
  const ids = Object.keys(sessions).sort().join();

  const reload = useCallback(() => {
    actions.get().then(
      (b) => {
        setBoard(b);
        setError(undefined);
      },
      (e) => setError(sanitize(errMsg(e), 300)),
    );
  }, [actions]);

  useEffect(() => actions.subscribe(setBoard), [actions]);
  useEffect(() => {
    if (connected) reload();
  }, [connected, ids, reload]);
  useEffect(() => {
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [reload]);

  return { board, setBoard, error, setError, reload };
}
