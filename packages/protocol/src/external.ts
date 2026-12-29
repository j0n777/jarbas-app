import { z } from 'zod';
import { SESSION_NAME_MAX } from './onboarding';

/*
 * Plan 3S-2 — external sessions (spec Part 3S-2 §1–§2). Read-only listing of the user's sessions in other tools,
 * native continuation where the provider supports it, and a hand-off summary (text only) otherwise. Additive to v8.
 */
const count = z.number().int().nonnegative();
const ts = z.number().int().nonnegative();

export const ExternalProvider = z.enum(['claude', 'codex', 'opencode', 'claude-chat']);
export type ExternalProvider = z.infer<typeof ExternalProvider>;
export const EXTERNAL_PROVIDER_LABEL: Readonly<Record<ExternalProvider, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'opencode',
  'claude-chat': 'claude.ai (chat)',
};
/** Providers Jarbas can continue natively (an adapter with `resume`). */
export const ResumableProvider = z.enum(['claude', 'codex']);
export type ResumableProvider = z.infer<typeof ResumableProvider>;

/** Title: the tool's own title (a renamed/AI title, a summary) or else the first user message, one line. */
export const EXTERNAL_TITLE_MAX = 120;
/** Sessions listed per provider (the most recent by mtime). */
export const EXTERNAL_LIST_MAX = 500;
/** Bytes read from the start of each file to list it (title, cwd, dates). */
export const EXTERNAL_HEAD_BYTES = 64 * 1024;
/**
 * Bytes read from the END of each file larger than the head (never the whole file): Claude Code appends its title
 * entries (`custom-title`, `ai-title`, `summary`) as the session goes, so on a long session they sit near the end.
 */
export const EXTERNAL_TAIL_BYTES = 64 * 1024;
/** The transcript excerpt handed to the summarizer (its tail, tools omitted). */
export const HANDOFF_EXCERPT_MAX = 24 * 1024;
export const HANDOFF_SUMMARY_MAX = 4000;
/** A session file larger than this is not summarized (too_large). */
export const HANDOFF_FILE_MAX = 32 * 1024 * 1024;
/** "Criar tarefa": the summary split into at most this many notes (each ≤ TASK_NOTE_MAX). */
export const HANDOFF_NOTES_MAX = 8;
/**
 * register_chat_export: at most this many conversations per message, and in total (CHAT_EXPORT_MAX). The count alone
 * does not bound the size (20 × 24 KB of CJK or emoji text is over 1 MiB of JSON): the sender also packs each batch
 * under CHAT_EXPORT_BATCH_BYTES of serialized conversations, a conversation alone being always far under the
 * daemon's 1 MiB WebSocket payload cap.
 */
export const CHAT_EXPORT_BATCH_MAX = 20;
/** register_chat_export: the byte budget of one batch (sum of `Buffer.byteLength(JSON.stringify(conv))`). */
export const CHAT_EXPORT_BATCH_BYTES = 512 * 1024;
export const CHAT_EXPORT_MAX = 500;
/** conversations.json larger than this is refused before being read (too_large). */
export const CHAT_EXPORT_FILE_MAX = 64 * 1024 * 1024;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An opaque id: never starts with `-` (a CLI could read it as a flag), never a path. */
export const OPAQUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** claude/codex ids are UUIDs (they go to `--resume` / `codex resume`); opencode and chat ids are opaque (≤ 64). */
export const isValidExternalId = (provider: ExternalProvider, id: string): boolean =>
  provider === 'claude' || provider === 'codex' ? UUID_RE.test(id) : OPAQUE_ID_RE.test(id);
const externalId = z.string().regex(OPAQUE_ID_RE);

/** The only link Jarbas ever builds or opens for a claude.ai conversation: https://claude.ai/chat/<uuid> (lowercase). */
export const CLAUDE_CHAT_URL_RE = /^https:\/\/claude\.ai\/chat\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The claude.ai link of an export's conversation uuid; undefined unless the id is a UUID. */
export const claudeChatUrl = (uuid: string): string | undefined => (UUID_RE.test(uuid) ? `https://claude.ai/chat/${uuid.toLowerCase()}` : undefined);
/**
 * Strict check before anything opens a link: the exact claude.ai chat shape, and the URL parser agrees (https, host
 * claude.ai, no credentials, port, query or fragment, the path unchanged).
 */
export function isClaudeChatUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !CLAUDE_CHAT_URL_RE.test(url)) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'claude.ai' && u.port === '' && u.username === '' && u.password === '' && u.search === '' && u.hash === '' && u.href === url;
  } catch {
    return false;
  }
}
/** How the user resumes a session in its own tool (`claude --resume <id>`, `codex resume <id>`); undefined otherwise. */
export function externalResumeCommand(provider: ExternalProvider, id: string): string | undefined {
  if (!UUID_RE.test(id)) return undefined;
  if (provider === 'claude') return `claude --resume ${id.toLowerCase()}`;
  if (provider === 'codex') return `codex resume ${id.toLowerCase()}`;
  return undefined;
}

/** A session of another tool named by the client (ids only; the daemon re-resolves it from its own listing). */
export const ExternalRef = z.object({ provider: ExternalProvider, externalId }).strict();
export type ExternalRef = z.infer<typeof ExternalRef>;
/**
 * Where a Jarbas session came from (stored with it, survives restarts): the tool, its id (the resume key: `claude
 * --resume <id>`), the title it had there and, for a claude.ai conversation, its link. Built by the daemon only.
 */
export const ExternalOrigin = z
  .object({
    provider: ExternalProvider,
    externalId,
    title: z.string().max(EXTERNAL_TITLE_MAX),
    url: z.string().regex(CLAUDE_CHAT_URL_RE).optional(),
  })
  .strict();
export type ExternalOrigin = z.infer<typeof ExternalOrigin>;

/** Refusal codes (the `error` of an error_response is the code itself; the renderer labels it). daemon_unavailable: the desktop's own (the registration never reached the daemon). */
export const ExternalCode = z.enum(['not_found', 'cwd_missing', 'provider_unavailable', 'summary_failed', 'too_large', 'invalid_export', 'busy', 'daemon_unavailable']);
export type ExternalCode = z.infer<typeof ExternalCode>;

export const ExternalSession = z
  .object({
    provider: ExternalProvider,
    externalId: z.string().min(1).max(64),
    title: z.string().max(EXTERNAL_TITLE_MAX),
    cwd: z.string().min(1).max(1024).optional(),
    startedAt: ts,
    updatedAt: ts,
    /**
     * claude.ai: the conversation's messages (exact, from the export). Scanned files (claude/codex): only what the
     * head read holds, a lower bound — not shown (`bytes` and `updatedAt` are); opencode: 0 (unknown).
     */
    messages: count,
    /** Scanned files (claude/codex/opencode): the session file's size in bytes (additive). */
    bytes: count.optional(),
    /** claude.ai only: https://claude.ai/chat/<uuid>, built by the daemon from the export's uuid (additive). */
    url: z.string().regex(CLAUDE_CHAT_URL_RE).optional(),
    /** True only when the provider's adapter can resume it AND its cwd exists. */
    resumable: z.boolean(),
    /** Why not resumable: provider_unavailable (no adapter/CLI), cwd_missing. */
    reason: ExternalCode.optional(),
    /** Already open in Jarbas: a non-terminal session holds this id as its resume state (an import answers `busy`). */
    openInJarbas: z.boolean().optional(),
    /** Item 0 (additive): the user's own name for it (never written to the tool's files); overrides the title in lists. */
    alias: z.string().max(SESSION_NAME_MAX).optional(),
    /** Item 0 (additive): the file was touched in the last RECENT_ACTIVE_MS — it may be open in another terminal. */
    recentlyActive: z.boolean().optional(),
  })
  .strict();
export type ExternalSession = z.infer<typeof ExternalSession>;

/** The answer to handoff_summary: text only (never stored by the daemon). `chars`: size of the excerpt summarized. */
export const HandoffSummary = z
  .object({
    provider: ExternalProvider,
    externalId: z.string().min(1).max(64),
    title: z.string().max(EXTERNAL_TITLE_MAX),
    cwd: z.string().min(1).max(1024).optional(),
    summary: z.string().max(HANDOFF_SUMMARY_MAX),
    chars: count,
  })
  .strict();
export type HandoffSummary = z.infer<typeof HandoffSummary>;

/** One claude.ai conversation as the desktop's main process registers it (already parsed; the excerpt is bounded). */
export const ChatConversation = z
  .object({
    externalId,
    title: z.string().max(EXTERNAL_TITLE_MAX),
    startedAt: ts,
    updatedAt: ts,
    messages: count,
    excerpt: z.string().max(HANDOFF_EXCERPT_MAX),
  })
  .strict();
export type ChatConversation = z.infer<typeof ChatConversation>;
export const ChatExportRegistered = z.object({ registered: count }).strict();
export type ChatExportRegistered = z.infer<typeof ChatExportRegistered>;

/*
 * Renderer ↔ main (the "Sessões externas" dialog's file import; handled by the desktop's main process, never forwarded).
 */
/** "Importar exportação do claude.ai…": main opens the native file picker (no path ever travels here). */
export const ChatExportPickRequest = z.object({ type: z.literal('chat_export_pick') }).strict();
/**
 * "Copiar comando" / "Copiar link": main writes the clipboard itself, from a validated UUID (never a text or a path
 * from the renderer): `claude --resume <id>`, `codex resume <id>` or https://claude.ai/chat/<id>.
 */
export const ExternalCopyRequest = z
  .object({ type: z.literal('external_copy'), target: z.enum(['claude_resume', 'codex_resume', 'claude_chat_link']), externalId: z.string().regex(UUID_RE) })
  .strict();
export type ExternalCopyRequest = z.infer<typeof ExternalCopyRequest>;
/** "Abrir no navegador": main opens https://claude.ai/chat/<id> (only a conversation of the imported export). */
export const ExternalOpenChatRequest = z.object({ type: z.literal('external_open_chat'), externalId: z.string().regex(UUID_RE) }).strict();
export type ExternalOpenChatRequest = z.infer<typeof ExternalOpenChatRequest>;
/** Push main → renderer `external_state`: the chat import as main holds it. */
export const ExternalState = z
  .object({
    chatExport: z.object({ busy: z.boolean(), conversations: count, at: ts.optional(), error: ExternalCode.optional() }).strict(),
    /** When main last refused an "Abrir no navegador" (not a conversation of the imported export): the dialog says so. */
    linkRefusedAt: ts.optional(),
  })
  .strict();
export type ExternalState = z.infer<typeof ExternalState>;
