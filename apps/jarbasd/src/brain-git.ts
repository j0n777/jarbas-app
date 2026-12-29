import type { BrainGitPort } from '@jarbas/brain';
import type { AuditActor } from '@jarbas/core';
import type { ServerMessage, SessionInfo } from '@jarbas/protocol';
import type { BrainViewResult } from './git-review';

/*
 * What the brain may do with a session's changes: read them (filtered: nothing the secret rules hide is in the answer) and PROPOSE a
 * commit message, which is only pushed to the main window to fill the box of the Mudanças panel. There is no commit, push or pull
 * request here: those are clicks of the user in that window (git-review.ts). The audit records ids, counts and sizes only — never a
 * file name, a diff or a message.
 */
export interface BrainGitPortOptions {
  review: { brainView(sessionId: string, file?: string): Promise<BrainViewResult> };
  sessions: { get(id: string): SessionInfo | undefined };
  /** `git_proposal` is a control-only push (isControlOnlyPush); the desktop's main process hands it to the main window alone. */
  broadcast(msg: ServerMessage): void;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
}

export function createBrainGitPort(o: BrainGitPortOptions): BrainGitPort {
  return {
    view: async ({ sessionId, arquivo }) => {
      const r = await o.review.brainView(sessionId, arquivo);
      o.audit('brain', 'brain_git_view', { sessionId, ok: r.ok, diff: arquivo !== undefined });
      return r;
    },
    propose: async ({ sessionId, mensagem }) => {
      if (!o.sessions.get(sessionId)) return { ok: false, reason: 'a sessão não existe mais' };
      o.broadcast({ type: 'git_proposal', sessionId, message: mensagem });
      o.audit('brain', 'brain_git_propose', { sessionId, chars: mensagem.length });
      return { ok: true };
    },
  };
}
