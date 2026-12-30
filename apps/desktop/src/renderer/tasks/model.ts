import { isClosedStatus, type Project, TASK_AUTO_ARCHIVE_MS, type Task } from '@jarbas/protocol';
import type { UiState } from '../state/types';

/** Not concluded nor cancelled (archived tasks are never in the state). */
export const openTasks = (tasks: readonly Task[]): Task[] => tasks.filter((t) => !isClosedStatus(t.status));

/**
 * "Aguardando você" (spec §3.1), derived like the daemon does and never stored: a linked session waits for the user
 * (status or a Claude permission ask) or has a live Jarbas request.
 */
export function taskWaiting(task: Task, state: Pick<UiState, 'sessions' | 'claudeAsks' | 'approvals'>, now: number): boolean {
  return task.sessionIds.some(
    (id) =>
      state.sessions[id]?.askingUser === true ||
      state.claudeAsks.some((a) => a.sessionId === id) ||
      state.approvals.some((r) => r.sessionId === id && r.expiresAt > now),
  );
}

/** A linked session is at work right now. */
export const taskRunning = (task: Task, state: Pick<UiState, 'sessions'>): boolean =>
  task.sessionIds.some((id) => state.sessions[id]?.status === 'running' || state.sessions[id]?.status === 'starting');

/** "● N tarefas", plus "· M aguardando" when some wait for the user. */
export const taskCountsLabel = ({ open, waiting }: { open: number; waiting: number }): string =>
  `● ${open} ${open === 1 ? 'tarefa' : 'tarefas'}${waiting > 0 ? ` · ${waiting} aguardando` : ''}`;

/** What taskCountsLabel shows. */
export function taskCounts(state: Pick<UiState, 'tasks' | 'sessions' | 'claudeAsks' | 'approvals'>, now: number): { open: number; waiting: number } {
  const open = openTasks(state.tasks);
  return { open: open.length, waiting: open.filter((t) => taskWaiting(t, state, now)).length };
}

/** Stale: `em_andamento` without activity for 14 days. The island archives these on its own (with "Desfazer"), never asking. */
export const staleTasks = (tasks: readonly Task[], now: number): Task[] =>
  tasks.filter((t) => t.status === 'em_andamento' && now - t.lastActivityAt >= TASK_AUTO_ARCHIVE_MS);

/** "projeto · branch" for a frame or a list row (either part may be missing). */
export function projectLabel(task: Task, projects: readonly Project[]): string | undefined {
  const name = task.projectRoot === null ? undefined : projects.find((p) => p.root === task.projectRoot)?.name;
  const parts = [name, task.branch ?? undefined].filter((p): p is string => p !== undefined && p !== '');
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
