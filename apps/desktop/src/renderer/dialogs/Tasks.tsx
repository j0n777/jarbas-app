import { sanitize } from '@jarbas/client';
import {
  type ExportResult,
  TASK_CARD_FIELDS,
  TASK_CARD_LABEL,
  TASK_NOTE_MAX,
  TASK_STATUS_LABEL,
  TASK_STATUSES,
  TASK_TITLE_MAX,
  isClosedStatus,
  type Task,
  type TaskDetail,
  type TaskStatus,
} from '@jarbas/protocol';
import { type FormEvent, type MouseEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { WindowGeometry } from '../canvas/geometry';
import { statusBadge } from '../canvas/status';
import { useIdActions } from '../island/useIdActions';
import { useNow } from '../island/useNow';
import { formatDay } from '../memory/model';
import { isRealClick } from '../real-click';
import { errMsg } from '../rpc';
import { cleanTask } from '../state/reducers';
import type { UiState } from '../state/types';
import { undoDeletes, useUndoDeletes } from '../undo/undo-delete';
import { UndoToasts } from '../undo/UndoToasts';
import type { TaskActions } from '../tasks/actions';
import { projectLabel, taskRunning, taskWaiting } from '../tasks/model';
import { TaintedMark } from '../tasks/TaintedMark';
import '../tasks/tasks.css';
import { Modal } from './Modal';
import './work.css';

const ENDED: ReadonlySet<string> = new Set(['done', 'stopped', 'error']);

export interface TasksDialogProps {
  state: UiState;
  actions: TaskActions;
  /** The native folder picker (main): the only way to choose the export folder. */
  pickFolder(): Promise<string | undefined>;
  geometry: WindowGeometry;
  /** Opened on this task (the island's "abrir o cartão"). */
  taskId?: number;
  onClose(): void;
  /** Bring a session's window into view. */
  onShowSession?(id: string): void;
  /** System mode: a finished session has no window to raise, so only live ones offer "Ver sessão". */
  liveSessionsOnly?: boolean;
  /** Only trusted events delete (tests turn it off: jsdom events are never trusted). */
  trustedOnly?: boolean;
}

export const TASK_DELETED_TEXT = (title: string) => `Tarefa “${title}” apagada (as notas e os vínculos somem; as sessões continuam).`;
/** The open groups of the list, in this order; concluded and cancelled tasks stay folded under them. */
const OPEN_GROUPS: readonly [TaskStatus, string][] = [
  ['em_andamento', 'Em andamento'],
  ['a_fazer', 'A fazer'],
  ['em_espera', 'Em espera'],
];
const AUTHOR = { user: 'você', jarbas: 'Jarbas', sistema: 'sistema' } as const;
const failed = (e: unknown) => `Falhou: ${sanitize(errMsg(e))}`;
/** The daemon's title limits, checked here only to spare a round trip (it checks again and its refusal is shown). */
function titleProblem(title: string): string | undefined {
  if (title === '') return 'Escreva um título.';
  if (title.length > TASK_TITLE_MAX) return `O título tem no máximo ${TASK_TITLE_MAX} caracteres.`;
  return undefined;
}
/** The dialog's one in-flight request: busy (disables the controls and Esc) and its failure. */
function useOperation() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const run = useCallback(<T,>(fn: () => Promise<T>, after?: (r: T) => void) => {
    setBusy(true);
    setError(undefined);
    fn().then(
      (r) => {
        if (!alive.current) return;
        setBusy(false);
        after?.(r);
      },
      (e: unknown) => {
        if (!alive.current) return;
        setBusy(false);
        setError(failed(e));
      },
    );
  }, []);
  return { busy, error, setError, run };
}
type Operation = ReturnType<typeof useOperation>;

/** "Tarefas": the user's side of spec §3.3 — create, rename, change status, archive, delete (one click, 30 s to undo), export. */
export function TasksDialog({ state, actions, pickFolder, geometry, taskId, onClose, onShowSession, liveSessionsOnly = false, trustedOnly = true }: TasksDialogProps) {
  const [selected, setSelected] = useState<number | undefined>(taskId);
  const op = useOperation();
  const show = (id: number | undefined) => {
    op.setError(undefined);
    setSelected(id);
  };
  return (
    <Modal title="Tarefas" onClose={onClose} busy={op.busy} className="jdlg-wide">
      {selected === undefined ? (
        <TaskListView state={state} actions={actions} pickFolder={pickFolder} geometry={geometry} op={op} onOpen={show} />
      ) : (
        <TaskCardView key={selected} id={selected} state={state} actions={actions} op={op} trustedOnly={trustedOnly} onBack={() => show(undefined)} liveSessionsOnly={liveSessionsOnly} {...(onShowSession ? { onShowSession } : {})} />
      )}
      <UndoToasts kind="tarefa" />
    </Modal>
  );
}

const fileCount = (n: number) => (n === 1 ? '1 arquivo' : `${n} arquivos`);
/** What the export did, in full: written, left alone (a file the export did not write sits there), failed. */
function exportSummary(r: ExportResult): { status: string; problem?: string } {
  let status = `Exportado: ${fileCount(r.files)} em ${sanitize(r.dir, 2048)}`;
  if (r.skipped > 0)
    status +=
      r.skipped === 1
        ? '. 1 arquivo não foi sobrescrito: já havia lá um arquivo que não é do Jarbas.'
        : `. ${r.skipped} arquivos não foram sobrescritos: já havia lá arquivos que não são do Jarbas.`;
  if (r.failed === 0) return { status };
  const problem =
    r.files === 0
      ? `A exportação falhou: nenhum arquivo pôde ser gravado (${fileCount(r.failed)} com erro).`
      : r.failed === 1
        ? 'Exportação parcial: 1 arquivo não pôde ser gravado; os outros foram gravados.'
        : `Exportação parcial: ${r.failed} arquivos não puderam ser gravados; os outros foram gravados.`;
  return { status, problem };
}

function TaskListView({
  state,
  actions,
  pickFolder,
  geometry,
  op,
  onOpen,
}: Pick<TasksDialogProps, 'state' | 'actions' | 'pickFolder' | 'geometry'> & { op: Operation; onOpen(id: number): void }) {
  const [title, setTitle] = useState('');
  const [root, setRoot] = useState('');
  const [exported, setExported] = useState<ExportResult | undefined>();
  const [showArchived, setShowArchived] = useState(false);
  const [archived, setArchived] = useState<Task[]>([]);
  // "Aguardando você" can end with a Jarbas request's expiry: the clock ticks while one is live.
  const now = useNow((n) => state.approvals.some((r) => r.expiresAt > n), Date.now);
  const { busy, setError, run } = op;
  const undo = useUndoDeletes('tarefa');
  const tasks = state.tasks.filter((t) => !undo.isHidden(t.id));

  useEffect(() => {
    if (!showArchived) return;
    let alive = true;
    actions.list(true).then(
      (all) => alive && setArchived(all.filter((t) => t.archivedAt !== null).map(cleanTask)),
      (e: unknown) => alive && setError(failed(e)),
    );
    return () => {
      alive = false;
    };
  }, [showArchived, actions, setError]);

  // On success the row leaves the list (the task comes back to the state through the daemon's push).
  const unarchive = useIdActions(
    async (id: number) => {
      await actions.archive(id, false);
      setArchived((xs) => xs.filter((x) => x.id !== id));
    },
    archived.map((t) => t.id),
    failed,
  );

  const create = (e: FormEvent) => {
    e.preventDefault();
    const t = title.trim();
    const problem = titleProblem(t);
    if (problem) return setError(problem);
    run(
      () => actions.create(t, root === '' ? undefined : root),
      () => setTitle(''),
    );
  };
  const exportNow = () => {
    setExported(undefined);
    run(
      async () => {
        const folder = await pickFolder();
        return folder === undefined ? undefined : actions.exportObsidian(folder, geometry.get());
      },
      (r) => setExported(r),
    );
  };
  const summary = exported && exportSummary(exported);
  const closed = tasks.filter((t) => isClosedStatus(t.status));
  const row = (t: Task) => {
    const place = projectLabel(t, state.projects);
    return (
      <li key={t.id}>
        <button type="button" className="jt-row jwk-open" aria-label={`Abrir ${t.title}`} disabled={busy} onClick={() => onOpen(t.id)}>
          <span className="jt-row-title">{t.title}</span>
          {taskWaiting(t, state, now) ? (
            <span className="jt-row-waiting">aguardando você</span>
          ) : (
            taskRunning(t, state) && <span className="jwk-chip is-busy">rodando</span>
          )}
          {place && <span className="jt-row-place">{place}</span>}
          <span className="jwk-chip">{TASK_STATUS_LABEL[t.status]}</span>
        </button>
      </li>
    );
  };

  return (
    <div className="jdlg-form">
      <form className="jdlg-row" onSubmit={create} noValidate>
        <input
          data-autofocus
          aria-label="Título da nova tarefa"
          placeholder="Nova tarefa"
          value={title}
          maxLength={TASK_TITLE_MAX * 2}
          disabled={busy}
          onChange={(e) => setTitle(e.target.value)}
        />
        <select aria-label="Projeto" value={root} disabled={busy} onChange={(e) => setRoot(e.target.value)}>
          <option value="">sem projeto</option>
          {state.projects.map((p) => (
            <option key={p.root} value={p.root}>
              {p.name}
            </option>
          ))}
        </select>
        <button type="submit" className="jdlg-btn primary" disabled={busy || title.trim() === ''}>
          Criar
        </button>
      </form>
      {op.error && (
        <p className="jdlg-error" role="alert">
          {op.error}
        </p>
      )}
      {tasks.length > 0 && (
        <div className="jt-list jwk-groups">
          {OPEN_GROUPS.map(([status, label]) => {
            const group = tasks.filter((t) => t.status === status);
            return (
              group.length > 0 && (
                <section key={status} aria-label={label}>
                  <h3 className="jwk-group">{label}</h3>
                  <ul>{group.map(row)}</ul>
                </section>
              )
            );
          })}
          {closed.length > 0 && (
            <details className="jdlg-more">
              <summary>Encerradas ({closed.length})</summary>
              <ul className="jdlg-more-body">{closed.map(row)}</ul>
            </details>
          )}
        </div>
      )}
      {tasks.length === 0 && <p className="jdlg-empty">Nenhuma tarefa. Escreva a primeira acima.</p>}
      <label className="jdlg-check">
        <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
        Mostrar arquivadas
      </label>
      {showArchived && (
        <div className="jt-archived" role="group" aria-label="Tarefas arquivadas">
          {archived.filter((t) => !undo.isHidden(t.id)).length === 0 && <p className="jdlg-hint">Nenhuma tarefa arquivada.</p>}
          {archived.filter((t) => !undo.isHidden(t.id)).map((t) => (
            <div key={t.id} className="jt-archived-item">
              <div className="jt-row">
                <span className="jt-row-title">{t.title}</span>
                <button type="button" className="jdlg-btn" aria-label={`Abrir ${t.title}`} disabled={busy} onClick={() => onOpen(t.id)}>
                  Abrir
                </button>
                <button
                  type="button"
                  className="jdlg-btn"
                  aria-label={`Desarquivar ${t.title}`}
                  disabled={busy || unarchive.inflight.has(t.id)}
                  onClick={() => unarchive.run(t.id)}
                >
                  Desarquivar
                </button>
              </div>
              {unarchive.errors[t.id] && (
                <p className="jdlg-error" role="alert">
                  {unarchive.errors[t.id]}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn" disabled={busy} onClick={exportNow}>
          Exportar para o Obsidian…
        </button>
      </div>
      {summary && (
        <p className="jdlg-ok" role="status">
          {summary.status}
        </p>
      )}
      {summary?.problem && (
        <p className="jdlg-error" role="alert">
          {summary.problem}
        </p>
      )}
    </div>
  );
}

function TaskCardView({
  id,
  state,
  actions,
  op,
  trustedOnly,
  onBack,
  onShowSession,
  liveSessionsOnly,
}: { id: number; state: UiState; actions: TaskActions; op: Operation; trustedOnly: boolean; onBack(): void; onShowSession?(id: string): void; liveSessionsOnly: boolean }) {
  const [detail, setDetail] = useState<TaskDetail | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  /** Changes made here: reloads the card without waiting for the task's push (an archived task gets none). */
  const [changes, setChanges] = useState(0);
  const reload = () => setChanges((n) => n + 1);
  /** The title last loaded: a reload replaces the name field only if the user did not edit it. */
  const loadedTitle = useRef<string | undefined>(undefined);
  const statusId = useId();
  const now = useNow((n) => state.approvals.some((r) => r.expiresAt > n), Date.now);
  const live = state.tasks.find((t) => t.id === id);
  const version = live?.updatedAt;
  const { busy, setError, run } = op;

  // (Re)load the card when it opens and whenever the task changes on the daemon (a push moved its updatedAt, or it
  // left/came back to the state: archived, unarchived, deleted).
  useEffect(() => {
    let alive = true;
    actions.get(id).then(
      (d) => {
        if (!alive) return;
        const task = cleanTask(d.task);
        setDetail({ task, notes: d.notes.map((n) => ({ ...n, text: sanitize(n.text, TASK_NOTE_MAX) })) });
        setLoadError(undefined);
        const before = loadedTitle.current;
        loadedTitle.current = task.title;
        setName((cur) => (before === undefined || cur === before ? task.title : cur));
      },
      (e: unknown) => alive && setLoadError(failed(e)),
    );
    return () => {
      alive = false;
    };
  }, [id, version, changes, actions]);

  if (!detail) {
    return (
      <div className="jdlg-form">
        {loadError ? (
          <p className="jdlg-error" role="alert">
            Não deu para abrir a tarefa. {loadError}
          </p>
        ) : (
          <p className="jdlg-hint">carregando…</p>
        )}
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn" disabled={busy} onClick={onBack}>
            Voltar
          </button>
        </div>
      </div>
    );
  }
  const t = detail.task;
  const card = t.card;
  const rename = () => {
    const title = name.trim();
    if (title === t.title) return;
    const problem = titleProblem(title);
    if (problem) return setError(problem);
    run(() => actions.rename(id, title), reload);
  };
  const addNote = () => {
    const text = note.trim();
    if (text === '') return;
    if (text.length > TASK_NOTE_MAX) return setError(`A nota tem no máximo ${TASK_NOTE_MAX} caracteres.`);
    run(
      () => actions.addNote(id, text),
      () => {
        setNote('');
        reload();
      },
    );
  };
  const sessionLabel = (sid: string) => state.sessions[sid]?.title || sanitize(sid, 200).slice(0, 8);
  const sessionState = (sid: string) => {
    if (taskWaiting({ ...t, sessionIds: [sid] }, state, now)) return 'aguardando você';
    const session = state.sessions[sid];
    return session ? statusBadge(session.status).label : 'encerrada';
  };

  return (
    <div className="jdlg-form">
      <div className="jdlg-row">
        <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onBack}>
          ← Todas
        </button>
        <span className="jt-id">T{t.id}</span>
        <TaintedMark task={t} className="jt-tainted" />
        {t.archivedAt !== null && <span className="jdlg-hint">arquivada</span>}
      </div>
      <form
        className="jdlg-row"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          rename();
        }}
      >
        <input aria-label="Título" value={name} maxLength={TASK_TITLE_MAX * 2} disabled={busy} onChange={(e) => setName(e.target.value)} />
        {name.trim() !== t.title && (
          <button type="submit" className="jdlg-btn primary" disabled={busy || name.trim() === ''}>
            Renomear
          </button>
        )}
      </form>
      <div className="jdlg-field">
        <label htmlFor={statusId}>Status</label>
        <select id={statusId} value={t.status} disabled={busy || t.archivedAt !== null} onChange={(e) => run(() => actions.setStatus(id, e.target.value as TaskStatus))}>
          {TASK_STATUSES.map((s) => (
            <option key={s} value={s}>
              {TASK_STATUS_LABEL[s]}
            </option>
          ))}
        </select>
      </div>
      {t.summary && <p className="jt-summary">{t.summary}</p>}
      {card && TASK_CARD_FIELDS.some((f) => card[f] !== '') && (
        <dl className="jt-card">
          {TASK_CARD_FIELDS.filter((f) => card[f] !== '').map((f) => (
            <div key={f}>
              <dt>{TASK_CARD_LABEL[f]}:</dt> <dd>{card[f]}</dd>
            </div>
          ))}
        </dl>
      )}
      <section aria-label="Sessões da tarefa">
        <div className="jdlg-label">Sessões</div>
        {t.sessionIds.length === 0 && <p className="jdlg-hint">Nenhuma sessão ligada.</p>}
        {t.sessionIds.map((sid) => (
          <div key={sid} className="jt-row">
            <span className="jt-row-title">{sessionLabel(sid)}</span>
            <span className="jwk-chip">{sessionState(sid)}</span>
            {onShowSession && state.sessions[sid] && !(liveSessionsOnly && ENDED.has(state.sessions[sid]!.status)) && (
              <button type="button" className="jdlg-btn" aria-label={`Ver a sessão ${sessionLabel(sid)}`} disabled={busy} onClick={() => onShowSession(sid)}>
                Ver sessão
              </button>
            )}
            <button
              type="button"
              className="jdlg-btn ghost"
              aria-label={`Desligar a sessão ${sessionLabel(sid)}`}
              disabled={busy}
              onClick={() => run(() => actions.unlink(id, sid), reload)}
            >
              Desligar
            </button>
          </div>
        ))}
      </section>
      <section aria-label="Notas da tarefa">
        <div className="jdlg-label">Notas</div>
        {detail.notes.length === 0 && <p className="jdlg-hint">Nenhuma nota.</p>}
        <ul className="jt-notes">
          {detail.notes.map((n) => (
            <li key={n.id}>
              <span className="jt-note-meta">
                {formatDay(n.ts)} · {AUTHOR[n.author]}
              </span>{' '}
              · {n.text}
            </li>
          ))}
        </ul>
        {t.archivedAt === null && (
          <form
            className="jdlg-row"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              addNote();
            }}
          >
            <input aria-label="Nova nota" placeholder="Nova nota" value={note} maxLength={TASK_NOTE_MAX * 2} disabled={busy} onChange={(e) => setNote(e.target.value)} />
            <button type="submit" className="jdlg-btn" disabled={busy || note.trim() === ''}>
              Adicionar nota
            </button>
          </form>
        )}
      </section>
      {op.error && (
        <p className="jdlg-error" role="alert">
          {op.error}
        </p>
      )}
      <div className="jdlg-buttons">
        <button
          type="button"
          className="jdlg-btn danger jwk-back"
          disabled={busy}
          onClick={(e) => {
            // ONE real click: the task leaves the lists now and the daemon deletes it after 30 s unless "Desfazer" comes first
            if (busy || !isRealClick(e, trustedOnly)) return;
            const target = t.id;
            undoDeletes.schedule('tarefa', target, TASK_DELETED_TEXT(t.title), () => actions.remove(target));
            onBack();
          }}
        >
          Apagar tarefa
        </button>
        <button type="button" className="jdlg-btn" disabled={busy} onClick={() => run(() => actions.archive(id, t.archivedAt === null))}>
          {t.archivedAt === null ? 'Arquivar' : 'Desarquivar'}
        </button>
      </div>
    </div>
  );
}
