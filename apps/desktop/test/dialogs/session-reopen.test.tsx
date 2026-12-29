// @vitest-environment jsdom
import { RESTART_LOST_MESSAGE } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWindow, type WindowActions } from '../../src/renderer/canvas/SessionWindow';
import type { Rpc } from '../../src/renderer/rpc';
import type { SessionView } from '../../src/renderer/state/types';

// the terminal (xterm) is not under test here
vi.mock('../../src/renderer/canvas/Terminal', () => ({ Terminal: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const session = (over: Partial<SessionView> = {}): SessionView => ({
  id: 's1',
  nodeId: 'n1',
  role: 'worker',
  status: 'stopped',
  createdAt: 1,
  updatedAt: 1,
  kind: 'pty',
  preset: 'shell',
  projectRoot: 'C:\\proj',
  title: 'Terminal do site',
  askingUser: false,
  lastError: RESTART_LOST_MESSAGE,
  ...over,
});
const actions: WindowActions = { focus: vi.fn(), move: vi.fn(), resize: vi.fn(), minimize: vi.fn(), toggleMaximize: vi.fn(), stop: vi.fn(), close: vi.fn() };
function mount(s: SessionView, request: Rpc['request'] = vi.fn(async () => ({}))) {
  const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
  render(<SessionWindow session={s} win={{ x: 0, y: 0, w: 720, h: 420, z: 1, minimized: false, maximized: false }} focused zoom={() => 1} actions={actions} rpc={rpc} subscribeOutput={() => () => {}} />);
  return { request };
}
const flush = () =>
  act(async () => {
    await Promise.resolve();
  });

describe('a terminal that closed when the Jarbas restarted', () => {
  it('says so and one click opens the same preset again in the same folder', async () => {
    const t = mount(session());
    expect(screen.getByText(/o terminal fechou quando o Jarbas reiniciou — abrir de novo nesta pasta\?/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reabrir' }));
    await flush();
    // only the session's id travels: the daemon decides the folder (its worktree when it is still a valid one)
    expect(t.request).toHaveBeenCalledWith({ type: 'reopen_session', sessionId: 's1' });
    expect(screen.queryByRole('button', { name: 'Reabrir' })).toBeNull();
  });

  it('says where it opened: in the isolated branch, or (when the worktree is gone or invalid) in the project, in PT-BR; nothing for a plain session', async () => {
    const note = async (worktree: string) => {
      mount(session(), vi.fn(async () => ({ id: 'n2', worktree })));
      fireEvent.click(screen.getByRole('button', { name: 'Reabrir' }));
      await flush();
      await flush();
      const text = document.body.querySelector('.jw-reopen-note')?.textContent;
      cleanup();
      return text;
    };
    expect(await note('reused')).toMatch(/ramo isolado/);
    expect(await note('gone')).toMatch(/não existe mais.*pasta do projeto/);
    expect(await note('invalid')).toMatch(/não é mais válido.*pasta do projeto/);
    expect(await note('none')).toBeUndefined();
  });

  it('a failed reopen shows a fixed text (never the daemon\'s) and the button stays', async () => {
    mount(session(), vi.fn(async () => Promise.reject(new Error('C:\\segredo falhou'))));
    fireEvent.click(screen.getByRole('button', { name: 'Reabrir' }));
    await flush();
    await flush();
    expect(screen.getByText('não consegui reabrir o terminal')).toBeTruthy();
    expect(screen.queryByText(/segredo/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Reabrir' })).toBeTruthy();
  });

  it('no offer for a session stopped some other way, or still running', () => {
    mount(session({ lastError: 'outro erro' }));
    expect(screen.queryByRole('button', { name: 'Reabrir' })).toBeNull();
    cleanup();
    mount(session({ status: 'running' }));
    expect(screen.queryByRole('button', { name: 'Reabrir' })).toBeNull();
  });
});
