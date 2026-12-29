import type { MainToRenderer } from '../../shared/ipc';

/** Window event (detail: session id) that asks the canvas to bring a session's window into view. */
export const SHOW_SESSION = 'jarbas:show-session';
export const showSession = (id: string): void => void window.dispatchEvent(new CustomEvent(SHOW_SESSION, { detail: id }));

export interface RoutineFocusDeps {
  /** Centre the task's frame and focus its first window; false when the task has no frame on screen. */
  reveal(taskId: number): boolean;
  /** A dialog is open (the user is in the middle of something). */
  dialogOpen(): boolean;
  /** Open the task's card in the Tarefas dialog. */
  openCard(taskId: number): void;
}

/**
 * Plan 3R: a routine's focus_task (main → renderer). Not user-initiated, so it never replaces a dialog the user has
 * open: a task with a frame is centred/focused; one without a frame opens its card only when no dialog is open.
 * (The island's click on a task is a different path and always opens the card.)
 */
export function onRoutineFocusTask(msg: MainToRenderer, deps: RoutineFocusDeps): void {
  if (msg.type !== 'focus_task') return;
  if (deps.reveal(msg.taskId)) return;
  if (!deps.dialogOpen()) deps.openCard(msg.taskId);
}
