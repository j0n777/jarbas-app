export { type AuraClass, auraClass, auraVisible } from '../../shared/aura-ipc';

/**
 * Plan 3E: the focus policy of the session windows (spec §2) and what the aura shows, as pure functions over events.
 * The WindowManager owns the list and applies the actions; nothing here touches Electron.
 */

/** A session window idle (no output, no status change) this long is minimized. */
export const IDLE_MINIMIZE_MS = 10 * 60_000;

export interface SessionWin {
  sessionId: string;
  minimized: boolean;
  /** Last output/status/open/restore/front of this session (wall clock ms). */
  lastActivityAt: number;
  /** Closed by the user with "Só fechar a janela": no window until a confirmation or a voice target asks for it. */
  dismissed: boolean;
}

export type PolicyEvent =
  /** A brain_request with this sessionId: the window comes to the front and flashes in the taskbar. */
  | { type: 'confirmation'; sessionId: string; at: number }
  /** A spoken utterance named this session: the window comes to the front. Both restart the idle clock from `at`. */
  | { type: 'voice_target'; sessionId: string; at: number }
  | { type: 'activity'; sessionId: string; at: number }
  | { type: 'tick'; now: number }
  | { type: 'minimized'; sessionId: string }
  /** Restored by the user (or by a front action): the idle clock starts again from `at`. */
  | { type: 'restored'; sessionId: string; at: number }
  | { type: 'dismissed'; sessionId: string }
  | { type: 'opened'; sessionId: string; at: number };

export type PolicyAction = { kind: 'front'; sessionId: string; flash: boolean } | { kind: 'minimize'; sessionId: string };

const patch = (wins: readonly SessionWin[], sessionId: string, p: Partial<SessionWin>): SessionWin[] => wins.map((w) => (w.sessionId === sessionId ? { ...w, ...p } : w));

export function applyPolicy(wins: readonly SessionWin[], ev: PolicyEvent): { wins: SessionWin[]; actions: PolicyAction[] } {
  switch (ev.type) {
    case 'confirmation':
    case 'voice_target': {
      if (!wins.some((w) => w.sessionId === ev.sessionId)) return { wins: [...wins], actions: [] };
      return {
        wins: patch(wins, ev.sessionId, { minimized: false, dismissed: false, lastActivityAt: ev.at }),
        actions: [{ kind: 'front', sessionId: ev.sessionId, flash: ev.type === 'confirmation' }],
      };
    }
    case 'activity':
      return { wins: patch(wins, ev.sessionId, { lastActivityAt: ev.at }), actions: [] };
    case 'tick': {
      const idle = wins.filter((w) => !w.minimized && !w.dismissed && ev.now - w.lastActivityAt >= IDLE_MINIMIZE_MS);
      let next: SessionWin[] = [...wins];
      for (const w of idle) next = patch(next, w.sessionId, { minimized: true });
      return { wins: next, actions: idle.map((w) => ({ kind: 'minimize', sessionId: w.sessionId })) };
    }
    case 'minimized':
      return { wins: patch(wins, ev.sessionId, { minimized: true }), actions: [] };
    case 'restored':
      return { wins: patch(wins, ev.sessionId, { minimized: false, lastActivityAt: ev.at }), actions: [] };
    case 'dismissed':
      return { wins: patch(wins, ev.sessionId, { dismissed: true }), actions: [] };
    case 'opened': {
      const fresh: SessionWin = { sessionId: ev.sessionId, minimized: false, lastActivityAt: ev.at, dismissed: false };
      return { wins: wins.some((w) => w.sessionId === ev.sessionId) ? wins.map((w) => (w.sessionId === ev.sessionId ? fresh : w)) : [...wins, fresh], actions: [] };
    }
  }
}

/** Accents and case dropped; every run of non-alphanumerics becomes one space (so words can be matched whole). */
const fold = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const TITLE_MIN = 3;

/**
 * Sessions a spoken text names by title, as whole words (≥ 3 characters after folding; accents, case and punctuation
 * ignored), the longest title first. "API" never matches "terapia".
 */
export function voiceTargets(text: string, sessions: readonly { id: string; title: string }[]): string[] {
  const hay = ` ${fold(text)} `;
  return sessions
    .map((s) => ({ id: s.id, needle: fold(s.title) }))
    .filter((s) => s.needle.length >= TITLE_MIN && hay.includes(` ${s.needle} `))
    .sort((a, b) => b.needle.length - a.needle.length)
    .map((s) => s.id);
}
