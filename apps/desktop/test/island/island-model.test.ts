import { describe, expect, it } from 'vitest';
import type { MainToRenderer } from '../../src/shared/ipc';
import { approvalItems, countSessions, formatCountdown, needsAttention, summaryLines } from '../../src/renderer/island/model';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { SessionView, UiAction, UiState } from '../../src/renderer/state/types';
import { revealRect } from '../../src/renderer/canvas/viewport';

const sv = (id: string, status: SessionView['status'], over: Partial<SessionView> = {}): SessionView => ({
  id,
  nodeId: 'n',
  role: 'worker',
  status,
  createdAt: 1,
  updatedAt: 1,
  kind: 'pty',
  preset: 'shell',
  projectRoot: 'C:\\p',
  title: id,
  askingUser: status === 'waiting_user',
  ...over,
});
const push = (msg: unknown): MainToRenderer => ({ type: 'push', msg }) as MainToRenderer;
const at = (t: number, action: UiAction): UiAction => ({ type: 'ui:at', at: t, action });
const req = (id: string, expiresAt = 10_000, over: Record<string, unknown> = {}) => ({
  id,
  action: 'stop_session' as const,
  sessionId: 's1',
  summary: `parar ${id}`,
  createdAt: 1,
  expiresAt,
  ...over,
});

describe('island model', () => {
  it('counts running (starting+running), waiting and idle sessions; finished ones are not counted', () => {
    const c = countSessions([sv('a', 'running'), sv('b', 'starting'), sv('c', 'waiting_user'), sv('d', 'stalled'), sv('e', 'stalled'), sv('f', 'done'), sv('g', 'error')]);
    expect(c).toEqual({ running: 2, waiting: 1, idle: 2 });
  });

  it('brain sessions are not counted', () => {
    expect(countSessions([sv('a', 'running', { role: 'brain' })])).toEqual({ running: 0, waiting: 0, idle: 0 });
  });

  it('needs attention when an approval is pending, Claude asks, or a session waits', () => {
    const base: UiState = { ...initialState, sessions: { a: sv('a', 'running') } };
    expect(needsAttention(base, 100)).toBe(false);
    expect(needsAttention({ ...base, approvals: [req('r', 200)] }, 100)).toBe(true);
    expect(needsAttention({ ...base, approvals: [req('r', 50)] }, 100)).toBe(false);
    expect(needsAttention({ ...base, claudeAsks: [{ requestId: 'p', sessionId: 'a', tool: 'Bash', at: 1 }] }, 100)).toBe(true);
    expect(needsAttention({ ...base, sessions: { a: sv('a', 'waiting_user') } }, 100)).toBe(true);
  });

  it('approval items: pending, locally expired (briefly), and recent resolutions with their outcome', () => {
    const approvals = [req('p', 5000), req('x', 900)];
    const resolutions = [
      { requestId: 'ok', request: req('ok'), outcome: 'approved' as const, at: 800 },
      { requestId: 'old', request: req('old'), outcome: 'rejected' as const, at: -5000 },
    ];
    const items = approvalItems(approvals, resolutions, 1000, 2500);
    expect(items.map((i) => [i.request.id, i.phase])).toEqual([
      ['p', 'pending'],
      ['x', 'expired'],
      ['ok', 'approved'],
    ]);
    // long expired ones disappear
    expect(approvalItems([req('x', 900)], [], 900 + 2500, 2500)).toEqual([]);
  });

  it('a resolution wins over a stale pending copy of the same request', () => {
    const items = approvalItems([req('a')], [{ requestId: 'a', request: req('a'), outcome: 'rejected', at: 10 }], 20, 2500);
    expect(items.map((i) => [i.request.id, i.phase])).toEqual([['a', 'rejected']]);
  });

  it('formats the countdown', () => {
    expect(formatCountdown(65_000)).toBe('1:05');
    expect(formatCountdown(9_400)).toBe('0:10');
    expect(formatCountdown(-5)).toBe('0:00');
  });

  it('splits the summary in lines', () => {
    expect(summaryLines('a\nb')).toEqual(['a', 'b']);
    expect(summaryLines('')).toEqual(['']);
  });
});

describe('store additions for the island', () => {
  it('brain_request_resolved records the outcome (user approve/reject, timeout = expired) for feedback', () => {
    let s = reduce(initialState, at(10, push({ type: 'brain_request', request: req('a') })));
    s = reduce(s, at(11, push({ type: 'brain_request', request: req('b') })));
    s = reduce(s, at(12, push({ type: 'brain_request', request: req('c') })));
    s = reduce(s, at(20, push({ type: 'brain_request_resolved', requestId: 'a', approved: true, by: 'user' })));
    s = reduce(s, at(21, push({ type: 'brain_request_resolved', requestId: 'b', approved: false, by: 'user' })));
    s = reduce(s, at(22, push({ type: 'brain_request_resolved', requestId: 'c', approved: false, by: 'timeout' })));
    s = reduce(s, at(23, push({ type: 'brain_request_resolved', requestId: 'unknown', approved: true, by: 'user' })));
    expect(s.approvals).toEqual([]);
    expect(s.resolutions.map((r) => [r.requestId, r.outcome, r.at])).toEqual([
      ['a', 'approved', 20],
      ['b', 'rejected', 21],
      ['c', 'expired', 22],
    ]);
    expect(s.resolutions[0]?.request.summary).toBe('parar a');
  });

  it('resolutions are bounded and old ones are dropped', () => {
    let s = initialState;
    for (let i = 0; i < 40; i++) {
      s = reduce(s, at(i, push({ type: 'brain_request', request: req(`r${i}`) })));
      s = reduce(s, at(i, push({ type: 'brain_request_resolved', requestId: `r${i}`, approved: true, by: 'user' })));
    }
    expect(s.resolutions.length).toBeLessThanOrEqual(20);
    s = reduce(s, at(1_000_000, push({ type: 'brain_request', request: req('late', 2_000_000) })));
    s = reduce(s, at(1_000_000, push({ type: 'brain_request_resolved', requestId: 'late', approved: true, by: 'user' })));
    expect(s.resolutions.map((r) => r.requestId)).toEqual(['late']);
  });

  it('the summary keeps its line structure (shown exactly, line by line) but loses control characters', () => {
    const s = reduce(initialState, push({ type: 'brain_request', request: req('a', 10, { summary: 'linha 1\r\n\u001b[31mlinha 2\u001b[0m\u0007\n‮x' }) }));
    expect(s.approvals[0]?.summary).toBe('linha 1\nlinha 2\nx');
  });

  it('tabs in the approval text become a visible marker (not a silent space)', () => {
    const s = reduce(initialState, push({ type: 'brain_request', request: req('a', 10, { summary: 'a\tb' }) }));
    expect(s.approvals[0]?.summary).toBe('a⇥b');
  });

  it('ui:open_dialog / ui:close_dialog (quick actions; the dialogs come later)', () => {
    let s = reduce(initialState, { type: 'ui:open_dialog', kind: 'new_session' });
    expect(s.dialog).toEqual({ kind: 'new_session' });
    s = reduce(s, { type: 'ui:open_dialog', kind: 'register_project' });
    expect(s.dialog).toEqual({ kind: 'register_project' });
    s = reduce(s, { type: 'ui:close_dialog' });
    expect(s.dialog).toBeUndefined();
  });
});

describe('revealRect', () => {
  const screen = { w: 1000, h: 800 };
  const insets = { top: 64, bottom: 96 };
  it('keeps the viewport when the rect is already fully visible', () => {
    const v = { x: 0, y: 0, zoom: 1 };
    expect(revealRect(v, { x: 100, y: 100, w: 300, h: 200 }, screen, insets)).toBe(v);
  });
  it('centres an off-screen rect in the free area, keeping the zoom', () => {
    const v = { x: 0, y: 0, zoom: 0.5 };
    const r = revealRect(v, { x: 5000, y: 3000, w: 400, h: 200 }, screen, insets);
    expect(r.zoom).toBe(0.5);
    // centre of the rect lands at the centre of the area between the insets
    expect((5000 + 200) * 0.5 + r.x).toBeCloseTo(500);
    expect((3000 + 100) * 0.5 + r.y).toBeCloseTo(64 + (800 - 64 - 96) / 2);
  });
});
