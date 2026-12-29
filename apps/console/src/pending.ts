import type { StoredEvent } from '@jarbas/protocol';
import { TERMINAL_STATUSES } from '@jarbas/protocol';

export interface PendingRequest {
  sessionId: string;
  id: string;
  tool: string;
  summary: string;
}

/** Open permission requests, derived purely from the event stream. */
export class PendingTracker {
  private readonly open = new Map<string, PendingRequest>();

  apply(e: StoredEvent): void {
    const ev = e.event;
    if (ev.type === 'permission_request') {
      this.open.set(`${e.sessionId}\u0000${ev.request.id}`, { sessionId: e.sessionId, id: ev.request.id, tool: ev.request.tool, summary: ev.request.summary });
    } else if (ev.type === 'permission_resolved') {
      this.open.delete(`${e.sessionId}\u0000${ev.requestId}`);
    } else if (ev.type === 'status' && TERMINAL_STATUSES.includes(ev.status)) {
      for (const [k, p] of this.open) if (p.sessionId === e.sessionId) this.open.delete(k);
    }
  }

  list(): PendingRequest[] {
    return [...this.open.values()];
  }

  forSession(sessionId: string): PendingRequest[] {
    return this.list().filter((p) => p.sessionId === sessionId);
  }
}

/**
 * What to tell the user about an open ask. Claude asks live in Claude's own terminal prompt (hook path):
 * only the user answers them, inside attach; approve/deny would not reach them.
 */
export function askHint(preset: string | undefined, shortId: string, requestId: string): string {
  if (preset === 'claude') return `  -> responda no attach (attach ${shortId}); só você aprova, no terminal do Claude`;
  return `  -> approve ${shortId} ${requestId}   |   deny ${shortId} ${requestId}`;
}

type ReplayFn = (sinceSeq: number) => Promise<{ events: StoredEvent[]; hasMore: boolean }>;

/**
 * Walk the replay log forward (following hasMore) and return the last `n` output events of one session.
 * `maxPages` bounds the work on a very long log.
 */
export async function collectSessionOutput(
  replay: ReplayFn,
  sessionId: string,
  n: number,
  opts: { startSeq?: number; maxPages?: number; onEvent?: (e: StoredEvent) => void } = {},
): Promise<StoredEvent[]> {
  const kept: StoredEvent[] = [];
  let since = opts.startSeq ?? 0;
  for (let page = 0; page < (opts.maxPages ?? 20); page++) {
    const { events, hasMore } = await replay(since);
    for (const e of events) {
      opts.onEvent?.(e);
      if (e.sessionId === sessionId && e.event.type === 'output') {
        kept.push(e);
        if (kept.length > n) kept.shift();
      }
    }
    const last = events.at(-1);
    if (!hasMore || !last) break;
    since = last.seq;
  }
  return kept;
}
