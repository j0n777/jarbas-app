import { z } from 'zod';

/** Limits shared by the daemon, the console and the desktop (spec 3M §3). */
export const TASK_TITLE_MAX = 120;
export const TASK_SUMMARY_MAX = 200;
export const TASK_CARD_FIELD_MAX = 400;
export const TASK_CARD_MAX = 1200;
export const TASK_NOTE_MAX = 500;
export const TASK_MAX_ACTIVE = 50;
export const TASK_MAX_NOTES = 200;
/** An `em_andamento` task without activity for this long is archived by the app on its own (with "Desfazer"; no question). */
export const TASK_AUTO_ARCHIVE_MS = 14 * 24 * 60 * 60_000;
/** Raw title a client may send; the daemon cleans it and enforces TASK_TITLE_MAX with a PT-BR reason. */
export const TASK_INPUT_MAX = 1000;
/** Newest notes shown with a task (ver_tarefa, get_task). */
export const TASK_NOTES_SHOWN = 20;
/** Open tasks carried by the opening pack (spec §1.3). */
export const PACK_TASKS = 8;

const id = z.number().int().positive();
const ts = z.number().int().nonnegative();
const sessionId = z.string().min(1).max(200);
const fsPath = z.string().min(1).max(1024);

export const TaskStatus = z.enum(['a_fazer', 'em_andamento', 'em_espera', 'concluida', 'cancelada']);
export type TaskStatus = z.infer<typeof TaskStatus>;
export const TASK_STATUSES: readonly TaskStatus[] = TaskStatus.options;
export const TASK_STATUS_LABEL: Readonly<Record<TaskStatus, string>> = {
  a_fazer: 'a fazer',
  em_andamento: 'em andamento',
  em_espera: 'em espera',
  concluida: 'concluída',
  cancelada: 'cancelada',
};
/** Concluded or cancelled: not active (the 50-active limit and the opening pack skip them). */
export const isClosedStatus = (s: TaskStatus): boolean => s === 'concluida' || s === 'cancelada';

const cardField = z.string().max(TASK_CARD_FIELD_MAX);
/** The resumption card (spec §3.1): four fields, each ≤ 400, ≤ 1 200 in total (checked by the daemon). */
export const TaskCard = z.strictObject({ objetivo: cardField, decisoes: cardField, progresso: cardField, proximos_passos: cardField });
export type TaskCard = z.infer<typeof TaskCard>;
export type TaskCardField = keyof TaskCard;
export const TASK_CARD_FIELDS: readonly TaskCardField[] = ['objetivo', 'decisoes', 'progresso', 'proximos_passos'];
export const TASK_CARD_LABEL: Readonly<Record<TaskCardField, string>> = {
  objetivo: 'Objetivo',
  decisoes: 'Decisões',
  progresso: 'Progresso',
  proximos_passos: 'Próximos passos',
};

export const Task = z.object({
  id,
  title: z.string().min(1).max(TASK_TITLE_MAX),
  /** Canonical root of a registered project (ProjectsRepo key), or null. */
  projectRoot: fsPath.nullable(),
  /** Where the branch is read (the project's real root). */
  cwd: fsPath.nullable(),
  branch: z.string().min(1).max(200).nullable(),
  status: TaskStatus,
  summary: z.string().max(TASK_SUMMARY_MAX),
  card: TaskCard.nullable(),
  createdAt: ts,
  updatedAt: ts,
  startedAt: ts.nullable(),
  doneAt: ts.nullable(),
  cancelledAt: ts.nullable(),
  archivedAt: ts.nullable(),
  lastActivityAt: ts,
  sessionIds: z.array(sessionId).max(200),
  /**
   * ASI06 provenance (security review 3M-2): present (true) once the brain wrote text into this task (title, summary,
   * card, note) or linked a session to it during a turn that had read untrusted content. It never clears (the task's
   * text may still carry that content); deleting the task is the only way out. Absent: no such write.
   */
  taintedWrite: z.literal(true).optional(),
});
export type Task = z.infer<typeof Task>;

export const TaskNoteAuthor = z.enum(['user', 'jarbas', 'sistema']);
export type TaskNoteAuthor = z.infer<typeof TaskNoteAuthor>;
/** Who wrote a note, as the brain (ver_tarefa) and the Obsidian export show it. */
export const TASK_NOTE_AUTHOR_LABEL: Readonly<Record<TaskNoteAuthor, string>> = { user: 'Usuário', jarbas: 'Jarbas', sistema: 'sistema' };
export const TaskNote = z.object({ id, taskId: id, ts, author: TaskNoteAuthor, text: z.string().min(1).max(TASK_NOTE_MAX) });
export type TaskNote = z.infer<typeof TaskNote>;

/** Result of get_task: the task and its newest notes, oldest first. */
export const TaskDetail = z.object({ task: Task, notes: z.array(TaskNote).max(TASK_NOTES_SHOWN) });
export type TaskDetail = z.infer<typeof TaskDetail>;

export const TaskChange = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('upsert'), task: Task }),
  z.object({ kind: z.literal('deleted'), id }),
]);
export type TaskChange = z.infer<typeof TaskChange>;

const coord = z.number().finite().min(-1_000_000).max(1_000_000);
const side = z.number().finite().min(50).max(10_000);
/** A window as the canvas shows it, for the exported Jarbas.canvas (the daemon keeps no window geometry). */
export const ExportWindow = z.strictObject({ sessionId, x: coord, y: coord, w: side, h: side });
export type ExportWindow = z.infer<typeof ExportWindow>;

/**
 * Result of export_obsidian: the `<pasta>/Jarbas` directory written, how many files, how many targets were left
 * untouched because a file the export did not write (no Jarbas marker) already sits there, and how many could not be
 * written (a partial export: the others were still written).
 */
export const ExportResult = z.object({
  dir: z.string().min(1).max(2048),
  files: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative().default(0),
  failed: z.number().int().nonnegative().default(0),
});
export type ExportResult = z.infer<typeof ExportResult>;

export const DeleteTaskResult = z.object({ notes: z.number().int().nonnegative(), sessions: z.number().int().nonnegative() });
export type DeleteTaskResult = z.infer<typeof DeleteTaskResult>;
