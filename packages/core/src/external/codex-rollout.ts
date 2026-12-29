import { contentText, dedupeMessages, type FileFacts, isPromptText, jsonLines, type ParsedSession, parseIsoMs, titleFrom, type TranscriptMessage } from './text';

/*
 * Codex CLI rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-<ISO ts>-<uuid>.jsonl. The first line is
 * {"type":"session_meta","payload":{"id"|"session_id","cwd","originator","cli_version","timestamp"}}; later lines are
 * {"type":"response_item","payload":{type:"message",role,content:[{type:"input_text"|"output_text"|"text",text}]}} and
 * {"type":"event_msg","payload":{type:"user_message"|"agent_message",message}}. Everything else (function calls, tool
 * outputs, reasoning, unknown future types) is ignored.
 */
export const CODEX_ROLLOUT_RE = /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const TEXT_BLOCK = new Set(['input_text', 'output_text', 'text']);

/** A user/assistant message of a rollout line, or undefined (tools, reasoning, system, unknown). */
export function codexMessage(obj: Record<string, unknown>): TranscriptMessage | undefined {
  const p = obj.payload;
  if (!isObj(p)) return undefined;
  if (obj.type === 'response_item' && p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
    const blocks = Array.isArray(p.content) ? p.content.map((b) => (isObj(b) && typeof b.type === 'string' && TEXT_BLOCK.has(b.type) ? { type: 'text', text: b.text } : b)) : [];
    const text = contentText(blocks);
    if (p.role === 'user' ? !isPromptText(text) : text.trim().length === 0) return undefined;
    return { role: p.role, text };
  }
  if (obj.type === 'event_msg' && (p.type === 'user_message' || p.type === 'agent_message') && typeof p.message === 'string') {
    const role = p.type === 'user_message' ? 'user' : 'assistant';
    if (role === 'user' ? !isPromptText(p.message) : p.message.trim().length === 0) return undefined;
    return { role, text: p.message };
  }
  return undefined;
}

/**
 * The listing entry from the head of the rollout. The id comes from the file name (CODEX_ROLLOUT_RE). Never throws.
 * `messages` counts only what the head holds (a lower bound), with the event_msg/response_item duplicates counted once.
 */
export function parseCodexHead(text: string, file: FileFacts): ParsedSession {
  let title: string | undefined;
  let nativeTitle: string | undefined;
  let cwd: string | undefined;
  let startedAt: number | undefined;
  const seen: TranscriptMessage[] = [];
  for (const obj of jsonLines(text)) {
    if (obj.type === 'session_meta') {
      const p = isObj(obj.payload) ? obj.payload : {};
      if (cwd === undefined && typeof p.cwd === 'string' && p.cwd.length > 0 && p.cwd.length <= 1024) cwd = p.cwd;
      startedAt ??= parseIsoMs(p.timestamp) ?? parseIsoMs(obj.timestamp);
      // a native title, when a Codex version writes one (defensive: not part of the known rollout format)
      if (nativeTitle === undefined && typeof p.title === 'string' && titleFrom(p.title).length > 0) nativeTitle = titleFrom(p.title);
      continue;
    }
    const m = codexMessage(obj);
    if (!m) continue;
    startedAt ??= parseIsoMs(obj.timestamp);
    seen.push(m);
    if (title === undefined && m.role === 'user') title = titleFrom(m.text);
  }
  return { externalId: file.externalId, title: nativeTitle ?? title ?? '', ...(cwd !== undefined ? { cwd } : {}), startedAt: startedAt ?? file.mtime, updatedAt: file.mtime, messages: dedupeMessages(seen).length };
}

export function parseCodexTranscript(text: string): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  for (const obj of jsonLines(text)) {
    const m = codexMessage(obj);
    if (m) out.push(m);
  }
  return dedupeMessages(out);
}
