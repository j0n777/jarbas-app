import type { AutonomyLevel, MissionCount } from '@jarbas/protocol';
import { sessionLevel, sessionMission } from '../../autonomy/model';
import { type BadgeTone, isLive, statusBadge } from '../../canvas/status';
import type { SessionView, UiState } from '../../state/types';

export type SessionPageView =
  /** The id (session_id) or the daemon's list has not arrived yet. */
  | { kind: 'waiting' }
  /** The daemon's list came and this session is not in it. */
  | { kind: 'gone' }
  | { kind: 'ready'; session: SessionView; live: boolean; badge: { label: string; tone: BadgeTone }; autonomy?: AutonomyLevel; mission?: MissionCount };

/** What the session page shows for the one session main told it to show. */
export function sessionPageView(state: UiState, sessionId: string | undefined): SessionPageView {
  if (sessionId === undefined) return { kind: 'waiting' };
  const session = state.sessions[sessionId];
  if (!session) return state.listed ? { kind: 'gone' } : { kind: 'waiting' };
  const autonomy = sessionLevel(state, session);
  const mission = sessionMission(state, sessionId);
  return { kind: 'ready', session, live: isLive(session.status), badge: statusBadge(session.status), ...(autonomy !== undefined ? { autonomy } : {}), ...(mission !== undefined ? { mission } : {}) };
}
