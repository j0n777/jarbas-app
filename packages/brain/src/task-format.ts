import type { TaskErrorCode } from '@jarbas/core';
import {
  type SessionStatus,
  TASK_CARD_FIELDS,
  TASK_CARD_LABEL,
  TASK_NOTE_AUTHOR_LABEL,
  TASK_STATUS_LABEL,
  type Task,
  type TaskCard,
  type TaskCardField,
  type TaskNote,
  type TaskStatus,
} from '@jarbas/protocol';
import { excerpt } from './policy';

/** A task as the brain sees it: the stored task plus what the daemon derives (waiting, project name). */
export interface BrainTask {
  task: Task;
  /** "Aguardando você" (spec §3.1): derived from the linked sessions, never stored. */
  waiting: boolean;
  projectName: string | null;
}
export interface BrainTaskSession {
  id: string;
  title: string;
  preset: string;
  status: SessionStatus;
}
export interface BrainTaskDetail extends BrainTask {
  notes: TaskNote[];
  sessions: BrainTaskSession[];
}

/**
 * A refusal carries the TaskRepo error code when it has one: the tools then answer a fixed PT-BR reason
 * (TASK_REFUSE) and never relay `reason`; without a code, `reason` (PT-BR, never task text) is relayed bounded.
 */
export type PortResult<T extends object = object> = ({ ok: true } & T) | { ok: false; reason: string; code?: TaskErrorCode };

/** Whether the brain turn that makes a task write had read untrusted content (ASI06 provenance). */
export interface TaskWriteProvenance {
  tainted: boolean;
}

/** The daemon's task surface (TaskService.port()); every call is made on behalf of the brain. Reasons are PT-BR. */
export interface BrainTaskPort {
  create(input: { titulo: string; projectRoot?: string; objetivo?: string }, provenance: TaskWriteProvenance): PortResult<{ id: number }>;
  update(
    id: number,
    patch: { status?: TaskStatus; resumo?: string; cartao?: Partial<Record<TaskCardField, string>>; nota?: string },
    provenance: TaskWriteProvenance,
  ): PortResult;
  link(taskId: number, sessionId: string, provenance: TaskWriteProvenance): PortResult;
  list(filter: { status?: TaskStatus; projectRoot?: string; consulta?: string }): BrainTask[];
  get(id: number): BrainTaskDetail | undefined;
  focus(id: number | null): PortResult;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/*
 * Everything below is task text (untrusted). These helpers only flatten it to single lines; the caller always wraps
 * the result with untrusted() (a fresh nonce per block, body through neutralizeTags).
 */

/** How long since the last activity: "3d", "5h" or "agora". */
export function ageText(ms: number): string {
  if (ms >= DAY) return `${Math.floor(ms / DAY)}d`;
  if (ms >= HOUR) return `${Math.floor(ms / HOUR)}h`;
  return 'agora';
}

/** One line per task (listar_tarefas, the opening pack); the summary on an indented second line. */
export function taskLine(t: BrainTask, now: number): string {
  const parts = [`T${t.task.id}`, excerpt(t.task.title, 120), TASK_STATUS_LABEL[t.task.status]];
  if (t.waiting) parts.push('aguardando você');
  if (t.projectName) parts.push(`projeto: ${excerpt(t.projectName, 80)}`);
  if (t.task.branch) parts.push(`branch: ${excerpt(t.task.branch, 80)}`);
  parts.push(`atividade: ${ageText(Math.max(0, now - t.task.lastActivityAt))}`);
  const line = parts.join(' · ');
  const summary = excerpt(t.task.summary, 200);
  return summary ? `${line}\n  resumo: ${summary}` : line;
}

/** The filled card fields, one line each (lines inside a field joined with " / "). */
export function cardLines(card: TaskCard | null): string[] {
  if (!card) return [];
  const lines: string[] = [];
  for (const f of TASK_CARD_FIELDS) {
    const flat = card[f]
      .split('\n')
      .map((l) => excerpt(l, 400))
      .filter((l) => l.length > 0)
      .join(' / ');
    if (flat) lines.push(`  ${TASK_CARD_LABEL[f].toLowerCase()}: ${excerpt(flat, 400)}`);
  }
  return lines;
}

/** The `<tarefas_abertas>` body: every task's line; cards only for the `withCards` most recent (the list is by recency). */
export function openTasksBody(tasks: readonly BrainTask[], now: number, withCards = tasks.length): string {
  return tasks.map((t, i) => [taskLine(t, now), ...(i < withCards ? cardLines(t.task.card) : [])].join('\n')).join('\n');
}

export function formatTaskList(tasks: readonly BrainTask[], now: number): string {
  return tasks.map((t) => taskLine(t, now)).join('\n');
}

/** ver_tarefa: the line, the card, the sessions and the newest notes (oldest first). The caller wraps it (untrusted). */
export function formatTaskDetail(d: BrainTaskDetail, now: number, fmt: (ts: number) => string): string {
  const lines = [taskLine(d, now), ...cardLines(d.task.card)];
  if (d.sessions.length === 0) lines.push('sessões: nenhuma');
  else {
    lines.push('sessões:');
    for (const s of d.sessions) {
      lines.push(`- id: ${excerpt(s.id, 200)} | título: "${excerpt(s.title, 80)}" | preset: ${excerpt(s.preset, 64)} | status: ${s.status}`);
    }
  }
  if (d.notes.length === 0) lines.push('notas: nenhuma');
  else {
    lines.push('notas (mais antigas primeiro):');
    for (const n of d.notes) lines.push(`- [${fmt(n.ts)}] ${TASK_NOTE_AUTHOR_LABEL[n.author]}: ${excerpt(n.text, 500)}`);
  }
  return lines.join('\n');
}
