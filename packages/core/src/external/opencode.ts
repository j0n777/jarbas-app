import { OPAQUE_ID_RE } from '@jarbas/protocol';
import { type FileFacts, type ParsedSession, parseIsoMs, titleFrom } from './text';

/*
 * opencode: ~/.local/share/opencode/storage/session/<project hash>/<id>.json holds {id, title, directory|path,
 * time:{created,updated}}; messages live in storage/message/<session id>/<msg id>.json ({id, role, …}) and their
 * text in storage/part/<msg id>/<part id>.json ({type:'text', text}). Hand-off only in this plan (no preset).
 */
export const OPENCODE_SESSION_FILE_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\.json$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const parse = (text: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(text);
    return isObj(v) ? v : undefined;
  } catch {
    return undefined;
  }
};

/** The listing entry, or undefined when the file is not a session object. `messages` is unknown here (0). */
export function parseOpencodeSession(text: string, file: FileFacts): ParsedSession | undefined {
  const o = parse(text);
  if (!o) return undefined;
  const id = typeof o.id === 'string' && OPAQUE_ID_RE.test(o.id) ? o.id : file.externalId;
  const dir = typeof o.directory === 'string' ? o.directory : typeof o.path === 'string' ? o.path : undefined;
  const cwd = dir !== undefined && dir.length > 0 && dir.length <= 1024 ? dir : undefined;
  const time = isObj(o.time) ? o.time : {};
  const startedAt = parseIsoMs(time.created) ?? file.mtime;
  return {
    externalId: id,
    title: typeof o.title === 'string' ? titleFrom(o.title) : '',
    ...(cwd !== undefined ? { cwd } : {}),
    startedAt,
    updatedAt: parseIsoMs(time.updated) ?? file.mtime,
    messages: 0,
  };
}

/** A message file: its id and role (user/assistant only). */
export function opencodeMessageRole(text: string): { id: string; role: 'user' | 'assistant' } | undefined {
  const o = parse(text);
  if (!o || typeof o.id !== 'string' || !OPAQUE_ID_RE.test(o.id)) return undefined;
  return o.role === 'user' || o.role === 'assistant' ? { id: o.id, role: o.role } : undefined;
}

/** A part file: its text when it is a text part. */
export function opencodePartText(text: string): string | undefined {
  const o = parse(text);
  return o && o.type === 'text' && typeof o.text === 'string' ? o.text : undefined;
}
