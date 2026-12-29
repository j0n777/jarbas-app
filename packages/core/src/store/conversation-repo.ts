import { randomUUID } from 'node:crypto';
import {
  type ConversationEndReason,
  type ConversationInfo,
  type ConversationMessage,
  MESSAGE_TEXT_MAX,
  type MessagePage,
  type MessageRole,
  SUMMARY_MAX,
} from '@jarbas/protocol';
import { redact } from '../redact';
import { safeCut, stripControl } from '../text';
import { ftsQuery } from './fts';
import type { Store } from './store';

interface ConvRow {
  id: string;
  started_at: number;
  ended_at: number | null;
  end_reason: string | null;
  summary: string | null;
}
interface MsgRow {
  id: number;
  conversation_id: string;
  ts: number;
  role: string;
  text: string;
}

const CONV = 'id, started_at, ended_at, end_reason, summary';
const MSG = 'id, conversation_id, ts, role, text';
const PAGE_MAX = 100;
const OPEN_ORDER = 'ORDER BY started_at DESC, rowid DESC LIMIT 1';
/** A count bound for SQL LIMIT: a whole number in [min, max]. SQLite reads LIMIT -1 as "no limit" and refuses NaN and fractions. */
const count = (n: number, min: number, max = Number.MAX_SAFE_INTEGER): number => (Number.isNaN(n) ? min : Math.max(min, Math.min(max, Math.floor(n))));

const toInfo = (r: ConvRow): ConversationInfo => ({
  id: r.id,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  endReason: r.end_reason as ConversationEndReason | null,
  summary: r.summary,
});
const toMessage = (r: MsgRow): ConversationMessage => ({ id: r.id, conversationId: r.conversation_id, ts: r.ts, role: r.role as MessageRole, text: r.text });

/** What is stored for a message: control characters out, secrets redacted, at most MESSAGE_TEXT_MAX characters. */
export function cleanMessageText(text: string): string {
  return safeCut(redact(stripControl(text)), MESSAGE_TEXT_MAX);
}

/** A closing summary as stored: like a message, trimmed, at most SUMMARY_MAX; nothing left → null. */
export function cleanSummary(text: string | undefined): string | null {
  if (text === undefined) return null;
  const s = safeCut(redact(stripControl(text)).trim(), SUMMARY_MAX);
  return s.length > 0 ? s : null;
}

export interface SearchQuery {
  /** Absent only together with `taskId`: lists that task's conversations instead of searching. */
  query?: string;
  limit: number;
  /** Epoch ms, inclusive. */
  since?: number;
  /** Epoch ms, exclusive. */
  until?: number;
  /** Only messages recorded with this task in focus (focar_tarefa). */
  taskId?: number;
}
export interface SearchHit {
  message: ConversationMessage;
  conversation: ConversationInfo;
}
export interface SearchHitWithContext {
  conversation: ConversationInfo;
  hit: ConversationMessage;
  /** The hit and up to `around` messages before and after it, same conversation, oldest first. */
  context: ConversationMessage[];
}

export interface ConversationRepoOptions {
  now?: () => number;
  newId?: () => string;
}

/**
 * The conversation history (spec 3M §2): at most one open conversation, messages with a full-text index (accent
 * and case insensitive). The open conversation also keeps the brain provider's conversation id (`--resume`), so
 * closing a conversation is what stops it from ever being resumed.
 */
export class ConversationRepo {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(
    private readonly store: Store,
    opts: ConversationRepoOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? randomUUID;
  }

  private get db() {
    return this.store.db;
  }

  current(): ConversationInfo | undefined {
    const r = this.db.prepare(`SELECT ${CONV} FROM conversations WHERE ended_at IS NULL ${OPEN_ORDER}`).get() as unknown as ConvRow | undefined;
    return r ? toInfo(r) : undefined;
  }

  get(id: string): ConversationInfo | undefined {
    const r = this.db.prepare(`SELECT ${CONV} FROM conversations WHERE id = ?`).get(id) as unknown as ConvRow | undefined;
    return r ? toInfo(r) : undefined;
  }

  lastClosed(): ConversationInfo | undefined {
    const r = this.db
      .prepare(`SELECT ${CONV} FROM conversations WHERE ended_at IS NOT NULL ORDER BY ended_at DESC, rowid DESC LIMIT 1`)
      .get() as unknown as ConvRow | undefined;
    return r ? toInfo(r) : undefined;
  }

  ensureOpen(): ConversationInfo {
    const open = this.current();
    if (open) return open;
    const id = this.newId();
    this.db.prepare('INSERT INTO conversations (id, started_at) VALUES (?, ?)').run(id, this.now());
    return this.get(id)!;
  }

  /**
   * Stores a message. With a task in focus (focar_tarefa) the message carries it (`task_id`, decimal text) and the
   * task's last activity moves (spec 3M §3.2 "o que falamos sobre a tarefa X", and the 7-day stale rule).
   */
  addMessage(conversationId: string, role: MessageRole, text: string): ConversationMessage {
    const row = this.store.transaction(() => {
      const row = this.db
        .prepare(
          'INSERT INTO messages (conversation_id, ts, role, text, task_id) ' +
            'VALUES (?, ?, ?, ?, (SELECT CAST(focus_task_id AS TEXT) FROM conversations WHERE id = ?)) ' +
            `RETURNING ${MSG}, task_id`,
        )
        .get(conversationId, this.now(), role, cleanMessageText(text), conversationId) as unknown as MsgRow & { task_id: string | null };
      if (row.task_id !== null) this.db.prepare('UPDATE tasks SET last_activity_at = ? WHERE id = ?').run(row.ts, Number(row.task_id));
      return row;
    });
    return toMessage(row);
  }

  messageCount(conversationId: string): number {
    const r = this.db.prepare('SELECT count(*) AS n FROM messages WHERE conversation_id = ?').get(conversationId) as unknown as { n: number };
    return Number(r.n);
  }

  /** The newest `n` messages of a conversation (oldest first), optionally only those before message id `beforeId`. */
  lastMessages(conversationId: string, n: number, opts: { beforeId?: number } = {}): ConversationMessage[] {
    const rows = this.db
      .prepare(`SELECT ${MSG} FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?`)
      .all(conversationId, opts.beforeId ?? Number.MAX_SAFE_INTEGER, count(n, 0)) as unknown as MsgRow[];
    return rows.reverse().map(toMessage);
  }

  /** Closes an open conversation (idempotent: an already closed one is left as it is). */
  close(id: string, reason: ConversationEndReason, summary?: string): ConversationInfo | undefined {
    this.db
      .prepare('UPDATE conversations SET ended_at = ?, end_reason = ?, summary = ? WHERE id = ? AND ended_at IS NULL')
      .run(this.now(), reason, cleanSummary(summary), id);
    return this.get(id);
  }

  /** The provider conversation id of the open conversation (what the brain resumes), if any. */
  brainSession(): string | undefined {
    const r = this.db.prepare(`SELECT brain_session_id AS s FROM conversations WHERE ended_at IS NULL ${OPEN_ORDER}`).get() as unknown as
      | { s: string | null }
      | undefined;
    return r?.s ?? undefined;
  }

  /** Records the provider conversation id on the open conversation; false when none is open. */
  setBrainSession(sessionId: string): boolean {
    const open = this.current();
    if (!open) return false;
    this.db.prepare('UPDATE conversations SET brain_session_id = ? WHERE id = ?').run(sessionId, open.id);
    return true;
  }

  clearBrainSession(): void {
    const open = this.current();
    // the next provider conversation starts with an empty context: a known size goes to 0 (an unknown one stays unknown)
    if (open) this.db.prepare('UPDATE conversations SET brain_session_id = NULL, context_tokens = MIN(context_tokens, 0) WHERE id = ?').run(open.id);
  }

  /** Plan 2B kept the id in `kv` (`brain:session`): it becomes the open conversation's (an id already set wins). */
  adoptBrainSession(sessionId: string): void {
    const open = this.ensureOpen();
    this.db.prepare('UPDATE conversations SET brain_session_id = ? WHERE id = ? AND brain_session_id IS NULL').run(sessionId, open.id);
  }

  contextTokens(id: string): number | undefined {
    const r = this.db.prepare('SELECT context_tokens AS t FROM conversations WHERE id = ?').get(id) as unknown as { t: number | null } | undefined;
    return r?.t ?? undefined;
  }

  /**
   * ASI06 provenance: the brain got untrusted content back from `read_session` or `buscar_conversas` in this
   * conversation. The server also sets it when the opening pack carries untrusted text.
   */
  markUntrustedRead(id: string): void {
    this.db.prepare('UPDATE conversations SET read_untrusted = 1 WHERE id = ?').run(id);
  }

  readUntrusted(id: string): boolean {
    const r = this.db.prepare('SELECT read_untrusted AS f FROM conversations WHERE id = ?').get(id) as unknown as { f: number } | undefined;
    return r !== undefined && r.f !== 0;
  }

  /** focar_tarefa: the task the next messages of this conversation are recorded with (null: none). */
  setFocus(conversationId: string, taskId: number | null): void {
    this.db.prepare('UPDATE conversations SET focus_task_id = ? WHERE id = ?').run(taskId, conversationId);
  }

  focus(conversationId: string): number | undefined {
    const r = this.db.prepare('SELECT focus_task_id AS f FROM conversations WHERE id = ?').get(conversationId) as unknown as
      | { f: number | null }
      | undefined;
    return r?.f ?? undefined;
  }

  /** The task a stored message was recorded with, if any. */
  messageTask(messageId: number): number | undefined {
    const r = this.db.prepare('SELECT task_id AS t FROM messages WHERE id = ?').get(messageId) as unknown as { t: string | null } | undefined;
    return r === undefined || r.t === null ? undefined : Number(r.t);
  }

  setContextTokens(id: string, tokens: number): void {
    this.db.prepare('UPDATE conversations SET context_tokens = ? WHERE id = ?').run(Math.max(0, Math.round(tokens)), id);
  }

  /** The newest `limit` (≤ 100) messages before message id `before`, oldest first, with their conversations. */
  page(opts: { before?: number; limit: number }): MessagePage {
    const limit = count(opts.limit, 1, PAGE_MAX);
    const rows = (
      opts.before === undefined
        ? this.db.prepare(`SELECT ${MSG} FROM messages ORDER BY id DESC LIMIT ?`).all(limit + 1)
        : this.db.prepare(`SELECT ${MSG} FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?`).all(opts.before, limit + 1)
    ) as unknown as MsgRow[];
    const hasMore = rows.length > limit;
    const messages = rows.slice(0, limit).reverse().map(toMessage);
    const conversations = [...new Set(messages.map((m) => m.conversationId))]
      .map((id) => this.get(id))
      .filter((c): c is ConversationInfo => c !== undefined);
    return { messages, conversations, current: this.current() ?? null, hasMore };
  }

  /** Literal full-text search (ftsQuery), best matches first (bm25); with `taskId`, only that task's messages. */
  search(q: SearchQuery): SearchHit[] {
    if (q.query === undefined) return q.taskId === undefined ? [] : this.taskHits(q, q.taskId);
    const match = ftsQuery(q.query);
    if (match === undefined) return [];
    const params: (string | number)[] = [match, q.since ?? 0, q.until ?? Number.MAX_SAFE_INTEGER];
    // messages.task_id holds the focused task's id as decimal text
    if (q.taskId !== undefined) params.push(String(Math.floor(q.taskId)));
    const rows = this.db
      .prepare(
        `SELECT m.id, m.conversation_id, m.ts, m.role, m.text FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid ` +
          `WHERE messages_fts MATCH ? AND m.ts >= ? AND m.ts < ? ${q.taskId !== undefined ? 'AND m.task_id = ? ' : ''}` +
          'ORDER BY bm25(messages_fts), m.id DESC LIMIT ?',
      )
      .all(...params, count(q.limit, 1)) as unknown as MsgRow[];
    return this.hits(rows);
  }

  /** One hit per conversation that has messages of the task (its latest one), newest first. */
  private taskHits(q: SearchQuery, taskId: number): SearchHit[] {
    const rows = this.db
      .prepare(
        `SELECT ${MSG} FROM messages WHERE id IN ` +
          '(SELECT max(id) FROM messages WHERE task_id = ? AND ts >= ? AND ts < ? GROUP BY conversation_id) ORDER BY id DESC LIMIT ?',
      )
      .all(String(Math.floor(taskId)), q.since ?? 0, q.until ?? Number.MAX_SAFE_INTEGER, count(q.limit, 1)) as unknown as MsgRow[];
    return this.hits(rows);
  }

  private hits(rows: MsgRow[]): SearchHit[] {
    return rows.map(toMessage).flatMap((message) => {
      const conversation = this.get(message.conversationId);
      return conversation ? [{ message, conversation }] : [];
    });
  }

  /** Like search, each hit with up to `around` neighbours before and after it in its conversation. */
  searchWithContext(q: SearchQuery & { around: number }): SearchHitWithContext[] {
    const around = count(q.around, 0, PAGE_MAX);
    return this.search(q).map(({ message, conversation }) => {
      const before = (
        this.db
          .prepare(`SELECT ${MSG} FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?`)
          .all(message.conversationId, message.id, around) as unknown as MsgRow[]
      ).reverse();
      const after = this.db
        .prepare(`SELECT ${MSG} FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id LIMIT ?`)
        .all(message.conversationId, message.id, around) as unknown as MsgRow[];
      return { conversation, hit: message, context: [...before.map(toMessage), message, ...after.map(toMessage)] };
    });
  }

  /** Real deletion: the conversation, its messages and their index entries. Undefined when the id is unknown. */
  deleteConversation(id: string): { messages: number } | undefined {
    const r = this.store.transaction(() => {
      if (!this.get(id)) return undefined;
      const { changes } = this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
      this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
      return { messages: Number(changes) };
    });
    if (r) this.compact();
    return r;
  }

  deleteAll(): { conversations: number; messages: number } {
    const r = this.store.transaction(() => {
      const messages = Number(this.db.prepare('DELETE FROM messages').run().changes);
      const conversations = Number(this.db.prepare('DELETE FROM conversations').run().changes);
      return { conversations, messages };
    });
    this.compact();
    return r;
  }

  /** After a deletion: merge the index segments (drops deleted terms) and fold the WAL back (best effort). */
  private compact(): void {
    try {
      this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('optimize')");
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // another reader may hold the WAL; the pages are already overwritten (secure_delete)
    }
  }
}
