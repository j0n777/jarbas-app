import { sanitize } from '@jarbas/client';
import { TASK_CARD_FIELDS, TASK_CARD_LABEL, TASK_NOTE_AUTHOR_LABEL, TASK_STATUS_LABEL, type Task, type TaskDetail } from '@jarbas/protocol';

/* Task texts may come from the brain after it read untrusted content: every one is sanitized before it is printed. */

export function formatTaskLine(t: Task): string {
  const extra = `${t.summary ? ` — ${sanitize(t.summary, 200)}` : ''}${t.archivedAt !== null ? ' (arquivada)' : ''}`;
  return `T${t.id}  ${TASK_STATUS_LABEL[t.status]}  ${sanitize(t.title, 120)}${extra}`;
}

export function formatTaskDetail({ task, notes }: TaskDetail): string[] {
  const out = [formatTaskLine(task)];
  if (task.projectRoot !== null) out.push(`  projeto: ${sanitize(task.cwd ?? task.projectRoot, 200)}${task.branch ? ` (${sanitize(task.branch, 120)})` : ''}`);
  for (const f of TASK_CARD_FIELDS) if (task.card?.[f]) out.push(`  ${TASK_CARD_LABEL[f]}: ${sanitize(task.card[f], 400)}`);
  if (task.sessionIds.length > 0) out.push(`  sessões: ${task.sessionIds.map((id) => sanitize(id.slice(0, 8))).join(', ')}`);
  for (const n of notes) out.push(`  - ${TASK_NOTE_AUTHOR_LABEL[n.author]}: ${sanitize(n.text, 500)}`);
  return out;
}
