import { CHAT_EXPORT_BATCH_BYTES, CHAT_EXPORT_BATCH_MAX, CHAT_EXPORT_MAX, type ChatConversation, type ChatExportRegistered, type ExternalCode, type ExternalState } from '@jarbas/protocol';
import type { ExternalRendererMessage, MainToRenderer } from '../../shared/ipc';
import type { Log } from '../layout-store';
import { ChatExportError, readChatExport } from './chat-export';

export interface ChatExportBridge {
  /** Bridge.registerChatExport: main's own control client; rejects when not connected. */
  registerChatExport(replace: boolean, conversations: readonly ChatConversation[]): Promise<ChatExportRegistered>;
  /** The renderer channel (Bridge.send): validated and credential-scanned there. */
  send(msg: MainToRenderer): boolean;
}
export interface ChatExportServiceOptions {
  bridge: ChatExportBridge;
  /** Native file picker (dialog.showOpenDialog in main); undefined when cancelled. The path never leaves main. */
  pickFile(): Promise<string | undefined>;
  /** Default readChatExport (tests inject). */
  read?(file: string): ChatConversation[];
  now?(): number;
  log: Log;
}

/** The daemon keeps at most CHAT_EXPORT_MAX: the most recent ones go (the count shown is what the daemon holds). */
function newest(conversations: readonly ChatConversation[]): ChatConversation[] {
  if (conversations.length <= CHAT_EXPORT_MAX) return [...conversations];
  return [...conversations].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, CHAT_EXPORT_MAX);
}

/** The serialized size of one conversation, as it travels inside register_chat_export. */
export const chatConversationBytes = (conv: ChatConversation): number => Buffer.byteLength(JSON.stringify(conv), 'utf8');

/**
 * Batches for register_chat_export, in order: at most CHAT_EXPORT_BATCH_MAX conversations and at most
 * CHAT_EXPORT_BATCH_BYTES of serialized conversations each (the count alone could pass the daemon's 1 MiB WebSocket
 * payload cap with CJK or emoji excerpts, and the daemon would close the control connection). A conversation over the
 * budget by itself goes alone: bounded by its schema (title and excerpt lengths), it is always far under 1 MiB.
 */
export function chatExportBatches(conversations: readonly ChatConversation[]): ChatConversation[][] {
  const batches: ChatConversation[][] = [];
  let current: ChatConversation[] = [];
  let bytes = 0;
  for (const conv of conversations) {
    const size = chatConversationBytes(conv);
    if (current.length > 0 && (current.length >= CHAT_EXPORT_BATCH_MAX || bytes + size > CHAT_EXPORT_BATCH_BYTES)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(conv);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * "Importar exportação do claude.ai…" (Plan 3S-2): main picks the file, reads and parses it (bounded, all or nothing)
 * and registers the conversations with the daemon in batches (the first one replaces); the daemon keeps them in memory
 * only, so the last set is registered again whenever the control connection (re)opens. The renderer only ever sees
 * `external_state` (counts and a code; never a path, a title or a text).
 */
export class ChatExportService {
  readonly #o: ChatExportServiceOptions;
  #state: ExternalState = { chatExport: { busy: false, conversations: 0 } };
  /** The last set the daemon accepted (re-registered on reconnect). */
  #last: ChatConversation[] | undefined;
  #busy = false;
  /** The control connection (re)opened while busy: re-register once idle. */
  #reconnectPending = false;

  constructor(o: ChatExportServiceOptions) {
    this.#o = o;
  }

  get state(): ExternalState {
    return this.#state;
  }

  /** Whether the last imported export holds this conversation (main opens claude.ai links of those only). */
  hasConversation(externalId: string): boolean {
    const id = externalId.toLowerCase();
    return this.#last?.some((c) => c.externalId.toLowerCase() === id) ?? false;
  }

  onRenderer(msg: ExternalRendererMessage): void {
    if (msg.type === 'chat_export_pick') void this.#pick();
  }

  /** A (re)loaded renderer: the current state again. */
  resend(): void {
    this.#emit();
  }

  /** The daemon forgot everything (a restart): the last parsed set goes again. */
  onDaemonConnected(): void {
    const last = this.#last;
    if (this.#busy) {
      // after the running pick (or re-register): it may have failed on the connection that just reopened
      this.#reconnectPending = true;
      return;
    }
    if (!last) return;
    // busy meanwhile: a pick never interleaves its batches with these
    this.#busy = true;
    this.#register(last)
      .catch(() => this.#o.log('chat export: re-register failed', { code: 'daemon_unavailable' }))
      .finally(() => this.#idle());
  }

  #idle(): void {
    this.#busy = false;
    if (this.#reconnectPending) {
      this.#reconnectPending = false;
      this.onDaemonConnected();
    }
  }

  async #pick(): Promise<void> {
    if (this.#busy) return;
    // busy from the click: a second click while the native dialog is open is ignored too
    this.#busy = true;
    try {
      let file: string | undefined;
      try {
        file = await this.#o.pickFile();
      } catch {
        this.#o.log('chat export: file picker failed', {});
        return;
      }
      if (file === undefined) return;
      this.#set({ busy: true });
      const at = (this.#o.now ?? Date.now)();
      try {
        const conversations = newest((this.#o.read ?? readChatExport)(file));
        await this.#register(conversations);
        this.#last = conversations;
        this.#set({ busy: false, conversations: conversations.length, at });
      } catch (err) {
        // a code only: the error text of fs or zod may carry the path or the file's content
        const code: ExternalCode = err instanceof ChatExportError ? err.code : 'daemon_unavailable';
        this.#o.log('chat export: import failed', { code });
        this.#set({ busy: false, at, error: code });
      }
    } finally {
      this.#idle();
    }
  }

  async #register(conversations: readonly ChatConversation[]): Promise<void> {
    if (conversations.length === 0) {
      await this.#o.bridge.registerChatExport(true, []);
      return;
    }
    let first = true;
    for (const batch of chatExportBatches(conversations)) {
      await this.#o.bridge.registerChatExport(first, batch);
      first = false;
    }
  }

  /** A new state; `error` is cleared unless the patch carries one. */
  #set(patch: Partial<ExternalState['chatExport']>): void {
    const prev = this.#state.chatExport;
    const next: ExternalState['chatExport'] = { busy: patch.busy ?? prev.busy, conversations: patch.conversations ?? prev.conversations };
    const at = patch.at ?? prev.at;
    if (at !== undefined) next.at = at;
    if (patch.error !== undefined) next.error = patch.error;
    this.#state = { ...this.#state, chatExport: next };
    this.#emit();
  }

  /** Main refused an "Abrir no navegador" (ExternalLinks): the dialog shows a notice (a timestamp, never the id). */
  linkRefused(): void {
    this.#state = { ...this.#state, linkRefusedAt: (this.#o.now ?? Date.now)() };
    this.#emit();
  }

  #emit(): void {
    this.#o.bridge.send({ type: 'external_state', state: this.#state });
  }
}
