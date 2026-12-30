import { TASK_STATUS_LABEL, type Task } from '@jarbas/protocol';
import type { UiState } from '../state/types';
import { projectLabel, taskWaiting } from '../tasks/model';

export interface TaskListProps {
  tasks: readonly Task[];
  state: Pick<UiState, 'sessions' | 'claudeAsks' | 'approvals' | 'projects'>;
  now: number;
  onOpen(taskId: number): void;
}

/** The island's open tasks: title, status, "aguardando você", project · branch (React text from the sanitized store). */
export function TaskList({ tasks, state, now, onOpen }: TaskListProps) {
  return (
    <ul className="ip-list ji-tasks">
      {tasks.map((t) => {
        const waiting = taskWaiting(t, state, now);
        const place = projectLabel(t, state.projects);
        return (
          <li key={t.id}>
            <button
              type="button"
              className={`ip-item ji-task${waiting ? ' is-waiting' : ''}`}
              aria-label={`Tarefa ${t.title}, ${TASK_STATUS_LABEL[t.status]}${waiting ? ', aguardando você' : ''}`}
              onClick={() => onOpen(t.id)}
            >
              <span className="ji-task-title">{t.title}</span>
              <span className="ji-task-status">{TASK_STATUS_LABEL[t.status]}</span>
              {waiting && <span className="ji-task-waiting">aguardando você</span>}
              {place && <span className="ji-task-place">{place}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
