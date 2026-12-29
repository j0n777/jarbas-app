/**
 * Task frames (spec 3M §3.3), pure: a frame has no size of its own — it is the bounding box of its task's shown
 * windows plus a margin, with the header on top (the geometry is the protocol's, shared with the exported
 * Jarbas.canvas). Linking lays the task's windows side by side clear of other frames.
 */
import { FRAME_HEAD, frameRect, type Task } from '@jarbas/protocol';
import { type Windows, type WinState, snap } from './layout';
import type { Point, Rect } from './viewport';

export { FRAME_HEAD, FRAME_PAD, frameRect } from '@jarbas/protocol';
/** Between windows laid side by side (half of it) and between a re-placed group and another frame. */
export const FRAME_GAP = 36;
const MAX_MOVES = 100;

export interface Frame {
  taskId: number;
  rect: Rect;
  /** The task's windows that are shown (not minimized, not maximized), in the task's order. */
  members: string[];
}

const shown = (wins: Windows, id: string): WinState | undefined => {
  const w = wins[id];
  return w && !w.minimized && !w.maximized ? w : undefined;
};

export function computeFrames(tasks: readonly Task[], wins: Windows): Frame[] {
  const out: Frame[] = [];
  for (const t of tasks) {
    const members = t.sessionIds.filter((id) => shown(wins, id) !== undefined);
    if (members.length === 0) continue;
    out.push({ taskId: t.id, members, rect: frameRect(members.map((id) => wins[id]!)) });
  }
  return out;
}

export const contains = (r: Rect, p: Point): boolean => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
export const intersects = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const center = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** Dragging a frame drags its windows: everyone moves by the same delta, snapped to the grid. */
export function moveMembers(wins: Windows, members: readonly string[], dx: number, dy: number): Windows {
  const sx = snap(dx);
  const sy = snap(dy);
  if (sx === 0 && sy === 0) return wins;
  const out = { ...wins };
  for (const id of members) {
    const w = out[id];
    if (w) out[id] = { ...w, x: w.x + sx, y: w.y + sy };
  }
  return out;
}

/**
 * Lays the task's shown windows side by side after a link: a row starting where the first window already in the task
 * is (or the first added one), then moved down until its frame clears every other frame — so frames do not overlap.
 */
export function arrangeMembers(wins: Windows, members: readonly string[], added: readonly string[], obstacles: readonly Rect[]): Windows {
  const ids = members.filter((id) => shown(wins, id) !== undefined);
  if (ids.length === 0) return wins;
  const anchorId = ids.find((id) => !added.includes(id)) ?? ids[0]!;
  const anchor = wins[anchorId]!;
  const order = [anchorId, ...ids.filter((id) => id !== anchorId).sort((a, b) => wins[a]!.x - wins[b]!.x || a.localeCompare(b))];
  const out: Windows = { ...wins };
  let y = anchor.y;
  const place = () => {
    let x = anchor.x;
    for (const id of order) {
      const w = out[id]!;
      // a row at the anchor's own height keeps it there (it may sit off the grid, stopped by the bottom bar)
      out[id] = { ...w, x: snap(x), y: y === anchor.y ? y : snap(y) };
      x += w.w + FRAME_GAP / 2;
    }
  };
  place();
  for (let i = 0; i < MAX_MOVES; i++) {
    const rect = frameRect(order.map((id) => out[id]!));
    const hit = obstacles.find((o) => intersects(rect, o));
    if (!hit) break;
    y = hit.y + hit.h + FRAME_GAP + FRAME_HEAD;
    place();
  }
  return out;
}

export type DropTarget = { kind: 'link' | 'unlink'; taskId: number };

/**
 * What dropping a window where it is now means (spec §3.3): its centre inside another task's frame → link to it;
 * outside the frame it was in before the drag (its task's other windows plus its own `before` rect) → unlink. A task's
 * only window never leaves its frame by dragging (the frame follows it; unlink it in the Tarefas dialog).
 */
export function dropTarget(tasks: readonly Task[], wins: Windows, sessionId: string, before: Rect): DropTarget | undefined {
  const w = shown(wins, sessionId);
  if (!w) return undefined;
  const others: Windows = { ...wins };
  delete others[sessionId];
  const frames = computeFrames(tasks, others);
  const c = center(w);
  const own = tasks.find((t) => t.sessionIds.includes(sessionId));
  const into = [...frames].reverse().find((f) => f.taskId !== own?.id && contains(f.rect, c));
  if (into) return { kind: 'link', taskId: into.taskId };
  if (!own) return undefined;
  const mates = frames.find((f) => f.taskId === own.id);
  if (!mates) return undefined;
  const was = frameRect([...mates.members.map((id) => others[id]!), before]);
  return contains(was, c) ? undefined : { kind: 'unlink', taskId: own.id };
}

/**
 * Re-lays a task's windows after `added` were linked to it. The other frames are obstacles, but without the windows
 * of this task: a link to another task arrives as two pushes (target with the session, then the source without it), and
 * on the intermediate state the source frame still holds the moved window. Nothing moves when no added window is shown
 * (minimized/maximized) or the task is unknown.
 */
export function arrangeLinked(wins: Windows, tasks: readonly Task[], taskId: number, added: readonly string[]): Windows {
  const t = tasks.find((x) => x.id === taskId);
  if (!t) return wins;
  const shownAdded = added.filter((id) => t.sessionIds.includes(id) && shown(wins, id) !== undefined);
  if (shownAdded.length === 0) return wins;
  const mine = new Set(t.sessionIds);
  const others = tasks.filter((o) => o.id !== taskId).map((o) => ({ ...o, sessionIds: o.sessionIds.filter((id) => !mine.has(id)) }));
  const obstacles = computeFrames(others, wins).map((f) => f.rect);
  return arrangeMembers(wins, t.sessionIds, shownAdded, obstacles);
}

/** A drop question still means something only while its session exists and its window is shown. */
export function dropAskLive(sessionId: string, wins: Windows, liveSessionIds: readonly string[]): boolean {
  return liveSessionIds.includes(sessionId) && shown(wins, sessionId) !== undefined;
}

/** `p` moved so a box of `size` (world units) starting there stays inside `view` (its top-left wins when too small). */
export function clampToView(p: Point, view: Rect, size: { w: number; h: number }): Point {
  const x = Math.max(view.x, Math.min(p.x, view.x + view.w - size.w));
  const y = Math.max(view.y, Math.min(p.y, view.y + view.h - size.h));
  return { x, y };
}
