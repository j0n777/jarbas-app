import type { Task } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import {
  arrangeLinked,
  arrangeMembers,
  clampToView,
  computeFrames,
  dropAskLive,
  contains,
  dropTarget,
  FRAME_GAP,
  FRAME_HEAD,
  FRAME_PAD,
  frameRect,
  intersects,
  moveMembers,
} from '../../src/renderer/canvas/frames';
import { createWindowGeometry } from '../../src/renderer/canvas/geometry';
import type { Windows, WinState } from '../../src/renderer/canvas/layout';

const win = (x: number, y: number, over: Partial<WinState> = {}): WinState => ({ x, y, w: 720, h: 420, z: 1, minimized: false, maximized: false, ...over });
const task = (id: number, sessionIds: string[]): Task => ({
  id, title: `T${id}`, projectRoot: null, cwd: null, branch: null, status: 'em_andamento', summary: '', card: null,
  createdAt: 1, updatedAt: 1, startedAt: 1, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: 1, sessionIds,
});

describe('frames are derived from the windows of each task', () => {
  it('bounding box of the windows plus padding, with the header on top', () => {
    expect(frameRect([win(0, 100), win(800, 100)])).toEqual({ x: -FRAME_PAD, y: 100 - FRAME_HEAD, w: 1520 + 2 * FRAME_PAD, h: 420 + FRAME_HEAD + FRAME_PAD });
  });

  it('one frame per task with a shown window; minimized and maximized windows do not count', () => {
    const wins: Windows = { a: win(0, 0), b: win(800, 0, { minimized: true }), c: win(0, 600, { maximized: true }), d: win(0, 1200) };
    const frames = computeFrames([task(1, ['a', 'b']), task(2, ['c']), task(3, ['x']), task(4, ['d'])], wins);
    expect(frames.map((f) => [f.taskId, f.members])).toEqual([
      [1, ['a']],
      [4, ['d']],
    ]);
  });

  it('dragging a frame moves its windows by the snapped delta (nothing else moves)', () => {
    const wins: Windows = { a: win(0, 0), b: win(800, 0), other: win(0, 900) };
    const moved = moveMembers(wins, ['a', 'b'], 100, 40);
    expect([moved.a!.x, moved.a!.y, moved.b!.x, moved.other!.x]).toEqual([108, 36, 908, 0]);
    expect(moveMembers(wins, ['a'], 3, -4)).toBe(wins);
  });

  it('linking lays the task windows side by side from the first one already in the task', () => {
    const wins: Windows = { a: win(36, 36), b: win(2000, 900) };
    const out = arrangeMembers(wins, ['a', 'b'], ['b'], []);
    expect([out.a!.x, out.a!.y]).toEqual([36, 36]);
    expect(out.b!.y).toBe(36);
    expect(out.b!.x).toBeGreaterThanOrEqual(36 + 720 + 9);
    expect(out.b!.x).toBeLessThanOrEqual(36 + 720 + FRAME_GAP);
  });

  it('a re-laid group moves down until its frame clears the other frames', () => {
    const wins: Windows = { a: win(0, 0), b: win(900, 0), o: win(1200, 0) };
    const obstacle = frameRect([win(1200, 0)]);
    const out = arrangeMembers(wins, ['a', 'b'], ['b'], [obstacle]);
    const rect = frameRect([out.a!, out.b!]);
    expect(intersects(rect, obstacle)).toBe(false);
    expect(out.a!.y).toBeGreaterThan(0);
  });

  it('drop: into another task frame → link; out of the frame it was in → unlink; a lonely window never unlinks', () => {
    const wins: Windows = { a: win(0, 0), b: win(800, 0), c: win(0, 1200), lone: win(0, 3000) };
    const tasks = [task(1, ['a', 'b']), task(2, ['c']), task(3, ['lone'])];
    const b0 = wins.b!;
    expect(dropTarget(tasks, { ...wins, b: win(10, 1210) }, 'b', b0)).toEqual({ kind: 'link', taskId: 2 });
    expect(dropTarget(tasks, { ...wins, b: win(5000, 5000) }, 'b', b0)).toEqual({ kind: 'unlink', taskId: 1 });
    expect(dropTarget(tasks, wins, 'b', b0)).toBeUndefined();
    expect(dropTarget(tasks, { ...wins, b: win(900, 0) }, 'b', b0)).toBeUndefined(); // still inside the frame it was in
    expect(dropTarget(tasks, { ...wins, lone: win(9000, 9000) }, 'lone', wins.lone!)).toBeUndefined();
    expect(dropTarget([task(2, ['c'])], { ...wins, x: win(10, 1210) }, 'x', win(5000, 0))).toEqual({ kind: 'link', taskId: 2 });
    expect(contains({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 10 })).toBe(true);
  });

  it('the geometry registry gives the shown windows to the export, bounded', () => {
    const g = createWindowGeometry();
    expect(g.get()).toEqual([]);
    g.set(() => ({ a: win(1.5, 2), m: win(0, 0, { minimized: true }) }));
    expect(g.get()).toEqual([{ sessionId: 'a', x: 1.5, y: 2, w: 720, h: 420 }]);
  });

  it('a drop question is live only while its session exists and its window is shown', () => {
    const wins: Windows = { a: win(0, 0), m: win(0, 0, { minimized: true }), x: win(0, 0, { maximized: true }) };
    const live = ['a', 'm', 'x'];
    expect(dropAskLive('a', wins, live)).toBe(true);
    expect(dropAskLive('a', wins, ['m', 'x'])).toBe(false); // session gone (closed / removed)
    expect(dropAskLive('m', wins, live)).toBe(false); // minimized
    expect(dropAskLive('x', wins, live)).toBe(false); // maximized
    expect(dropAskLive('gone', wins, ['gone'])).toBe(false); // no window
  });

  it('arranging after a link ignores the linked windows in other frames (the two-push intermediate state)', () => {
    // b was dropped next to c (task 2); the first push already has b in task 2, the second (b out of task 1) not yet
    const wins: Windows = { a: win(0, 0), b: win(400, 1150), c: win(36, 1080) };
    const tasks = [task(1, ['a', 'b']), task(2, ['c', 'b'])];
    const out = arrangeLinked(wins, tasks, 2, ['b']);
    expect([out.c!.x, out.c!.y]).toEqual([36, 1080]); // not pushed down by task 1's frame that still holds b
    expect(out.b!.y).toBe(1080);
    expect(out.b!.x).toBeGreaterThan(36 + 720);
    expect(out.a).toBe(wins.a);
  });

  it('arranging is skipped when the added window is hidden, or the task is unknown', () => {
    const wins: Windows = { b: win(2000, 900, { minimized: true }), c: win(36, 36) };
    expect(arrangeLinked(wins, [task(2, ['c', 'b'])], 2, ['b'])).toBe(wins);
    const wins2: Windows = { b: win(2000, 900, { maximized: true }), c: win(36, 36) };
    expect(arrangeLinked(wins2, [task(2, ['c', 'b'])], 2, ['b'])).toBe(wins2);
    expect(arrangeLinked(wins, [], 2, ['b'])).toBe(wins);
  });

  it('the drop question is kept inside the visible area', () => {
    const vis = { x: 0, y: 0, w: 1000, h: 800 };
    expect(clampToView({ x: 500, y: 300 }, vis, { w: 300, h: 60 })).toEqual({ x: 500, y: 300 });
    expect(clampToView({ x: 900, y: -500 }, vis, { w: 300, h: 60 })).toEqual({ x: 700, y: 0 });
    expect(clampToView({ x: -50, y: 9000 }, vis, { w: 300, h: 60 })).toEqual({ x: 0, y: 740 });
    expect(clampToView({ x: 5, y: 5 }, { x: 0, y: 0, w: 100, h: 20 }, { w: 300, h: 60 })).toEqual({ x: 0, y: 0 }); // smaller than the question
  });
});
