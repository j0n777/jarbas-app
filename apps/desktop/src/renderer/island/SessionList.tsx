import { memo } from 'react';
import { isLive, statusBadge } from '../canvas/status';
import type { SessionView } from '../state/types';

export interface SessionListProps {
  sessions: readonly SessionView[];
  minimized: ReadonlySet<string>;
  onFocusSession(id: string): void;
}

/** Worker sessions, live first; a click focuses the window (restoring it when minimized). Titles are React text. */
export const SessionList = memo(function SessionList({ sessions, minimized, onFocusSession }: SessionListProps) {
  if (sessions.length === 0) return <div className="ip-empty ji-empty">Nenhuma sessão aberta.</div>;
  const ordered = [...sessions].sort((a, b) => Number(isLive(b.status)) - Number(isLive(a.status)) || b.createdAt - a.createdAt);
  return (
    <ul className="ip-list ji-sessions">
      {ordered.map((s) => {
        const badge = statusBadge(s.status);
        const min = minimized.has(s.id);
        return (
          <li key={s.id}>
            <button type="button" className="ip-item ji-session" onClick={() => onFocusSession(s.id)} title={min ? 'Restaurar a janela' : 'Focar a janela'}>
              <span className={`ji-dot tone-${badge.tone}`} aria-hidden="true" />
              <span className="ji-session-title">{s.title}</span>
              <span className="ji-session-preset">{s.preset}</span>
              {min && <span className="ji-session-min">minimizada</span>}
              <span className={`jw-badge tone-${badge.tone}`}>{badge.label}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
});
