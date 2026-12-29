import { DeleteTaskResult, type ExportWindow, ExportResult, Task, TaskDetail, type TaskStatus } from '@jarbas/protocol';
import { z } from 'zod';
import { LONG_RPC_MS, type Rpc } from '../rpc';

/**
 * Task requests over the request channel (answers validated). The task routes answer at once on the daemon (nothing
 * queues behind a rotation); the export writes many files: LONG_RPC_MS. Its folder must come from the native picker
 * (main refuses any other).
 */
export const taskActions = (rpc: Rpc) => ({
  list: async (includeArchived: boolean) => z.array(Task).parse(await rpc.request({ type: 'list_tasks', includeArchived })),
  get: async (id: number) => TaskDetail.parse(await rpc.request({ type: 'get_task', id })),
  create: async (title: string, projectRoot?: string) =>
    Task.parse(await rpc.request({ type: 'create_task', title, ...(projectRoot !== undefined ? { projectRoot } : {}) })),
  rename: async (id: number, title: string) => Task.parse(await rpc.request({ type: 'update_task', id, title })),
  setStatus: async (id: number, status: TaskStatus) => Task.parse(await rpc.request({ type: 'update_task', id, status })),
  archive: async (id: number, archived: boolean, auto = false) =>
    Task.parse(await rpc.request({ type: 'archive_task', id, archived, ...(auto ? { auto: true } : {}) })),
  addNote: async (id: number, text: string) => Task.parse(await rpc.request({ type: 'add_task_note', id, text })),
  remove: async (id: number) => DeleteTaskResult.parse(await rpc.request({ type: 'delete_task', id })),
  link: async (taskId: number, sessionId: string) => Task.parse(await rpc.request({ type: 'link_session', taskId, sessionId })),
  unlink: async (taskId: number, sessionId: string) => Task.parse(await rpc.request({ type: 'unlink_session', taskId, sessionId })),
  exportObsidian: async (folder: string, windows: ExportWindow[]) =>
    ExportResult.parse(await rpc.request({ type: 'export_obsidian', folder, windows }, LONG_RPC_MS)),
});
export type TaskActions = ReturnType<typeof taskActions>;
