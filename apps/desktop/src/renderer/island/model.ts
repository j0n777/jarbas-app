import type { ApprovalOutcome, ApprovalResolution, BrainRequestView, ClaudeAsk, PermissionCardView, PermissionOutcome, PermissionResolution, SessionView, UiState } from '../state/types';

/** How long a resolved/expired request stays in the island with its outcome before disappearing. */
export const FEEDBACK_MS = 2500;

export interface SessionCounts {
  running: number;
  waiting: number;
  idle: number;
}

/** Island counters over worker sessions: rodando (starting/running) · aguardando (waiting_user) · ociosa (stalled). */
export function countSessions(sessions: Iterable<SessionView>): SessionCounts {
  const c: SessionCounts = { running: 0, waiting: 0, idle: 0 };
  for (const s of sessions) {
    if (s.role !== 'worker') continue;
    if (s.askingUser || s.status === 'waiting_user') c.waiting++;
    else if (s.status === 'starting' || s.status === 'running') c.running++;
    else if (s.status === 'stalled') c.idle++;
  }
  return c;
}

/** Amber dot: a live Jarbas request, a Claude permission ask, or a session waiting for the user. */
export function needsAttention(state: UiState, now: number): boolean {
  if (state.pairedAlert !== undefined) return true;
  if (state.proposals.some((p) => p.expiresAt > now)) return true;
  if (state.approvals.some((r) => r.expiresAt > now)) return true;
  if (state.claudeAsks.length > 0) return true;
  if (state.permissionCards.some((c) => c.expiresAt > now)) return true;
  return countSessions(Object.values(state.sessions)).waiting > 0;
}

export type ApprovalPhase = 'pending' | ApprovalOutcome;
export interface ApprovalItem {
  request: BrainRequestView;
  phase: ApprovalPhase;
}

/**
 * What the island lists: pending requests, requests past their expiry not yet resolved by the daemon (shown as
 * "expirou" for `feedbackMs`), and recent resolutions with their outcome (for `feedbackMs`). A resolution wins over
 * a stale pending copy of the same request.
 */
export function approvalItems(
  approvals: readonly BrainRequestView[],
  resolutions: readonly ApprovalResolution[],
  now: number,
  feedbackMs = FEEDBACK_MS,
): ApprovalItem[] {
  const recent = resolutions.filter((r) => now - r.at < feedbackMs);
  const resolved = new Set(recent.map((r) => r.requestId));
  const out: ApprovalItem[] = [];
  for (const r of approvals) {
    if (resolved.has(r.id)) continue;
    if (r.expiresAt > now) out.push({ request: r, phase: 'pending' });
    else if (now - r.expiresAt < feedbackMs) out.push({ request: r, phase: 'expired' });
  }
  const seen = new Set<string>();
  for (const r of recent) {
    if (seen.has(r.requestId)) continue;
    seen.add(r.requestId);
    out.push({ request: r.request, phase: r.outcome });
  }
  return out;
}

export type PermissionPhase = 'pending' | PermissionOutcome | 'expired';
export interface PermissionItem {
  card: PermissionCardView;
  phase: PermissionPhase;
}

/**
 * What the island lists for Claude's permission cards: pending ones, cards past their expiry that the daemon has not
 * resolved yet (shown as "expirou" for `feedbackMs`) and recent resolutions with their outcome. A resolution wins over a
 * stale pending copy of the same card.
 */
export function permissionItems(
  cards: readonly PermissionCardView[],
  resolutions: readonly PermissionResolution[],
  now: number,
  feedbackMs = FEEDBACK_MS,
): PermissionItem[] {
  const recent = resolutions.filter((r) => now - r.at < feedbackMs);
  const resolved = new Set(recent.map((r) => r.requestId));
  const out: PermissionItem[] = [];
  for (const c of cards) {
    if (resolved.has(c.id)) continue;
    if (c.expiresAt > now) out.push({ card: c, phase: 'pending' });
    else if (now - c.expiresAt < feedbackMs) out.push({ card: c, phase: 'expired' });
  }
  const seen = new Set<string>();
  for (const r of recent) {
    if (seen.has(r.requestId)) continue;
    seen.add(r.requestId);
    out.push({ card: r.card, phase: r.outcome });
  }
  return out;
}

/** Is any permission card on screen time-dependent (a countdown, or feedback that has to go away)? */
export function permissionsTimed(cards: readonly PermissionCardView[], resolutions: readonly PermissionResolution[], now: number, feedbackMs = FEEDBACK_MS): boolean {
  return cards.length > 0 || resolutions.some((r) => now - r.at < feedbackMs);
}

/**
 * Claude's "responda na janela" notices minus the ones a card already covers: a session with K open cards has its K
 * oldest asks hidden (the card is where the answer is), whatever is left (an ask that fell back to the terminal prompt)
 * stays.
 */
export function visibleAsks(asks: readonly ClaudeAsk[], cards: readonly PermissionCardView[]): ClaudeAsk[] {
  const hide = new Map<string, number>();
  for (const c of cards) hide.set(c.sessionId, (hide.get(c.sessionId) ?? 0) + 1);
  return asks.filter((a) => {
    const n = hide.get(a.sessionId) ?? 0;
    if (n <= 0) return true;
    hide.set(a.sessionId, n - 1);
    return false;
  });
}

/** m:ss, rounded up (a request with 9.4 s left shows 0:10), never negative. */
export function formatCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const summaryLines = (text: string): string[] => text.split('\n');
