import type { SessionView, UiState } from './types';

/** Worker sessions (the brain's own session is not a window), newest first. */
export const selectWorkerSessions = (s: UiState): SessionView[] =>
  Object.values(s.sessions)
    .filter((x) => x.role === 'worker')
    .sort((a, b) => b.createdAt - a.createdAt);

export const selectAskingCount = (s: UiState): number => selectWorkerSessions(s).filter((x) => x.askingUser).length;

export const selectPendingApprovals = (s: UiState, now: number) => s.approvals.filter((r) => r.expiresAt > now);

/** True after having been connected and then losing the connection (UI shows "reconectando"). */
export const selectIsReconnecting = (s: UiState): boolean => s.everOpen && s.conn !== 'open';
