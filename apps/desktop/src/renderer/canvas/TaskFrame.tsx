import { TASK_STATUS_LABEL, type Task } from '@jarbas/protocol';
import { memo, useRef } from 'react';
import { TaintedMark } from '../tasks/TaintedMark';
import type { Frame } from './frames';
import { snap } from './layout';

export interface TaskFrameProps {
  frame: Frame;
  task: Task;
  /** "projeto · branch". */
  label?: string;
  waiting: boolean;
  /** Current canvas zoom, read at drag time. */
  zoom(): number;
  /** A committed header drag (world px, unsnapped): the task's windows move by it. */
  onMove(taskId: number, members: readonly string[], dx: number, dy: number): void;
}

/**
 * A task's frame behind its windows: title, project · branch, status, "aguardando você" and the summary (React text
 * from the sanitized store). Dragging the header moves the frame and the windows' elements directly, then commits once.
 */
function TaskFrameImpl({ frame, task, label, waiting, zoom, onMove }: TaskFrameProps) {
  const el = useRef<HTMLDivElement>(null);
  const r = frame.rect;

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !el.current) return;
    e.preventDefault();
    e.stopPropagation();
    const node = el.current;
    const world = node.parentElement;
    const windows = frame.members
      .map((id) => world?.querySelector<HTMLElement>(`[data-window="${CSS.escape(id)}"]`) ?? null)
      .filter((n): n is HTMLElement => n !== null)
      .map((n) => ({ n, left: n.offsetLeft, top: n.offsetTop }));
    const start = { px: e.clientX, py: e.clientY };
    let d = { x: 0, y: 0 };
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    node.classList.add('is-dragging');
    const place = (dx: number, dy: number) => {
      node.style.transform = dx === 0 && dy === 0 ? '' : `translate(${dx}px, ${dy}px)`;
      for (const w of windows) {
        w.n.style.left = `${w.left + dx}px`;
        w.n.style.top = `${w.top + dy}px`;
      }
    };
    const move = (ev: PointerEvent) => {
      const z = zoom();
      d = { x: (ev.clientX - start.px) / z, y: (ev.clientY - start.py) / z };
      place(d.x, d.y);
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      node.classList.remove('is-dragging');
      // the elements show exactly what is committed (the snapped delta), even when it rounds to no move
      place(snap(d.x), snap(d.y));
      node.style.transform = '';
      if (snap(d.x) !== 0 || snap(d.y) !== 0) onMove(task.id, frame.members, d.x, d.y);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  return (
    <div
      ref={el}
      className={`jt-frame status-${task.status}${waiting ? ' is-waiting' : ''}`}
      data-frame={task.id}
      style={{ left: r.x, top: r.y, width: r.w, height: r.h }}
    >
      <div className="jt-frame-head" data-frame-head onPointerDown={startDrag} title="Arraste para mover a tarefa com as janelas">
        <div className="jt-frame-line">
          <span className="jt-frame-id">T{task.id}</span>
          <TaintedMark task={task} className="jt-frame-tainted" />
          <span className="jt-frame-title">{task.title}</span>
          <span className="jt-frame-status">{TASK_STATUS_LABEL[task.status]}</span>
          {waiting && <span className="jt-frame-waiting">aguardando você</span>}
        </div>
        <div className="jt-frame-line jt-frame-sub">
          {label && <span className="jt-frame-place">{label}</span>}
          {task.summary && <span className="jt-frame-summary">{task.summary}</span>}
        </div>
      </div>
    </div>
  );
}

export const TaskFrame = memo(TaskFrameImpl);
