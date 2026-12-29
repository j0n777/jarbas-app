import { contentText, dedupeMessages, type FileFacts, isPromptText, jsonLines, type ParsedSession, parseIsoMs, titleFrom, type TranscriptMessage } from './text';

/*
 * Claude Code keeps one JSONL per session under ~/.claude/projects/<encoded cwd>/<uuid>.jsonl. Lines are objects with
 * `type` (queue-operation, user, assistant, summary, custom-title, ai-title, …), `sessionId`, `timestamp`, `cwd` on
 * message entries, and the text under message.content (a string or an array of blocks). Title entries are appended
 * as the session goes (see ClaudeTitles). Subfolders (memory/) are not sessions. The file name is the resume key
 * (`claude --resume <uuid>`).
 */
export const CLAUDE_SESSION_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** The project folder name: the cwd with `/`, `\` and `:` replaced by `-`. */
export const encodeClaudeProjectDir = (cwd: string): string => cwd.replace(/[\\/:]/g, '-');

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function claudeMessage(obj: Record<string, unknown>): TranscriptMessage | undefined {
  if (obj.isMeta === true) return undefined;
  const type = obj.type;
  if (type !== 'user' && type !== 'assistant') return undefined;
  const text = contentText(isObj(obj.message) ? obj.message.content : undefined);
  if (type === 'user' ? !isPromptText(text) : text.trim().length === 0) return undefined;
  return { role: type, text };
}

/**
 * The titles Claude Code itself writes into the session file, as they appear (the last of each kind wins: a later
 * rename or a newer AI title replaces an older one):
 * - `{"type":"custom-title","customTitle":"…","sessionId":"…"}` — the user's own name for the session (`/rename`);
 * - `{"type":"ai-title","aiTitle":"…","sessionId":"…"}` — the title Claude Code generated for it;
 * - `{"type":"summary","summary":"…","leafUuid":"…"}` — the older generated summary line (shown by `claude --resume`).
 * `title` is accepted as an alternate key of the first two (defensive: the format is Claude Code's, not documented).
 * A file can carry entries about OTHER sessions (a resumed or forked one): a custom/AI title counts only when its
 * `sessionId` is absent or is this file's id, and a summary only when its `leafUuid` is a message uuid seen in the
 * head or tail of this file.
 */
export interface ClaudeTitles {
  custom?: string;
  ai?: string;
  /** Summary candidates in file order, resolved against `uuids` at the end. */
  summaries: { text: string; leaf: string }[];
  /** Message uuids seen (head + tail). */
  uuids: Set<string>;
}
const newTitles = (): ClaudeTitles => ({ summaries: [], uuids: new Set() });

const titleField = (obj: Record<string, unknown>, ...keys: string[]): string | undefined => {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v !== 'string') continue;
    const t = titleFrom(v);
    if (t.length > 0) return t;
  }
  return undefined;
};

/** An entry's sessionId is absent or this file's (case-insensitive): it is about this session. */
const ownSession = (obj: Record<string, unknown>, fileId: string): boolean =>
  obj.sessionId === undefined || (typeof obj.sessionId === 'string' && obj.sessionId.toLowerCase() === fileId.toLowerCase());

/** Folds a title entry into `into` (later entries win); false when the line is not one. Other lines: their uuid is noted. */
function titleEntry(obj: Record<string, unknown>, into: ClaudeTitles, fileId: string): boolean {
  if (obj.type === 'custom-title') {
    const t = titleField(obj, 'customTitle', 'title');
    if (t !== undefined && ownSession(obj, fileId)) into.custom = t;
    return true;
  }
  if (obj.type === 'ai-title') {
    const t = titleField(obj, 'aiTitle', 'title');
    if (t !== undefined && ownSession(obj, fileId)) into.ai = t;
    return true;
  }
  if (obj.type === 'summary') {
    const t = titleField(obj, 'summary');
    if (t !== undefined && typeof obj.leafUuid === 'string' && obj.leafUuid.length > 0) into.summaries.push({ text: t, leaf: obj.leafUuid });
    return true;
  }
  if ((obj.type === 'user' || obj.type === 'assistant') && typeof obj.uuid === 'string' && obj.uuid.length > 0 && obj.uuid.length <= 128) into.uuids.add(obj.uuid);
  return false;
}

/** The title entries (and message uuids) of a JSONL text (head or tail chunk) of the file `fileId`. */
export function claudeTitles(text: string, fileId: string, into: ClaudeTitles = newTitles()): ClaudeTitles {
  for (const obj of jsonLines(text)) titleEntry(obj, into, fileId);
  return into;
}

/** The last summary whose leaf is a message of this file (seen in the head or tail), or undefined. */
function ownSummary(t: ClaudeTitles): string | undefined {
  for (let i = t.summaries.length - 1; i >= 0; i--) {
    const s = t.summaries[i]!;
    if (t.uuids.has(s.leaf)) return s.text;
  }
  return undefined;
}

/** The session's own title first (custom > AI > summary), else the first prompt. */
export const pickClaudeTitle = (t: ClaudeTitles, firstPrompt: string | undefined): string => t.custom ?? t.ai ?? ownSummary(t) ?? firstPrompt ?? '';

/**
 * The listing entry from the first EXTERNAL_HEAD_BYTES of the file and, for a larger file, its last
 * EXTERNAL_TAIL_BYTES (`tail`, whole lines only: the reader drops the line the chunk starts inside). Never throws.
 * The title is Claude Code's own (a title entry anywhere in the head or tail, the tail's being the newer), else the
 * first user prompt of the head. `messages` counts only what the head holds (a lower bound, not shown for files).
 */
export function parseClaudeHead(text: string, file: FileFacts, tail?: string): ParsedSession {
  let firstPrompt: string | undefined;
  let cwd: string | undefined;
  let startedAt: number | undefined;
  let messages = 0;
  const titles = newTitles();
  for (const obj of jsonLines(text)) {
    if (titleEntry(obj, titles, file.externalId)) continue;
    const m = claudeMessage(obj);
    if (!m) continue;
    if (cwd === undefined && typeof obj.cwd === 'string' && obj.cwd.length > 0 && obj.cwd.length <= 1024) cwd = obj.cwd;
    startedAt ??= parseIsoMs(obj.timestamp);
    messages++;
    if (firstPrompt === undefined && m.role === 'user') firstPrompt = titleFrom(m.text);
  }
  if (tail !== undefined) claudeTitles(tail, file.externalId, titles);
  // the id comes from the file name (CLAUDE_SESSION_FILE_RE); the entries' own sessionId is not trusted
  return {
    externalId: file.externalId,
    title: pickClaudeTitle(titles, firstPrompt),
    ...(cwd !== undefined ? { cwd } : {}),
    startedAt: startedAt ?? file.mtime,
    updatedAt: file.mtime,
    messages,
  };
}

/** Every user/assistant text of the file, in order (tool_use blocks and tool_result entries omitted). */
export function parseClaudeTranscript(text: string): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  for (const obj of jsonLines(text)) {
    const m = claudeMessage(obj);
    if (m) out.push(m);
  }
  return dedupeMessages(out);
}
