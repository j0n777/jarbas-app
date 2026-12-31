import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { type ClientMessage, type ConversationChange, type MessagePage, REMOTE_TEXT_MAX, type ServerMessage, type SessionInfo, type StoredEvent, TERMINAL_STATUSES } from '@jarbas/protocol';

/*
 * The `remote` capability (the phone, through the desktop's gateway). The gateway is not trusted: every limit of the phone
 * is checked here, in the daemon.
 */

/** The only messages a remote connection may send; everything else is 'forbidden'. */
export const REMOTE_ALLOWED: ReadonlySet<ClientMessage['type']> = new Set([
  'list_sessions',
  'list_projects',
  'health',
  'list_tasks',
  'create_task',
  'brain_say',
  'brain_stop',
  'list_permission_cards',
  'answer_permission_card',
  'list_brain_requests',
  'brain_confirm',
  'stop_session',
  'send_input',
  'list_messages',
]);

/** The only pushes a remote connection receives (never terminal output, memories, rules, keys, the vault or skills). */
export const REMOTE_PUSHES: ReadonlySet<ServerMessage['type']> = new Set([
  'session_update',
  'task_update',
  'brain_message',
  'brain_status',
  'brain_request',
  'brain_request_resolved',
  'permission_card',
  'permission_card_resolved',
  'conversation_update',
]);

export const REMOTE_MAX_CONNECTIONS = 4;
export const REMOTE_MESSAGE_BURST = 60;
export const REMOTE_MESSAGES_PER_SECOND = 10;

/** "confirmo 3", "sim", "autorizo" typed on the phone change nothing: this is the answer. */
export const REMOTE_BY_BUTTON = 'no celular, a resposta é pelo botão do pedido';
export const REMOTE_BAD_TEXT = 'mande uma linha de texto simples (sem começar com ! / # &)';
export const REMOTE_NOT_AGENT = 'pelo celular só dá para escrever numa sessão de agente aberta';
export const REMOTE_WAITING = 'essa sessão está esperando uma resposta: responda pelo cartão ou no PC';
export const REMOTE_TOO_LONG = 'texto longo demais';

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** The one remote credential: memory only (its digest), replaced by `open`, dead after `close`. */
export class RemoteCredential {
  #digest: Buffer | undefined;

  open(): string {
    const token = randomBytes(32).toString('base64url');
    this.#digest = sha256(token);
    return token;
  }

  close(): void {
    this.#digest = undefined;
  }

  matches(header: string | undefined): boolean {
    if (this.#digest === undefined || !header?.startsWith('Bearer ')) return false;
    return timingSafeEqual(sha256(header.slice('Bearer '.length)), this.#digest);
  }
}

const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u;

/**
 * A line the phone types into an agent's terminal. No control character (one line, no keys) and nothing the agents read as
 * a command of their own: `!` runs a shell line without any permission, `/` changes settings, `#` writes memory, `&`
 * starts a background task.
 */
export function remoteLine(text: string): string {
  const line = text.trim();
  if (line === '' || text.length > REMOTE_TEXT_MAX || UNPRINTABLE.test(text) || /^[!/#&！／＃＆]/.test(line)) throw new Error(REMOTE_BAD_TEXT);
  return line;
}

/** A message to the brain may have line breaks and tabs, nothing else. */
export function remoteSpeech(text: string): void {
  if (text.length > REMOTE_TEXT_MAX) throw new Error(REMOTE_TOO_LONG);
  if (UNPRINTABLE.test(text.replace(/[\r\n\t]/g, ' '))) throw new Error(REMOTE_BAD_TEXT);
}

/** The agents whose permission prompts the daemon hears about. A shell and agents with silent prompts are not typed into. */
const INPUT_PRESETS: ReadonlySet<string> = new Set(['claude', 'codex', 'antigravity']);
export const remoteMayType = (s: SessionInfo | undefined): boolean =>
  s !== undefined && s.role !== 'brain' && INPUT_PRESETS.has(s.preset) && !TERMINAL_STATUSES.includes(s.status);

/** Tools that put a choice on the agent's screen: once released, typed text would pick an option. */
const CHOICE_TOOL = /^(AskUserQuestion|ExitPlanMode|ask_user|ask_question|request_user_input)$/i;

/** The sessions with a choice on screen, read from the event log: open from the request until the tool ran or was refused. */
export class OpenChoices {
  #open = new Map<string, string>();

  note({ sessionId, event }: StoredEvent): void {
    if (event.type === 'permission_request' && CHOICE_TOOL.test(event.request.tool)) this.#open.set(sessionId, event.request.id);
    else if (event.type === 'tool_use' && CHOICE_TOOL.test(event.tool)) this.#open.delete(sessionId);
    else if (event.type === 'permission_resolved' && event.decision.behavior === 'deny' && this.#open.get(sessionId) === event.requestId) this.#open.delete(sessionId);
  }

  has(sessionId: string): boolean {
    return this.#open.has(sessionId);
  }

  forget(sessionId: string): void {
    this.#open.delete(sessionId);
  }
}

/** A session without the request it was started with (it may be the summary of a conversation of another tool). */
export function remoteSession({ initialPrompt: _initialPrompt, ...session }: SessionInfo): SessionInfo {
  return session;
}

/** A push as the phone gets it; undefined: not at all. */
export function remotePush(msg: ServerMessage): ServerMessage | undefined {
  if (!REMOTE_PUSHES.has(msg.type)) return undefined;
  if (msg.type === 'session_update') return { ...msg, session: remoteSession(msg.session) };
  if (msg.type === 'conversation_update' && msg.change.kind === 'rotated') {
    const change: ConversationChange = { kind: 'rotated', closed: { ...msg.change.closed, summary: null } };
    return { ...msg, change };
  }
  return msg;
}

/** The open conversation only. */
export function remoteMessages(page: MessagePage): MessagePage {
  const current = page.current;
  const messages = page.messages.filter((m) => m.conversationId === current?.id);
  return {
    messages,
    conversations: current ? [current] : [],
    current,
    hasMore: page.hasMore && messages.length > 0 && messages.length === page.messages.length,
  };
}
