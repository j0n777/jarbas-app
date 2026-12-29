import { claudeChatUrl, type ExternalCopyRequest, type ExternalOpenChatRequest, externalResumeCommand, isClaudeChatUrl, UUID_RE } from '@jarbas/protocol';
import type { Log } from '../layout-store';

/*
 * Plan 3S-2 follow-up: "Copiar comando", "Copiar link" and "Abrir no navegador" of the "Sessões externas" dialog. The
 * renderer sends a fixed target and a UUID (strict schemas in shared/ipc.ts); main builds the text itself — the resume
 * command (`claude --resume <id>`, `codex resume <id>`) or the claude.ai link — and opens nothing but
 * https://claude.ai/chat/<uuid> of a conversation in the export the user imported. The log carries codes, never ids.
 */
export interface ExternalLinksOptions {
  /** clipboard.writeText (Electron). */
  writeClipboard(text: string): void;
  /** shell.openExternal (Electron): only ever called with a URL that passed isClaudeChatUrl. */
  openExternal(url: string): Promise<void>;
  /** Whether the imported export holds this conversation (ChatExportService.hasConversation). */
  knownChat(externalId: string): boolean;
  /** An open was refused (ChatExportService.linkRefused: the dialog shows a notice). */
  onOpenRefused?(): void;
  log: Log;
}

/** The clipboard text of a copy request, or undefined (never anything the renderer typed). */
export function copyText(msg: ExternalCopyRequest): string | undefined {
  if (!UUID_RE.test(msg.externalId)) return undefined;
  switch (msg.target) {
    case 'claude_resume':
      return externalResumeCommand('claude', msg.externalId);
    case 'codex_resume':
      return externalResumeCommand('codex', msg.externalId);
    case 'claude_chat_link':
      return claudeChatUrl(msg.externalId);
  }
}

/** The link to open for an open request: the exact claude.ai chat URL of an imported conversation, or undefined. */
export function chatUrlToOpen(msg: ExternalOpenChatRequest, knownChat: (id: string) => boolean): string | undefined {
  const url = claudeChatUrl(msg.externalId);
  if (url === undefined || !isClaudeChatUrl(url) || !knownChat(msg.externalId)) return undefined;
  return url;
}

export class ExternalLinks {
  readonly #o: ExternalLinksOptions;

  constructor(o: ExternalLinksOptions) {
    this.#o = o;
  }

  onRenderer(msg: ExternalCopyRequest | ExternalOpenChatRequest): void {
    if (msg.type === 'external_copy') {
      const text = copyText(msg);
      if (text === undefined) return this.#o.log('external: copy refused', { code: 'invalid_id' });
      try {
        this.#o.writeClipboard(text);
      } catch (e) {
        this.#o.log('external: copy failed', { code: e instanceof Error ? e.name.slice(0, 40) : 'unknown' });
      }
      return;
    }
    const url = chatUrlToOpen(msg, (id) => this.#o.knownChat(id));
    if (url === undefined) {
      this.#o.log('external: open refused', { code: 'not_found' });
      this.#o.onOpenRefused?.();
      return;
    }
    this.#o.openExternal(url).catch((e: unknown) => this.#o.log('external: open failed', { code: e instanceof Error ? e.name.slice(0, 40) : 'unknown' }));
  }
}
