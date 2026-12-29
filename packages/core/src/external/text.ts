import { EXTERNAL_TITLE_MAX, HANDOFF_EXCERPT_MAX } from '@jarbas/protocol';
import { stripControl } from '../text';

/*
 * Plan 3S-2: pure helpers shared by the external-session parsers. No I/O here; the daemon reads the files (bounded)
 * and hands the text over. Nothing in this module throws on hostile input.
 */
export interface TranscriptMessage {
  role: 'user' | 'assistant';
  text: string;
}
export interface ParsedSession {
  externalId: string;
  title: string;
  cwd?: string;
  startedAt: number;
  updatedAt: number;
  /** user + assistant texts seen (tools omitted); from the head only when listing. */
  messages: number;
}
/** What the reader knows about the file (the id from its name, its mtime). */
export interface FileFacts {
  externalId: string;
  mtime: number;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A JSONL line longer than this (a pasted dump, a 50 MB tool_result) is skipped without being parsed. */
export const JSON_LINE_MAX = 8 * 1024 * 1024;

/** `text.slice(start, end)` without a leading lone low surrogate or a trailing lone high surrogate. */
export function safeSlice(text: string, start: number, end?: number): string {
  let s = text.slice(start, end);
  if (s.length > 0 && /^[\uDC00-\uDFFF]/.test(s)) s = s.slice(1);
  if (s.length > 0 && /[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
  return s;
}

/**
 * One line, cleaned like any text crossing into Jarbas (core's stripControl: ANSI sequences, C0/C1 controls and
 * Unicode format characters — bidi overrides, zero-width, Tag characters — removed), whitespace collapsed, cut with an
 * ellipsis. Titles are stored clean at the source.
 */
export function cleanLine(text: string, max: number): string {
  // only the start can survive the cut: never run the regexes over a multi-megabyte text
  const head = text.length > max * 10 ? safeSlice(text, 0, max * 10) : text;
  const one = stripControl(head.replace(/\r\n?|\n/g, ' ')).replace(/\s+/g, ' ').trim();
  return one.length > max ? `${safeSlice(one, 0, max - 1)}…` : one;
}

export const titleFrom = (text: string): string => cleanLine(text, EXTERNAL_TITLE_MAX);

/** The text of a message content: a string, or its `text` blocks (tool_use / tool_result blocks omitted). */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content) if (isObj(b) && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  return parts.join('\n');
}

/** The wrappers the CLIs write as "user" text (Claude Code and Codex injections and echoes). */
const WRAPPER_TAG =
  /^<(?:command-(?:name|message|args|contents)|local-command-(?:stdout|stderr|caveat)|bash-(?:input|stdout|stderr)|system-reminder|task-notification|user-prompt-submit-hook|ide_(?:opened_file|selection)|environment_context|user_instructions|user_shell_command|turn_aborted|permissions[_ ]instructions|collaboration_mode|skills_instructions|subagent_notification|user_action|INSTRUCTIONS)(?=[\s/>])/;

/** A user text that is a prompt: not empty, not an injected/echoed block (`<command-name>`, `<environment_context>`…). */
export const isPromptText = (text: string): boolean => {
  const t = text.trim();
  return t.length > 0 && !WRAPPER_TAG.test(t);
};

/** Epoch ms from an ISO string, ms, or seconds (< 1e12). Undefined for anything else (never NaN). */
export function parseIsoMs(v: unknown): number | undefined {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return undefined;
    return Math.round(v < 1e12 ? v * 1000 : v);
  }
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) && t > 0 ? t : undefined;
}

/** At most this many lines of a file are looked at (a second bound next to the file size cap). */
export const JSON_LINES_MAX = 200_000;

/**
 * The JSON objects of a JSONL text, one at a time (nothing is materialized; callers keep only what they need).
 * Invalid lines (a cut last line included), non-objects and oversized lines are skipped; after JSON_LINES_MAX lines
 * the rest is ignored.
 */
export function* jsonLines(text: string): Generator<Record<string, unknown>> {
  if (typeof text !== 'string') return;
  let pos = 0;
  for (let n = 0; pos <= text.length && n < JSON_LINES_MAX; n++) {
    let end = text.indexOf('\n', pos);
    if (end === -1) end = text.length;
    const len = end - pos;
    const start = pos;
    pos = end + 1;
    if (len === 0 || len > JSON_LINE_MAX) continue;
    const l = text.slice(start, end).trim();
    if (l.length === 0) continue;
    try {
      const v: unknown = JSON.parse(l);
      if (isObj(v)) yield v;
    } catch {
      // not a complete JSON line
    }
  }
}

/** Consecutive identical messages (Codex writes some both as event_msg and response_item) count once. */
export function dedupeMessages(ms: TranscriptMessage[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  for (const m of ms) {
    const last = out[out.length - 1];
    if (last && last.role === m.role && last.text === m.text) continue;
    out.push(m);
  }
  return out;
}

/**
 * The text handed to the summarizer: "Usuário: …" / "Assistente: …" blocks, control characters removed, the tail
 * within `max` characters (an older part cut is marked). Tools never appear: the parsers omit them. Built from the
 * end, so the work is bounded by `max` however long the transcript is.
 */
export function transcriptExcerpt(messages: readonly TranscriptMessage[], max = HANDOFF_EXCERPT_MAX): string {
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
