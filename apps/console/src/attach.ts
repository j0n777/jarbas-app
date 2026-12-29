import { type SessionInfo, type StoredEvent, TERMINAL_STATUSES } from '@jarbas/protocol';
import type { ControlClient } from './client';
import { collectSessionOutput } from './pending';
import { sanitize } from '@jarbas/client';

export const DETACH_KEY = '\u001d'; // Ctrl+]
// Undo modes the session's program may have switched on: win32 input, bracketed paste, app cursor keys, hidden cursor.
const TERMINAL_RESET = ['?9001l', '?2004l', '?1l', '?25h'].map((m) => `\u001b[${m}`).join('');
const HISTORY_EVENTS = 400;
const HISTORY_SEQ_WINDOW = 20_000;
/** Large pastes go out as several send_keys messages (each well under the 1 MiB message limit). */
export const MAX_KEYS_CHUNK = 10_000;

/** Splits text into chunks of at most `max` UTF-16 units without cutting a surrogate pair. */
export function chunkKeys(text: string, max = MAX_KEYS_CHUNK): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + max, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && end - i > 1 && last >= 0xd800 && last <= 0xdbff) end--;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

/**
 * Attach the local terminal to a session. Resolves when the user detaches (Ctrl+]),
 * the session ends or the connection drops. Raw mode is always restored.
 */
export async function attachSession(
  client: ControlClient,
  session: SessionInfo,
  stdin: NodeJS.ReadStream,
  out: (s: string) => void,
  opts: { keepRaw?: boolean; signal?: AbortSignal } = {},
): Promise<string> {
  if (TERMINAL_STATUSES.includes(session.status)) return `session already ${session.status}`;
  const isTTY = Boolean(stdin.isTTY && stdin.setRawMode);
  let lastSeq = 0;
  let live = false;
  const buffered: StoredEvent[] = [];
  let finish!: (why: string) => void;
  const done = new Promise<string>((r) => (finish = r));

  const show = (e: StoredEvent) => {
    if (e.sessionId !== session.id || e.seq <= lastSeq) return;
    lastSeq = e.seq;
    if (e.event.type === 'output') out(e.event.text);
  };
  const offPush = client.onPush((m) => {
    if (m.type === 'event') {
      if (live) show(m.stored);
      else buffered.push(m.stored);
    } else if (m.type === 'session_update' && m.session.id === session.id && TERMINAL_STATUSES.includes(m.session.status)) {
      finish(`session ${m.session.status}`);
    }
  });
  const offClose = client.onClose(() => finish('connection closed'));
  // Abort (signals) and a vanished stdin both end the attach; the caller then quits.
  const onAbort = () => finish('aborted');
  const onStdinGone = () => finish('stdin closed');
  if (opts.signal?.aborted) return 'aborted';
  opts.signal?.addEventListener('abort', onAbort);
  stdin.on('end', onStdinGone);
  stdin.on('close', onStdinGone);
  stdin.on('error', onStdinGone);

  const onData = (chunk: Buffer | string) => {
    const text = chunk.toString('utf8');
    const i = text.indexOf(DETACH_KEY);
    const keys = i === -1 ? text : text.slice(0, i);
    // Sent in order: the daemon queues raw keys per session in arrival order.
    for (const data of chunkKeys(keys)) {
      client.request({ type: 'send_keys', sessionId: session.id, data }).catch((e: Error) => out(`\r\n[send failed: ${sanitize(e.message, 200)}]\r\n`));
    }
    if (i !== -1) finish('detached');
  };

  try {
    if (isTTY) stdin.setRawMode(true);
    stdin.resume();
    const health = (await client.request({ type: 'health' })) as { lastSeq: number };
    const history = await collectSessionOutput(
      async (sinceSeq) => (await client.request({ type: 'replay', sinceSeq, limit: 1000 })) as { events: StoredEvent[]; hasMore: boolean },
      session.id,
      HISTORY_EVENTS,
      { startSeq: Math.max(0, health.lastSeq - HISTORY_SEQ_WINDOW) },
    );
    out(`[attached to ${session.id.slice(0, 8)} "${sanitize(session.title, 80)}" - Ctrl+] to detach]\r\n`);
    for (const e of history) show(e);
    live = true;
    for (const e of buffered) show(e);
    stdin.on('data', onData);
    return await done;
  } finally {
    stdin.off('data', onData);
    stdin.off('end', onStdinGone);
    stdin.off('close', onStdinGone);
    stdin.off('error', onStdinGone);
    opts.signal?.removeEventListener('abort', onAbort);
    offPush();
    offClose();
    // keepRaw: the caller re-enters raw mode right away (a false->true toggle drops the next keystroke on Windows ConPTY)
    // and restores it on exit.
    if (isTTY && !opts.keepRaw) {
      try {
        stdin.setRawMode(false);
      } catch {
        /* stdin already gone */
      }
    }
    // The session's program may have switched terminal modes (bracketed paste, win32 input, app cursor keys); undo them.
    out(TERMINAL_RESET);
  }
}
