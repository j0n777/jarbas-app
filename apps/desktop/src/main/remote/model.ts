import { sanitize, sanitizeBlock } from '@jarbas/client';
import {
  MessagePage,
  type RemoteCard,
  type RemoteState,
  type ServerMessage,
  SessionInfo,
  Task,
  TERMINAL_STATUSES,
} from '@jarbas/protocol';
import { z } from 'zod';
import { RemoteBrainRequest, RemotePermission, brainRemoteCard, permissionRemoteCard } from './cards';

const AGENT_PRESETS: ReadonlySet<string> = new Set(['claude', 'codex', 'antigravity']);
type ChatMessage = MessagePage['messages'][number];
export type ModelEvent = 'card' | 'done';
export type List = 'messages' | 'tasks' | 'permissions' | 'requests';

/** The daemon's lists and pushes, kept as the phone's `RemoteState`. Terminal output never comes here. */
export class RemoteModel {
  readonly #sessions = new Map<string, SessionInfo>();
  #tasks: Task[] = [];
  readonly #permissions = new Map<string, RemotePermission>();
  readonly #brain = new Map<string, RemoteBrainRequest>();
  #chat: ChatMessage[] = [];
  #conversation: string | undefined;
  #busy = false;
  #notes: { id: string; from: 'jarbas'; text: string; at: number }[] = [];
  #noted = 0;
  risk = false;

  note(text: string, at: number): void {
    this.#notes = [...this.#notes, { id: `n${++this.#noted}`, from: 'jarbas' as const, text, at }].slice(-5);
  }

  clear(): void {
    this.#sessions.clear();
    this.#tasks = [];
    this.#permissions.clear();
    this.#brain.clear();
    this.#chat = [];
    this.#conversation = undefined;
    this.#busy = false;
    this.#notes = [];
    this.risk = false;
  }

  /** The answers of the list requests; a malformed one changes nothing. */
  setSessions(raw: unknown): void {
    const r = z.array(SessionInfo).safeParse(raw);
    if (!r.success) return;
    this.#sessions.clear();
    for (const s of r.data) if (s.role === 'worker') this.#sessions.set(s.id, s);
  }

  setTasks(raw: unknown): void {
    const r = z.array(Task).safeParse(raw);
    if (r.success) this.#tasks = r.data.filter((t) => t.archivedAt === null);
  }

  setPermissions(raw: unknown): void {
    const r = z.array(RemotePermission).safeParse(raw);
    if (!r.success) return;
    this.#permissions.clear();
    for (const c of r.data) this.#permissions.set(c.id, c);
  }

  setBrainRequests(raw: unknown): void {
    const r = z.array(RemoteBrainRequest).safeParse(raw);
    if (!r.success) return;
    this.#brain.clear();
    for (const b of r.data) this.#brain.set(b.id, b);
  }

  /** `list_messages`: only the open conversation reaches the phone. */
  setMessages(raw: unknown): void {
    const r = MessagePage.safeParse(raw);
    if (!r.success) return;
    this.#conversation = r.data.current?.id as string | undefined;
    this.#chat = r.data.messages.filter((m) => String(m.conversationId) === String(this.#conversation)).slice(-100);
  }

  /** Applies a push; says what is worth a notification, or that the conversation must be listed again. */
  onPush(m: ServerMessage): { event?: ModelEvent; relist?: List } {
    switch (m.type) {
      case 'session_update': {
        if (m.session.role !== 'worker') return {};
        const before = this.#sessions.get(m.session.id)?.status;
        this.#sessions.set(m.session.id, m.session);
        return before !== undefined && before !== 'done' && m.session.status === 'done' ? { event: 'done' } : {};
      }
      case 'permission_card': {
        const known = this.#permissions.has(m.card.id);
        this.#permissions.set(m.card.id, RemotePermission.parse(m.card));
        return { relist: 'permissions', ...(known ? {} : { event: 'card' as const }) };
      }
      case 'permission_card_resolved':
        this.#permissions.delete(m.requestId);
        return {};
      case 'brain_request': {
        const known = this.#brain.has(m.request.id);
        this.#brain.set(m.request.id, RemoteBrainRequest.parse(m.request));
        return { relist: 'requests', ...(known ? {} : { event: 'card' as const }) };
      }
      case 'brain_request_resolved':
        this.#brain.delete(m.requestId);
        return {};
      case 'brain_status':
        this.#busy = m.status === 'thinking';
        return {};
      case 'task_update':
        return { relist: 'tasks' };
      case 'conversation_update': {
        if (m.change.kind !== 'message') return { relist: 'messages' };
        const msg = m.change.message;
        if (this.#conversation === undefined) return { relist: 'messages' };
        if (String(msg.conversationId) === String(this.#conversation) && !this.#chat.some((c) => c.id === msg.id)) this.#chat = [...this.#chat, msg].slice(-100);
        return {};
      }
      default:
        return {};
    }
  }

  session(id: string): SessionInfo | undefined {
    return this.#sessions.get(id);
  }

  /** Best effort, the daemon decides: a live agent session with no card waiting (never a plain terminal). */
  canWrite(s: SessionInfo): boolean {
    if (!AGENT_PRESETS.has(s.preset)) return false;
    if (TERMINAL_STATUSES.includes(s.status)) return false;
    return ![...this.#permissions.values()].some((c) => c.sessionId === s.id);
  }

  cards(now: number): RemoteCard[] {
    return [
      ...[...this.#permissions.values()].map((c) => permissionRemoteCard(c, this.#sessions.get(c.sessionId)?.title)),
      ...[...this.#brain.values()].map((r) => brainRemoteCard(r)),
    ]
      .filter((c) => c.expiresAt === undefined || c.expiresAt > now)
      .slice(0, 100);
  }

  state(pcName: string, daemon: boolean, now: number): RemoteState {
    const live = (s: SessionInfo) => Number(!TERMINAL_STATUSES.includes(s.status));
    return {
      pc: { name: sanitize(pcName, 80), daemon, at: now },
      sessions: [...this.#sessions.values()]
        .sort((a, b) => live(b) - live(a) || b.updatedAt - a.updatedAt)
        .slice(0, 200)
        .map((s) => ({ id: s.id, title: sanitize(s.title, 200), agent: sanitize(s.preset, 40), status: s.status, updatedAt: s.updatedAt, canWrite: daemon && this.canWrite(s) })),
      tasks: [...this.#tasks]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 200)
        .map((t) => ({ id: String(t.id), title: sanitize(t.title, 300), status: t.status })),
      cards: daemon ? this.cards(now) : [],
      chat: [...this.#chat.map((m) => ({ id: String(m.id), from: m.role, text: sanitizeBlock(m.text).slice(0, 20_000), at: m.ts })), ...this.#notes].sort((a, b) => a.at - b.at).slice(-100),
      busy: this.#busy,
    };
  }
}
