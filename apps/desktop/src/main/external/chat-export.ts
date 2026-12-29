import fs from 'node:fs';
import { CHAT_EXPORT_FILE_MAX, type ChatConversation, EXTERNAL_TITLE_MAX, type ExternalCode, HANDOFF_EXCERPT_MAX, OPAQUE_ID_RE } from '@jarbas/protocol';
import { z } from 'zod';

/*
 * Plan 3S-2: the claude.ai data export (conversations.json), read by main from the file the user picked in the native
 * dialog. Strict parse (the whole file or nothing), bounded title and excerpt; the file is never copied nor written, the
 * daemon only gets the parsed, bounded conversations. The excerpt format is the core's transcriptExcerpt and the title
 * the core's cleanLine (kept equal by hand: the desktop does not depend on @jarbas/core).
 */
export class ChatExportError extends Error {
  constructor(readonly code: ExternalCode) {
    super(code);
    this.name = 'ChatExportError';
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const RawMessage = z.object({ sender: z.enum(['human', 'assistant']), text: z.string(), created_at: z.string().optional() });
const RawConversation = z.object({
  uuid: z.string().regex(OPAQUE_ID_RE),
  name: z.string(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  chat_messages: z.array(RawMessage),
});
const RawExport = z.array(RawConversation);

/** `text.slice(start, end)` without a leading lone low surrogate or a trailing lone high surrogate (core's safeSlice). */
function safeSlice(text: string, start: number, end?: number): string {
  let s = text.slice(start, end);
  if (s.length > 0 && /^[\uDC00-\uDFFF]/.test(s)) s = s.slice(1);
  if (s.length > 0 && /[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
  return s;
}

/** One line, control and format characters removed, whitespace collapsed, cut with an ellipsis (core's cleanLine). */
export function oneLine(text: string, max: number): string {
  // only the start can survive the cut: never run the regexes over a multi-megabyte text
  const head = text.length > max * 10 ? safeSlice(text, 0, max * 10) : text;
  // format characters too (bidi overrides, zero-width, Tag characters), as the core's stripControl
  const one = head.replace(/\r\n?|\n/g, ' ').replace(CONTROL, '').replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${safeSlice(one, 0, max - 1)}…` : one;
}

const isoMs = (v: string | undefined): number => {
  if (v === undefined) return 0;
  const t = Date.parse(v);
  return Number.isFinite(t) && t > 0 ? t : 0;
};

/**
 * "Usuário: …" / "Assistente: …" blocks, control characters removed, the tail within `max` (an older part cut is
 * marked) — the core's transcriptExcerpt. Built from the end, so the work is bounded by `max`.
 */
export function chatExcerpt(messages: readonly { role: 'user' | 'assistant'; text: string }[], max = HANDOFF_EXCERPT_MAX): string {
  const mark = '[…]\n';
  const limit = Math.max(max, mark.length + 1);
  const blocks: string[] = [];
  let total = 0;
  let cut = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    // only the tail of one message can survive the cut
    const body = safeSlice(m.text, -limit).replace(CONTROL, '').trim();
    const block = `${m.role === 'user' ? 'Usuário' : 'Assistente'}: ${body}`;
    blocks.push(block);
    total += block.length + (blocks.length > 1 ? 2 : 0);
    if (total > limit) {
      cut = true;
      break;
    }
  }
  const text = blocks.reverse().join('\n\n');
  if (!cut && text.length <= max) return text;
  return mark + safeSlice(text, text.length - (max - mark.length));
}

/** The whole export, or invalid_export (never a partial list). Unknown keys are ignored (never kept). */
export function parseChatExport(text: string): ChatConversation[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ChatExportError('invalid_export');
  }
  const parsed = RawExport.safeParse(raw);
  if (!parsed.success) throw new ChatExportError('invalid_export');
  return parsed.data.map((c) => {
    const messages = c.chat_messages
      .filter((m) => m.text.trim().length > 0)
      .map((m) => ({ role: m.sender === 'human' ? ('user' as const) : ('assistant' as const), text: m.text }));
    const firstUser = messages.find((m) => m.role === 'user')?.text ?? '';
    return {
      externalId: c.uuid,
      title: oneLine(c.name.trim().length > 0 ? c.name : firstUser, EXTERNAL_TITLE_MAX),
      startedAt: isoMs(c.created_at),
      updatedAt: isoMs(c.updated_at),
      messages: messages.length,
      excerpt: chatExcerpt(messages),
    };
  });
}

/**
 * Stat first (too_large before any read), then a bounded read (read-only; a file that grew past the cap after the stat
 * is too_large too) and the parse. A missing/unreadable file or a non-file is invalid_export.
 */
export function readChatExport(file: string): ChatConversation[] {
  let size: number;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) throw new ChatExportError('invalid_export');
    size = st.size;
  } catch (err) {
    if (err instanceof ChatExportError) throw err;
    throw new ChatExportError('invalid_export');
  }
  if (size > CHAT_EXPORT_FILE_MAX) throw new ChatExportError('too_large');
  // one byte past the cap tells a file that grew after the stat
  const buf = Buffer.alloc(Math.min(size, CHAT_EXPORT_FILE_MAX) + 1);
  let read = 0;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      for (;;) {
        const n = fs.readSync(fd, buf, read, buf.length - read, null);
        if (n === 0) break;
        read += n;
        if (read === buf.length) break;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    throw new ChatExportError('invalid_export');
  }
  if (read > CHAT_EXPORT_FILE_MAX) throw new ChatExportError('too_large');
  // grew after the stat but still under the cap: the part beyond the stat'ed size is not read, so the JSON is cut → invalid_export
  if (read === buf.length) throw new ChatExportError('invalid_export');
  return parseChatExport(buf.toString('utf8', 0, read));
}
