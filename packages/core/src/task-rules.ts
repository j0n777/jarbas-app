import {
  TASK_CARD_FIELD_MAX,
  TASK_CARD_FIELDS,
  TASK_CARD_MAX,
  TASK_NOTE_MAX,
  TASK_SUMMARY_MAX,
  TASK_TITLE_MAX,
  type TaskCard,
  type TaskCardField,
} from '@jarbas/protocol';
import { redact } from './redact';
import { stripControl } from './text';

export type TaskTextResult = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Control and invisible characters out first (so an ANSI escape or a zero-width space cannot split a secret past
 * the redaction, same order as cleanMessageText), then secrets redacted.
 */
const scrub = (raw: string): string => redact(stripControl(raw));

/**
 * One line: scrubbed, all whitespace collapsed, then redacted again (joining the lines can complete a pattern that
 * stops at a line break), trimmed. Lengths are UTF-16 units, as the protocol schemas count them; nothing is
 * truncated, so a surrogate pair is never split.
 */
const oneLine = (raw: string): string => redact(scrub(raw).replace(/\s+/g, ' ')).trim();

export function cleanTaskTitle(raw: string): TaskTextResult {
  const text = oneLine(raw);
  if (text.length === 0) return { ok: false, reason: 'título vazio' };
  if (text.length > TASK_TITLE_MAX) return { ok: false, reason: `o título tem ${text.length} caracteres (máximo ${TASK_TITLE_MAX})` };
  return { ok: true, text };
}

/** One line; empty is allowed (clears the summary). */
export function cleanTaskSummary(raw: string): TaskTextResult {
  const text = oneLine(raw);
  if (text.length > TASK_SUMMARY_MAX) return { ok: false, reason: `o resumo tem ${text.length} caracteres (máximo ${TASK_SUMMARY_MAX})` };
  return { ok: true, text };
}

export function cleanTaskNote(raw: string): TaskTextResult {
  const text = oneLine(raw);
  if (text.length === 0) return { ok: false, reason: 'nota vazia' };
  if (text.length > TASK_NOTE_MAX) return { ok: false, reason: `a nota tem ${text.length} caracteres (máximo ${TASK_NOTE_MAX})` };
  return { ok: true, text };
}

/** A card field keeps its lines: spaces/tabs collapsed per line, at most one blank line in a row, trimmed. */
export function cleanCardField(raw: string): string {
  return scrub(raw)
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const EMPTY_CARD: TaskCard = Object.freeze({ objetivo: '', decisoes: '', progresso: '', proximos_passos: '' });

/** A partial card over the current one (fields cleaned); refused over 400 per field or 1 200 in total (spec §3.1). */
export function mergeTaskCard(
  current: TaskCard | null,
  patch: Partial<Record<TaskCardField, string>>,
): { ok: true; card: TaskCard } | { ok: false; reason: string } {
  const card: TaskCard = { ...(current ?? EMPTY_CARD) };
  for (const f of TASK_CARD_FIELDS) {
    const raw = patch[f];
    if (raw === undefined) continue;
    const v = cleanCardField(raw);
    if (v.length > TASK_CARD_FIELD_MAX) return { ok: false, reason: `o campo ${f} tem ${v.length} caracteres (máximo ${TASK_CARD_FIELD_MAX})` };
    card[f] = v;
  }
  const total = TASK_CARD_FIELDS.reduce((n, f) => n + card[f].length, 0);
  if (total > TASK_CARD_MAX) return { ok: false, reason: `o cartão ficaria com ${total} caracteres (máximo ${TASK_CARD_MAX}) — resuma` };
  return { ok: true, card };
}
