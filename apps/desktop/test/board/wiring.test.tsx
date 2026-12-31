// @vitest-environment jsdom
import type { SessionInfo } from '@jarbas/protocol';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { offerQuestion } from '../../src/renderer/board/Organizer';
import { Canvas, INSETS } from '../../src/renderer/canvas/Canvas';
import { createWindowGeometry } from '../../src/renderer/canvas/geometry';
import { Dialogs } from '../../src/renderer/dialogs/Dialogs';
import { FirstRunSessions } from '../../src/renderer/dialogs/FirstRunSessions';
import { createRpc } from '../../src/renderer/rpc';
import { Store } from '../../src/renderer/state/store';
import type { JarbasApi } from '../../src/shared/ipc';
import { boardOf, click, fakeBoard, fakeExternal, flush, item } from './fake';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  localStorage.clear();
});
beforeAll(() => {
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    disconnect() {}
  };
});

const api = { send: () => {}, on: () => () => {} } as unknown as JarbasApi;
const session = (id: string, status: string) => ({ id, nodeId: 'n', role: 'worker', status, createdAt: 1, updatedAt: 1, kind: 'claude', preset: 'shell', projectRoot: 'C:\\p', title: `sessão ${id}` }) as unknown as SessionInfo;

describe('the canvas', () => {
  it('shows the sidebar, keeps the windows beside it and brings a closed session back', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1400 });
    const store = new Store(() => {});
    store.handle({ type: 'conn', state: 'open' });
    store.handle({ type: 'push', msg: { type: 'session_update', session: session('a', 'done') } });
    const board = fakeBoard(boardOf({ items: [item('a', { ref: { source: 'jarbas', id: 'a' }, name: 'Janela a', agent: 'shell', resumable: undefined })] }));
    // the daemon still lists the finished session
    const listeners = new Set<(m: unknown) => void>();
    const daemon = {
      on: (cb: (m: unknown) => void) => (listeners.add(cb), () => listeners.delete(cb)),
      send: (m: { type: string; id: string; req?: { type: string } }) => {
        if (m.req?.type === 'list_sessions') queueMicrotask(() => listeners.forEach((cb) => cb({ type: 'response', id: m.id, ok: true, result: [session('a', 'done')] })));
      },
    } as unknown as JarbasApi;
    const view = render(<Canvas store={store} rpc={createRpc(daemon)} api={api} geometry={createWindowGeometry()} board={board.actions} external={fakeExternal()} />);
    await act(() => new Promise((r) => setTimeout(r, 1700))); // main never answers layout:load
    const rail = screen.getByRole('complementary', { name: 'Sessões' });
    expect(INSETS.left).toBe(268);
    const win = () => view.container.querySelector<HTMLElement>('[data-window]');
    await click(within(win()!).getByRole('button', { name: 'Fechar a janela' }));
    expect(win()).toBeNull();
    await click(within(rail).getByText('Janela a'));
    await flush();
    expect(win()).toBeTruthy();
    await click(within(rail).getByRole('button', { name: 'Recolher a lista de sessões' }));
    expect(INSETS.left).toBe(0);
  });
});

describe('the dialogs', () => {
  it('"sessions" is the list, and a session it cannot resume opens Sessões externas on it', async () => {
    const store = new Store(() => {});
    store.handle({ type: 'conn', state: 'open' });
    const board = fakeBoard(boardOf({ items: [item('x1', { name: 'De fora', resumable: false, ref: { source: 'codex', id: 'x1' }, agent: 'codex' })] }));
    const external = Object.assign(fakeExternal(), { list: vi.fn(async () => []), search: vi.fn(async () => ({ results: [] })) });
    render(<Dialogs store={store} rpc={createRpc(api)} geometry={createWindowGeometry()} board={board.actions} external={external} />);
    await act(async () => store.dispatch({ type: 'ui:open_dialog', kind: 'sessions' }));
    await flush();
    await click(within(screen.getByRole('dialog', { name: 'Sessões' })).getByText('De fora'));
    expect(store.getState().dialog).toEqual({ kind: 'external', externalRef: { provider: 'codex', externalId: 'x1' } });
  });
});

describe('the first run', () => {
  it('offers to organize once the sessions are known, and not before the consent', async () => {
    const board = fakeBoard(boardOf({ offer: 'new', items: Array.from({ length: 5 }, (_, n) => item(`s${n}`)) }));
    const external = fakeExternal(5);
    render(<FirstRunSessions external={external} board={board.actions} trustedOnly={false} />);
    await flush();
    expect(screen.queryByText(offerQuestion(5))).toBeNull();
    cleanup();
    external.indexStatus.mockResolvedValue({ mode: 'all', scanning: false, persisted: true, total: 5, byProvider: { claude: 5, codex: 0, opencode: 0 }, folders: [], scopeFolders: [] });
    render(<FirstRunSessions external={external} board={board.actions} trustedOnly={false} />);
    await flush();
    await flush();
    expect(screen.getByText(offerQuestion(5))).toBeTruthy();
  });
});
