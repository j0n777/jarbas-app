import { sanitize } from '@jarbas/client';
import { EXTERNAL_PROVIDER_LABEL, type SessionInfo, type SessionStatus } from '@jarbas/protocol';

export type BadgeTone = 'busy' | 'wait' | 'idle' | 'off' | 'error';

const BADGES: Record<SessionStatus, { label: string; tone: BadgeTone }> = {
  starting: { label: 'iniciando', tone: 'busy' },
  running: { label: 'rodando', tone: 'busy' },
  waiting_user: { label: 'aguardando você', tone: 'wait' },
  stalled: { label: 'ociosa', tone: 'idle' },
  done: { label: 'concluída', tone: 'off' },
  stopped: { label: 'parada', tone: 'off' },
  error: { label: 'erro', tone: 'error' },
};

/** Title-bar badge for a session status (labels and colours from the approved mockup). */
export function statusBadge(status: SessionStatus): { label: string; tone: BadgeTone } {
  return BADGES[status] ?? { label: status, tone: 'off' };
}

export const isLive = (status: SessionStatus): boolean => status !== 'done' && status !== 'stopped' && status !== 'error';

/** "ramo isolado: <ramo>" for a session running in its own git worktree, else undefined (the branch is sanitized and cut). */
export function worktreeLabel(session: Pick<SessionInfo, 'worktree'>): string | undefined {
  const w = session.worktree;
  if (!w) return undefined;
  const branch = sanitize(w.branch, 80).trim();
  return branch ? `ramo isolado: ${branch}` : 'ramo isolado';
}

/** The origin label's title part is cut here (the title came from another tool: untrusted, any length up to the protocol's cap). */
export const ORIGIN_TITLE_MAX = 60;

/**
 * "do Claude Code: <título>" for a session continued from another tool ("Sessões externas"), else undefined. The title
 * is the other tool's text: sanitized and cut here, and shown only as React text.
 */
export function originLabel(session: Pick<SessionInfo, 'externalOrigin'>): string | undefined {
  const o = session.externalOrigin;
  if (!o) return undefined;
  const from = `do ${EXTERNAL_PROVIDER_LABEL[o.provider] ?? sanitize(String(o.provider), 24)}`;
  const title = sanitize(o.title, ORIGIN_TITLE_MAX).trim();
  return title ? `${from}: ${title}` : from;
}
