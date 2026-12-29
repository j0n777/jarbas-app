import { sanitize } from '@jarbas/client';
import type { ServerMessage } from '@jarbas/protocol';

export interface NotifierOptions {
  /** Whether the app window has focus (then nothing is shown: the UI already tells). */
  isFocused(): boolean;
  /** Shows an OS notification (Electron `Notification` in the app). Plain text only. */
  show(title: string, body: string): void;
}

const MAX_TITLES = 500;
const BODY_MAX = 240;

/**
 * Turns daemon pushes into OS notifications while the window is not focused: a pending approval, a Jarbas
 * confirmation, a session that finished or failed. Agent-controlled text is sanitised and truncated.
 */
export function createNotifier(opts: NotifierOptions): (msg: ServerMessage) => void {
  const titles = new Map<string, string>();
  const name = (sessionId: string) => titles.get(sessionId) ?? `sessão ${sanitize(sessionId.slice(0, 8))}`;
  const body = (sessionId: string, text: string | undefined) => sanitize(text ? `${name(sessionId)}: ${text}` : name(sessionId), BODY_MAX);
  const show = (title: string, text: string) => {
    if (opts.isFocused()) return;
    try {
      opts.show(title, text);
    } catch {
      /* a failed notification must never break the bridge */
    }
  };

  return (msg) => {
    switch (msg.type) {
      case 'session_update': {
        titles.delete(msg.session.id);
        titles.set(msg.session.id, sanitize(msg.session.title, 80));
        if (titles.size > MAX_TITLES) titles.delete(titles.keys().next().value as string);
        return;
      }
      case 'brain_request':
        return show('Jarbas pede confirmação', sanitize(msg.request.summary, BODY_MAX));
      case 'memory_proposal':
        return show('Jarbas propõe uma memória', sanitize(msg.proposal.reason, BODY_MAX));
      case 'event': {
        const { sessionId, event } = msg.stored;
        if (event.type === 'permission_request') return show('Aprovação pendente', body(sessionId, event.request.summary));
        if (event.type === 'done') return show('Sessão concluída', body(sessionId, event.summary));
        if (event.type === 'error') return show('Erro na sessão', body(sessionId, event.message));
        return;
      }
      default:
    }
  };
}
