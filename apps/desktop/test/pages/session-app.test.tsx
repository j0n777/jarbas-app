// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RENDERER_TYPES_FOR, SESSION_REQUEST_TYPES } from '../../src/main/windows/routing';
import type { TerminalProps } from '../../src/renderer/canvas/Terminal';
import { SESSION_SYNC, createSessionHost } from '../../src/renderer/pages/session/host';
import { sessionPageView } from '../../src/renderer/pages/session/model';
import { SessionApp } from '../../src/renderer/pages/session/SessionApp';
import { initialState } from '../../src/renderer/state/reducers';
import type { SessionView } from '../../src/renderer/state/types';
import type { JarbasApi, MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const info = (id: string, status: SessionView['status'] = 'running') => ({ id, nodeId: 'n', role: 'worker' as const, status, createdAt: 1, updatedAt: 1, kind: 'pty' as const, preset: 'shell', projectRoot: 'C:\\p', title: `sessão ${id}` });

const project = (root: string) => ({ root, displayRoot: root, realRoot: root, name: 'p', createdAt: 1 });

type Req =Extract<RendererToMainInput, { type: 'request' }>;
function fakeApi() {
  const sent: RendererToMainInput[] = [];
  const subs = new Set<(m: MainToRenderer) => void>();
  const api: JarbasApi = { send: (m) => void sent.push(m), on: (cb) => (subs.add(cb), () => subs.delete(cb)) };
  const deliver = (m: MainToRenderer) => act(() => subs.forEach((cb) => cb(m)));
  const requests = () => sent.filter((m): m is Req => m.type === 'request');
  const reqOf = (type: string) => requests().filter((m) => m.req.type === type);
  return { api, sent, deliver, of: (type: string) => sent.filter((m) => m.type === type), requests, reqOf };
}
const FakeTerminal = vi.fn((p: TerminalProps) => <div data-ui="fake-term" data-session={p.sessionId} data-live={String(p.live)} data-focused={String(p.focused)} data-input={String(p.inputEnabled ?? true)} />);

describe('sessionPageView', () => {
  it('waiting until the id and the list; gone once listed without it; ready with badge, liveness and autonomy', () => {
    expect(sessionPageView(initialState, undefined)).toEqual({ kind: 'waiting' });
    expect(sessionPageView({ ...initialState, listed: true }, 's1')).toEqual({ kind: 'gone' });
    const s: SessionView = { ...info('s1', 'waiting_user'), askingUser: true };
    const v = sessionPageView({ ...initialState, listed: true, sessions: { s1: s }, autonomy: { global: 'automatico', projects: {} } }, 's1');
    // the session rule (resolveSessionLevel): outside every registered project, never above "perguntar"
    expect(v).toMatchObject({ kind: 'ready', live: true, badge: { label: 'aguardando você' }, autonomy: 'perguntar' });
    expect(sessionPageView({ ...initialState, listed: true, sessions: { s1: s }, autonomy: { global: 'planejar', projects: {} } }, 's1')).toMatchObject({ autonomy: 'planejar' });
    expect(sessionPageView({ ...initialState, listed: true, sessions: { s1: s } }, 's1')).not.toHaveProperty('autonomy');
    // inside a registered project with its own level (M1: the page syncs list_projects too)
    const projects = [project('C:\\p')];
    expect(sessionPageView({ ...initialState, listed: true, sessions: { s1: s }, projects, autonomy: { global: 'perguntar', projects: { 'C:\\p': 'autonomo_total' } } }, 's1')).toMatchObject({ autonomy: 'autonomo_total' });
    expect(sessionPageView({ ...initialState, listed: true, sessions: { s1: s }, projects, autonomy: { global: 'automatico', projects: { 'C:\\p': 'planejar' } } }, 's1')).toMatchObject({ autonomy: 'planejar' });
    expect(sessionPageView({ ...initialState, listed: true, sessions: { s1: { ...s, status: 'done' } } }, 's1')).toMatchObject({ kind: 'ready', live: false, badge: { label: 'concluída' } });
  });
});

describe('SessionApp (spec §2: one native window = one session)', () => {
  it('asks main who it is (session:whoami) and syncs output first; shows a loading note until the id and the session arrive', async () => {
    const f = fakeApi();
    const host = createSessionHost(f.api);
    render(<SessionApp host={host} terminal={FakeTerminal} />);
    expect(f.sent.map((m) => m.type)).toEqual(['output:sync', 'session:whoami']);
    expect(screen.getByText('Carregando a sessão…')).toBeTruthy();
    await f.deliver({ type: 'session_id', sessionId: 's1' });
    expect(screen.getByText('Carregando a sessão…')).toBeTruthy();
    await f.deliver({ type: 'conn', state: 'open' });
    // the store re-lists on open; the answer (routed by main) brings the session
    const list = f.reqOf('list_sessions')[0]!;
    await f.deliver({ type: 'response', id: list.id, ok: true, result: [info('s1')] });
    expect(screen.getByText('sessão s1')).toBeTruthy();
    expect(screen.getByText('rodando')).toBeTruthy();
    expect(document.title).toBe('sessão s1');
    const term = document.querySelector('[data-ui="fake-term"]')!;
    expect(term.getAttribute('data-session')).toBe('s1');
    expect(term.getAttribute('data-live')).toBe('true');
  });

  it('a session continued from another tool shows "do Claude Code: <título>" on the bar: sanitized, cut to 60 characters, React text only; none without an origin', async () => {
    const f = fakeApi();
    const host = createSessionHost(f.api);
    render(<SessionApp host={host} terminal={FakeTerminal} />);
    await f.deliver({ type: 'session_id', sessionId: 's1' });
    await f.deliver({ type: 'conn', state: 'open' });
    const list = f.reqOf('list_sessions')[0]!;
    await f.deliver({ type: 'response', id: list.id, ok: true, result: [info('s1')] });
    expect(document.querySelector('.jw-origin')).toBeNull();
    const externalOrigin = { provider: 'claude' as const, externalId: 'abc', title: `<img src=x onerror=alert(1)>‮\n${'x'.repeat(200)}` };
    await f.deliver({ type: 'push', msg: { type: 'session_update', session: { ...info('s1'), externalOrigin } } });
    const el = document.querySelector('.jw-origin') as HTMLElement;
    expect(el.textContent!.startsWith('do Claude Code: <img src=x onerror=alert(1)>')).toBe(true);
    expect(el.textContent).not.toMatch(/[‮\n]/);
    expect(el.textContent!.length).toBe('do Claude Code: '.length + 60);
    expect(el.textContent!.endsWith('…')).toBe(true);
    expect(el.querySelector('img')).toBeNull();
  });

  it('"Parar" asks inline; only a real click sends stop_session; a finished session shows its badge and no Parar; a session gone from the list says so', async () => {
    const f = fakeApi();
    const host = createSessionHost(f.api);
    render(<SessionApp host={host} terminal={FakeTerminal} />);
    await f.deliver({ type: 'session_id', sessionId: 's1' });
    await f.deliver({ type: 'conn', state: 'open' });
    const list = f.reqOf('list_sessions')[0]!;
    await f.deliver({ type: 'response', id: list.id, ok: true, result: [info('s1')] });
    fireEvent.click(screen.getByRole('button', { name: 'Parar a sessão' }));
    const confirm = screen.getByRole('alertdialog');
    expect(confirm.textContent).toContain('Parar a sessão sessão s1?');
    fireEvent.click(screen.getByRole('button', { name: 'Parar' }), { detail: 0 });
    expect(f.reqOf('stop_session')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Parar' }), { detail: 1 });
    const stop = f.reqOf('stop_session')[0] as { req: { sessionId: string } };
    expect(stop.req.sessionId).toBe('s1');
    await f.deliver({ type: 'push', msg: { type: 'session_update', session: info('s1', 'stopped') } });
    expect(screen.getByText('parada')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Parar a sessão' })).toBeNull();
    expect(document.querySelector('[data-ui="fake-term"]')!.getAttribute('data-live')).toBe('false');
    // only a re-list without it (ui:sessions_loaded, the store's answer to list_sessions) drops the session
    await act(() => host.store.dispatch({ type: 'ui:sessions_loaded', sessions: [] }));
    expect(screen.getByText('Esta sessão não existe mais no Jarbas.')).toBeTruthy();
  });

  it('"Cancelar" (and Escape) close the inline confirmation without stopping', async () => {
    const f = fakeApi();
    const host = createSessionHost(f.api);
    render(<SessionApp host={host} terminal={FakeTerminal} />);
    await f.deliver({ type: 'session_id', sessionId: 's1' });
    await f.deliver({ type: 'conn', state: 'open' });
    await f.deliver({ type: 'response', id: f.reqOf('list_sessions')[0]!.id, ok: true, result: [info('s1')] });
    const termEl = () => document.querySelector('[data-ui="fake-term"]')!;
    expect(termEl().getAttribute('data-input')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Parar a sessão' }));
    // m4: while confirming the terminal neither has the keyboard nor sends input
    expect(termEl().getAttribute('data-focused')).toBe('false');
    expect(termEl().getAttribute('data-input')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(termEl().getAttribute('data-input')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Parar a sessão' }));
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // Escape reaches the confirmation even when the key goes to the terminal (xterm's textarea is not inside it)
    fireEvent.click(screen.getByRole('button', { name: 'Parar a sessão' }));
    fireEvent.keyDown(termEl(), { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(f.reqOf('stop_session')).toHaveLength(0);
  });

  it('m4: a failed stop_session shows the error line (sanitized); the session page gives Ctrl+J / Ctrl+N to the pty', async () => {
    const f = fakeApi();
    const host = createSessionHost(f.api);
    let term: TerminalProps | undefined;
    const Capturing = (p: TerminalProps) => ((term = p), <div data-ui="fake-term" />);
    render(<SessionApp host={host} terminal={Capturing} />);
    await f.deliver({ type: 'session_id', sessionId: 's1' });
    await f.deliver({ type: 'conn', state: 'open' });
    await f.deliver({ type: 'response', id: f.reqOf('list_sessions')[0]!.id, ok: true, result: [info('s1')] });
    expect(term!.reservedShortcuts).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Parar a sessão' }));
    fireEvent.click(screen.getByRole('button', { name: 'Parar' }), { detail: 1 });
    const stop = f.reqOf('stop_session')[0]!;
    await act(async () => {
      f.deliver({ type: 'response', id: stop.id, ok: false, error: 'o daemon recusou\u001b[31m' });
      await Promise.resolve();
    });
    const err = document.querySelector('.jw-error')!;
    expect(err.textContent).toContain('Falha ao parar a sessão');
    expect(err.textContent).toContain('o daemon recusou');
    expect(err.textContent).not.toContain('\u001b');
  });

  it('m2: the page\'s own output buffer survives a re-list (its state only ever has its own session)', async () => {
    const f = fakeApi();
    const host = createSessionHost(f.api);
    render(<SessionApp host={host} terminal={FakeTerminal} />);
    await f.deliver({ type: 'session_id', sessionId: 's1' });
    await f.deliver({ type: 'output:snapshot', sessionId: 's1', seq: 3, text: 'histórico' });
    await f.deliver({ type: 'conn', state: 'open' });
    await f.deliver({ type: 'response', id: f.reqOf('list_sessions')[0]!.id, ok: true, result: [info('s1')] });
    // reconnect: main filters the re-list to this window's own session, so the buffer is kept
    await f.deliver({ type: 'conn', state: 'reconnecting' });
    await f.deliver({ type: 'conn', state: 'open' });
    await f.deliver({ type: 'response', id: f.reqOf('list_sessions').at(-1)!.id, ok: true, result: [info('s1')] });
    const got: string[] = [];
    host.store.subscribeOutput('s1', (t) => got.push(t))();
    expect(got.join('')).toContain('histórico');
  });

  it('while the connection is not open the page says so over the terminal', async () => {
    const f = fakeApi();
    const host = createSessionHost(f.api);
    render(<SessionApp host={host} terminal={FakeTerminal} />);
    await f.deliver({ type: 'conn', state: 'reconnecting', detail: 'nova tentativa em 2 s' });
    expect(screen.getByText('Reconectando…')).toBeTruthy();
    expect(screen.getByText('nova tentativa em 2 s')).toBeTruthy();
  });
});

describe('session page (M2: it renders untrusted pty output, so it sends the least it needs)', () => {
  it('syncs only list_sessions, list_projects and get_autonomy — all of them allowed by main for a session window', () => {
    expect([...SESSION_SYNC].sort()).toEqual(['get_autonomy', 'list_projects', 'list_sessions']);
    for (const t of SESSION_SYNC) expect(SESSION_REQUEST_TYPES.has(t), t).toBe(true);
  });

  it('whole page: only the session kind\'s messages and requests leave it; startup and reconnect re-list exactly list_sessions + get_autonomy; every session id is main\'s session_id, never the query', async () => {
    // The query names another session: the page must never read it.
    window.history.replaceState(null, '', '/session.html?id=evil');
    let term: TerminalProps | undefined;
    const CapturingTerminal = (p: TerminalProps) => {
      term = p;
      return <div data-ui="fake-term" data-session={p.sessionId} />;
    };
    const f = fakeApi();
    const host = createSessionHost(f.api);
    render(<SessionApp host={host} terminal={CapturingTerminal} />);
    const storeReqs = () => f.requests().filter((m) => m.id.startsWith('state:')).map((m) => m.req.type).sort();

    // startup: before main answers whoami there is no terminal (nothing to type into, nothing to resize)
    await f.deliver({ type: 'conn', state: 'open' });
    expect(storeReqs()).toEqual(['get_autonomy', 'list_projects', 'list_sessions']);
    await f.deliver({ type: 'response', id: f.reqOf('list_sessions')[0]!.id, ok: true, result: [info('s1'), info('evil')] });
    await f.deliver({ type: 'response', id: f.reqOf('list_projects')[0]!.id, ok: true, result: [project('C:\\p')] });
    await f.deliver({ type: 'response', id: f.reqOf('get_autonomy')[0]!.id, ok: true, result: { global: 'perguntar', projects: { 'C:\\p': 'autonomo_total' } } });
    expect(term).toBeUndefined();
    expect(screen.getByText('Carregando a sessão…')).toBeTruthy();

    await f.deliver({ type: 'session_id', sessionId: 's1' });
    expect(term?.sessionId).toBe('s1');
    // M1: the registered project's own level, not the "outside every project" cap
    expect(document.querySelector('[data-level="autonomo_total"]')).toBeTruthy();

    // the terminal types and resizes (as the real Terminal does: rpc + its sessionId prop)
    void term!.rpc.request({ type: 'send_keys', sessionId: term!.sessionId, data: 'ls\r' }).catch(() => {});
    void term!.rpc.request({ type: 'resize_session', sessionId: term!.sessionId, cols: 100, rows: 30 }).catch(() => {});
    // pushes for this session keep the page live (no extra request)
    await f.deliver({ type: 'push', msg: { type: 'session_update', session: { ...info('s1'), updatedAt: 2 } } });

    // Parar: a real click on the strip, then on the confirmation
    fireEvent.click(screen.getByRole('button', { name: 'Parar a sessão' }), { detail: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Parar' }), { detail: 1 });

    // reconnect: the store re-lists only what the page shows
    const before = f.requests().length;
    await f.deliver({ type: 'conn', state: 'reconnecting', detail: 'nova tentativa em 1 s' });
    await f.deliver({ type: 'conn', state: 'open' });
    const after = f.requests().slice(before).map((m) => m.req.type).sort();
    expect(after).toEqual(['get_autonomy', 'list_projects', 'list_sessions']);

    // everything that left the page is allowed for a session window
    for (const m of f.sent) expect(RENDERER_TYPES_FOR.session.has(m.type), m.type).toBe(true);
    for (const m of f.requests()) expect(SESSION_REQUEST_TYPES.has(m.req.type), m.req.type).toBe(true);
    expect(f.of('session:whoami')).toHaveLength(1);
    // the session-scoped requests all name main's id, never the query's
    const scoped = f.requests().filter((m) => ['send_keys', 'resize_session', 'stop_session'].includes(m.req.type));
    expect(scoped.map((m) => m.req.type).sort()).toEqual(['resize_session', 'send_keys', 'stop_session']);
    for (const m of scoped) expect((m.req as { sessionId: string }).sessionId).toBe('s1');
    expect(JSON.stringify(f.sent)).not.toContain('evil');
    window.history.replaceState(null, '', '/');
  });
});
