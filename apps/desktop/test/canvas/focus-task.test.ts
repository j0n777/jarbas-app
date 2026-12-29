import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { onRoutineFocusTask } from '../../src/renderer/canvas/focus-task';

function deps(o: { frame: boolean; dialog: boolean }) {
  return { reveal: vi.fn(() => o.frame), dialogOpen: vi.fn(() => o.dialog), openCard: vi.fn() };
}

describe("a routine's focus_task in the canvas (Plan 3R)", () => {
  it('a task with a frame: centred/focused, no card', () => {
    const d = deps({ frame: true, dialog: true });
    onRoutineFocusTask({ type: 'focus_task', taskId: 7 }, d);
    expect(d.reveal).toHaveBeenCalledWith(7);
    expect(d.openCard).not.toHaveBeenCalled();
  });

  it('no frame and a dialog open: nothing (never replaces what the user has open)', () => {
    const d = deps({ frame: false, dialog: true });
    onRoutineFocusTask({ type: 'focus_task', taskId: 7 }, d);
    expect(d.openCard).not.toHaveBeenCalled();
  });

  it('no frame and no dialog: the Tarefas card opens', () => {
    const d = deps({ frame: false, dialog: false });
    onRoutineFocusTask({ type: 'focus_task', taskId: 7 }, d);
    expect(d.openCard).toHaveBeenCalledWith(7);
  });

  it('other messages: nothing', () => {
    const d = deps({ frame: false, dialog: false });
    onRoutineFocusTask({ type: 'layout:load' } as never, d);
    expect(d.reveal).not.toHaveBeenCalled();
    expect(d.openCard).not.toHaveBeenCalled();
  });

  it('Canvas wires it to the channel; the card opens as ui:open_dialog tasks; the island click path stays unconditional', () => {
    const src = readFileSync(new URL('../../src/renderer/canvas/Canvas.tsx', import.meta.url), 'utf8').replace(/\r?\n/g, '\n'); // line-ending-insensitive (CRLF checkouts)
    expect(src).toContain('api.on((msg) =>\n        onRoutineFocusTask(msg, {');
    expect(src).toContain("openCard: (taskId) => store.dispatch({ type: 'ui:open_dialog', kind: 'tasks', taskId })");
    expect(src).toContain("if (!revealTask(taskId)) store.dispatch({ type: 'ui:open_dialog', kind: 'tasks', taskId });");
  });
});
