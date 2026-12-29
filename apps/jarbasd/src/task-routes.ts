import type { ClientMessage, ExportResult, ExportWindow } from '@jarbas/protocol';
import type { TaskService } from './task-service';

export type TaskMessage = Extract<
  ClientMessage,
  {
    type:
      | 'list_tasks'
      | 'get_task'
      | 'create_task'
      | 'update_task'
      | 'archive_task'
      | 'delete_task'
      | 'add_task_note'
      | 'link_session'
      | 'unlink_session'
      | 'export_obsidian';
  }
>;

export interface TaskRouteDeps {
  tasks: TaskService;
  exportObsidian(folder: string, windows: readonly ExportWindow[]): ExportResult;
}

/** Control-only task messages (spec 3M §6; the server's capability check runs first). Errors are PT-BR. */
export function handleTaskMessage(msg: TaskMessage, d: TaskRouteDeps): unknown {
  switch (msg.type) {
    case 'list_tasks':
      return d.tasks.list(msg.includeArchived === true);
    case 'get_task':
      return d.tasks.get(msg.id);
    case 'create_task':
      return d.tasks.create('user', {
        title: msg.title,
        ...(msg.projectRoot !== undefined ? { projectRoot: msg.projectRoot } : {}),
        ...(msg.notes !== undefined ? { notes: msg.notes } : {}),
      });
    case 'update_task':
      return d.tasks.update('user', msg.id, {
        ...(msg.title !== undefined ? { title: msg.title } : {}),
        ...(msg.status !== undefined ? { status: msg.status } : {}),
      });
    case 'archive_task':
      return d.tasks.archive(msg.id, msg.archived, msg.auto === true);
    case 'delete_task':
      return d.tasks.delete(msg.id);
    case 'add_task_note':
      return d.tasks.update('user', msg.id, { note: msg.text });
    case 'link_session':
      return d.tasks.link('user', msg.taskId, msg.sessionId);
    case 'unlink_session':
      return d.tasks.unlink(msg.taskId, msg.sessionId);
    case 'export_obsidian':
      return d.exportObsidian(msg.folder, msg.windows);
  }
}
