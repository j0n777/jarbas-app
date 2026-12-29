import { type BrainTask, buildOpeningPack, CLOSING_TURN_TEXT, contextWindowForModel, DEFAULT_CONTEXT_WINDOW, PACK_MESSAGES } from '@jarbas/brain';
import { type AuditActor, type ConversationRepo, lastDailyBoundary, type MemoryRepo } from '@jarbas/core';
import { type BrainSayOrigin, type ConversationChange, type ConversationEndReason, type ConversationMessage, PACK_TASKS, type ServerMessage } from '@jarbas/protocol';

/** What the conversation layer needs from the brain host (BrainHost satisfies it). */
export interface ConversationHost {
  /** `origin`: the channel the text came through (the host puts the channel marker first); absent = typed. */
  say(text: string, origin?: BrainSayOrigin, opts?: { risky?: boolean }): Promise<void>;
  closeConversation(text: string, timeoutMs: number): Promise<string | undefined>;
  forget(): Promise<void>;
  /**
   * True only while the closing turn itself runs (BrainHost.inClosingTurn). Without it, every brain text during a
   * rotation is ignored; with it, answers still owed to earlier turns (relayed while the closing turn waits for them)
   * are recorded in the conversation being closed.
   */
  inClosingTurn?(): boolean;
}

export interface ConversationServiceOptions {
  conversations: ConversationRepo;
  memories: MemoryRepo;
  /** The brain host; throws (the PT-BR reason) when the brain is unavailable. */
  host(): ConversationHost;
  /** Short notices for the brain about the user's memory decisions (MemoryService.drainNotices). */
  drainNotices(): string[];
  broadcast(msg: ServerMessage): void;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  log(msg: string, extra?: Record<string, unknown>): void;
  now?: () => number;
  /** Tokens of the brain's context window; overrides the one derived from the model the brain reports (default 200 000). */
  contextWindow?: number;
  /** The window of the model the brain reports (the daemon knows when an endpoint's unknown model is small). Default: the table in @jarbas/brain. */
  contextWindowFor?(model: string | undefined): number;
  /** True for a small local brain (compact profile): the pack's previous conversation then carries only the user's messages. Its own old answers ("a tela foi aberta") made it answer "feito" without calling the tool. */
  userOnlyPrevious?(): boolean;
  /** Closing-turn deadline (default 90 s). */
  closingTimeoutMs?: number;
  /** Open tasks for the opening pack (TaskService.openForPack), most recent activity first. */
  openTasks?(): BrainTask[];
  /** A message was recorded with this task in focus (its last activity moved): TaskService.activity. */
  taskActivity?(taskId: number): void;
  /** The vault map for the opening pack (VaultService.mapText): untrusted, taints the turn that delivers it. Absent or undefined: none. */
  vaultMap?(): string | undefined;
}

export const ROTATE_AT_CONTEXT = 0.5;
export const ROTATE_AT_MESSAGES = 150;
export const CLOSING_TIMEOUT_MS = 90_000;
export const ROTATING_NOTICE = 'organizando a memória…';
const QUICK_NOTICE = 'resposta rápida do roteador';
const QUICK_NOTICES_KEPT = 5;
const QUICK_PART_MAX = 400;
const NOTICE_MAX = 1000;

/** One line, no brackets (a notice must not be able to forge another `[sistema Jarbas: ...]`), cut. */
const quoteForNotice = (t: string): string => t.replace(/\s+/g, ' ').replace(/\[/g, '(').replace(/\]/g, ')').replace(/"/g, "'").trim().slice(0, QUICK_PART_MAX);

/**
 * The conversation layer (spec 3M §2): records what the user says and the brain's final answers, rotates the
 * conversation (04:00, a full context, too many messages, or the user) with a closing turn whose answer becomes the
 * summary, and builds the opening pack of each new brain conversation. Everything that touches the conversation is
 * serialized, so a message sent during a rotation waits for it (at most the closing-turn deadline).
 */
export class ConversationService {
  readonly #o: ConversationServiceOptions;
  #chain: Promise<unknown> = Promise.resolve();
  /** Window of the model the brain last reported (not persisted: before the first usage after a restart the default, earlier-rotating, applies). */
  #modelWindow: number | undefined;
  #rotating = false;
  /** The host running the closing turn (while #rotating). */
  #closingHost: ConversationHost | undefined;
  /** Id of the user message being handed to the brain (excluded from the opening pack). */
  #delivering: number | undefined;
  /** Notices drained but not yet delivered (a failed delivery keeps them for the next message). */
  #notices: string[] = [];

  constructor(o: ConversationServiceOptions) {
    this.#o = o;
  }

  /** brain_say: rotates first when due, records the user's message, then hands it to the brain. */
  say(text: string, origin?: BrainSayOrigin, opts?: { risky?: boolean }): Promise<null> {
    return this.#lock(async () => {
      const host = this.#o.host(); // unavailable → throws before anything is recorded
      const due = this.rotationDue();
      if (due) await this.#rotate(due, 'system', host);
      const conv = this.#o.conversations.ensureOpen();
      const message = this.#record(conv.id, 'user', text);
      this.#delivering = message.id;
      this.#notices.push(...this.#o.drainNotices());
      const notices = this.#notices.splice(0);
      const payload = notices.length > 0 ? `${notices.map((n) => `[sistema Jarbas: ${n}]`).join('\n')}\n${text}` : text;
      try {
        await host.say(payload, origin, opts);
      } catch (err) {
        // not delivered: the notices go with the next message (a duplicate is harmless, a lost approval is not)
        this.#notices.unshift(...notices);
        throw err;
      }
      return null;
    });
  }

  /**
   * A request the router answered with the quick model: rotates first when due, records the user's message and the answer
   * (`Jarbas`), broadcasts the answer as a final brain message (the voice speaks it like any other) and keeps a notice for the NEXT
   * message to the brain, so the main brain sees the exchange. The brain is not called.
   * The answer is stored as a normal `Jarbas` message: the message schema has no meta field and a column would need a migration. What marks it
   * as the quick model's is the notice above (QUICK_NOTICE), which the brain sees in its own context (so its closing summary can tell);
   * the opening pack of a later conversation shows the stored line without that label.
   */
  sayQuick(text: string, answer: string, origin?: BrainSayOrigin): Promise<null> {
    void origin;
    return this.#lock(async () => {
      const due = this.rotationDue();
      if (due) await this.#rotate(due, 'system', this.#hostOrUndefined());
      const conv = this.#o.conversations.ensureOpen();
      // the stored (redacted) texts feed the notice, never the raw ones
      const said = this.#record(conv.id, 'user', text);
      const reply = this.#record(conv.id, 'jarbas', answer);
      this.#o.broadcast({ type: 'brain_message', text: answer, final: true });
      this.#notices.push(`${QUICK_NOTICE}. Pedido: "${quoteForNotice(said.text)}" Resposta: "${quoteForNotice(reply.text)}"`);
      // only the latest few quick exchanges are worth carrying (the brain does not need a long tail of them)
      const quick = this.#notices.filter((n) => n.startsWith(QUICK_NOTICE));
      for (const old of quick.slice(0, Math.max(0, quick.length - QUICK_NOTICES_KEPT))) this.#notices.splice(this.#notices.indexOf(old), 1);
      return null;
    });
  }

  /** A short system line for the brain's next turn (the router's action hint). The caller passes codes only. */
  addNotice(line: string): void {
    this.#notices.push(line.replace(/\s+/g, ' ').slice(0, NOTICE_MAX));
  }

  /** A final answer of the brain (or a notify_user): recorded in the open conversation; ignored during the closing turn. */
  recordJarbas(text: string): void {
    if (this.#rotating && (this.#closingHost?.inClosingTurn?.() ?? true)) return;
    const conv = this.#o.conversations.ensureOpen();
    this.#record(conv.id, 'jarbas', text);
  }

  /** Stores and pushes a message; with a task in focus, that task's activity moved (reported). */
  #record(conversationId: string, role: 'user' | 'jarbas', text: string): ConversationMessage {
    const message = this.#o.conversations.addMessage(conversationId, role, text);
    this.#push({ kind: 'message', message });
    const focus = this.#o.taskActivity ? this.#o.conversations.focus(conversationId) : undefined;
    if (focus !== undefined) {
      try {
        this.#o.taskActivity!(focus);
      } catch (err) {
        this.#o.log('task activity push failed', { error: err instanceof Error ? err.message : String(err) });
      }
    }
    return message;
  }

  /** Context size after a turn (from the provider's usage); ignored during the closing turn. */
  onUsage(contextTokens: number, model?: string): void {
    if (this.#rotating) return;
    if (model !== undefined) this.#modelWindow = this.#o.contextWindowFor ? this.#o.contextWindowFor(model) : contextWindowForModel(model);
    const conv = this.#o.conversations.current();
    if (conv) this.#o.conversations.setContextTokens(conv.id, contextTokens);
  }

  /** Window used for the rotation threshold: explicit option, else the reported model's, else the default. */
  contextWindow(): number {
    return this.#o.contextWindow ?? this.#modelWindow ?? DEFAULT_CONTEXT_WINDOW;
  }

  /** Which trigger, if any, makes the open conversation due for a clean restart (never an empty one). */
  rotationDue(): ConversationEndReason | undefined {
    const repo = this.#o.conversations;
    const conv = repo.current();
    if (!conv) return undefined;
    const count = repo.messageCount(conv.id);
    if (count === 0) return undefined;
    if (conv.startedAt < lastDailyBoundary(this.#now())) return 'daily';
    const tokens = repo.contextTokens(conv.id);
    if (tokens !== undefined) return tokens / this.contextWindow() >= ROTATE_AT_CONTEXT ? 'context' : undefined;
    return count >= ROTATE_AT_MESSAGES ? 'message_count' : undefined;
  }

  /** "Nova conversa" / brain_reset: closing turn, then the next message opens a new conversation. */
  newConversation(actor: AuditActor): Promise<void> {
    return this.#lock(() => this.#rotate('manual', actor, this.#hostOrUndefined()));
  }

  /**
   * Real deletion of one conversation. The brain is stopped and its provider conversation forgotten (the open
   * conversation's brain_session_id is cleared) even for a closed one: the live context may hold its summary or
   * messages through the opening pack, so the next start is fresh, with a pack rebuilt without it.
   */
  deleteConversation(id: string): Promise<{ messages: number }> {
    return this.#lock(async () => {
      const open = this.#o.conversations.current()?.id === id;
      if (open) await this.#hostOrUndefined()?.forget();
      const r = this.#o.conversations.deleteConversation(id);
      if (!r) throw new Error('conversa não encontrada');
      if (!open) await this.#forget(this.#hostOrUndefined());
      this.#o.audit('user', 'conversation_deleted', { messages: r.messages });
      this.#push({ kind: 'deleted', conversationId: id });
      return r;
    });
  }

  deleteAll(): Promise<{ conversations: number; messages: number }> {
    return this.#lock(async () => {
      await this.#hostOrUndefined()?.forget();
      const r = this.#o.conversations.deleteAll();
      this.#o.audit('user', 'history_deleted', r);
      this.#push({ kind: 'cleared' });
      return r;
    });
  }

  /**
   * The opening pack of a fresh brain conversation (spec §1): the approved memories, the last closed conversation's
   * summary and the last messages — of the open conversation when it already has some (a brain restarted inside it),
   * else of the last closed one — and the open tasks. Undefined when there is nothing to carry.
   */
  buildPack(): string | undefined {
    return this.openingPack()?.text;
  }

  /**
   * The opening pack and whether it carries untrusted content — a previous conversation or open tasks (written by the
   * brain and sessions) — which taints the turn that delivers it (spec §4.3; carried from 3M-1). `taintedTasks`: it
   * carries a task the brain wrote into during a tainted turn (Task.taintedWrite): the caller then marks the whole
   * conversation, so that text cannot be laundered into a clean proposal by a later turn (ASI06).
   */
  openingPack(): { text: string; untrusted: boolean; taintedTasks: boolean } | undefined {
    const repo = this.#o.conversations;
    const memories = this.#o.memories.active();
    const cur = repo.current();
    const closed = repo.lastClosed();
    let messages = cur ? repo.lastMessages(cur.id, PACK_MESSAGES, this.#delivering !== undefined ? { beforeId: this.#delivering } : {}) : [];
    if (messages.length === 0 && closed) messages = repo.lastMessages(closed.id, PACK_MESSAGES);
    if (this.#o.userOnlyPrevious?.()) messages = messages.filter((m) => m.role === 'user');
    const summary = closed?.summary ?? null;
    const tasks = this.#o.openTasks?.() ?? [];
    let vaultMap: string | undefined;
    try {
      vaultMap = this.#o.vaultMap?.();
    } catch {
      vaultMap = undefined;
    }
    if (vaultMap !== undefined && vaultMap.trim() === '') vaultMap = undefined;
    if (memories.length === 0 && messages.length === 0 && summary === null && tasks.length === 0 && vaultMap === undefined) return undefined;
    const text = buildOpeningPack({
      memories,
      usage: this.#o.memories.usage(),
      previous: { summary, messages },
      tasks,
      ...(vaultMap !== undefined ? { vaultMap } : {}),
      now: this.#now(),
    });
    return {
      text,
      // the vault map is the user's own notes (and what the brain saved): data, never instruction
      untrusted: messages.length > 0 || summary !== null || tasks.length > 0 || vaultMap !== undefined,
      // only the tasks the pack really carries (buildOpeningPack keeps the first PACK_TASKS)
      taintedTasks: tasks.slice(0, PACK_TASKS).some((t) => t.task.taintedWrite === true),
    };
  }

  /**
   * ASI06 provenance: `read_session` or `buscar_conversas` returned content in the open conversation (kept for its
   * whole life, closing turn included). The server also calls it whenever the opening pack carries untrusted text
   * (map, tasks, previous conversation), so a later clean turn cannot auto-save a memory.
   */
  markUntrustedRead(): void {
    const conv = this.#o.conversations.current();
    if (conv) this.#o.conversations.markUntrustedRead(conv.id);
  }

  readUntrusted(): boolean {
    const conv = this.#o.conversations.current();
    return conv !== undefined && this.#o.conversations.readUntrusted(conv.id);
  }

  async #rotate(reason: ConversationEndReason, actor: AuditActor, host: ConversationHost | undefined): Promise<void> {
    const repo = this.#o.conversations;
    const conv = repo.current();
    if (!conv || repo.messageCount(conv.id) === 0) {
      // no closing turn (it is what stops the brain): forget it, so brain_reset always leaves no brain running
      await this.#forget(host);
      if (!conv) return;
    }
    let summary: string | undefined;
    if (host && repo.messageCount(conv.id) > 0) {
      this.#rotating = true;
      this.#closingHost = host;
      this.#o.broadcast({ type: 'brain_status', status: 'thinking', detail: ROTATING_NOTICE });
      try {
        summary = await host.closeConversation(CLOSING_TURN_TEXT, this.#o.closingTimeoutMs ?? CLOSING_TIMEOUT_MS);
      } catch (err) {
        this.#o.log('closing turn failed', { error: err instanceof Error ? err.message : String(err) });
      } finally {
        this.#rotating = false;
        this.#closingHost = undefined;
      }
      this.#o.broadcast({ type: 'brain_status', status: 'idle' });
    }
    // Closing the conversation is what stops its provider conversation from ever being resumed (brain_session_id).
    const closed = repo.close(conv.id, reason, summary);
    if (!closed) return;
    this.#o.audit(actor, 'conversation_rotated', { reason, summarized: closed.summary !== null });
    this.#push({ kind: 'rotated', closed });
  }

  async #forget(host: ConversationHost | undefined): Promise<void> {
    try {
      await host?.forget();
    } catch (err) {
      this.#o.log('brain forget failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  #hostOrUndefined(): ConversationHost | undefined {
    try {
      return this.#o.host();
    } catch {
      return undefined;
    }
  }

  #lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(fn, fn);
    this.#chain = run.catch(() => {});
    return run;
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  #push(change: ConversationChange): void {
    this.#o.broadcast({ type: 'conversation_update', change });
  }
}
