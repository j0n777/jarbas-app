// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWindow, type WindowActions } from '../../src/renderer/canvas/SessionWindow';
import { worktreeLabel } from '../../src/renderer/canvas/status';
import type { Rpc } from '../../src/renderer/rpc';
import type { SessionView } from '../../src/renderer/state/types';

// the terminal (xterm) is not under test here
vi.mock('../../src/renderer/canvas/Terminal', () => ({ Terminal: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const WT = { path: 'C:\dados\worktrees\app-abc123\abcd1234', branch: 'jarbas/landing-abcd1234' };
const session = (over: Partial<SessionView> = {}): SessionView => ({
  id: 's1', nodeId: 'n1', role: 'worker', status: 'stopped', createdAt: 1, updatedAt: 1, kind: 'pty', preset: 'gemini',
  projectRoot: 'C:\proj', title: 'Landing', askingUser: false, worktree: WT, ...over,
});
const actions: WindowActions = { focus: vi.fn(), move: vi.fn(), resize: vi.fn(), minimize: vi.fn(), toggleMaximize: vi.fn(), stop: vi.fn(), close: vi.fn() };
function mount(s: SessionView, request: Rpc['request'] = vi.fn(async () => ({}))) {
  const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
  render(<SessionWindow session={s} win={{ x: 0, y: 0, w: 720, h: 420, z: 1, minimized: false, maximized: false }} focused zoom={() => 1} actions={actions} rpc={rpc} subscribeOutput={() => () => {}} />);
  return { request };
}
const flush = () => act(async () => { await Promise.resolve(); });
const removeButton = () => screen.queryByRole('button', { name: 'Remover ramo isolado' });

describe('ramo isolado na janela da sessão', () => {
  it('shows "ramo isolado: <ramo>" and no remove action while the session is running', () => {
    mount(session({ status: 'running' }));
    expect(screen.getByText('ramo isolado: jarbas/landing-abcd1234')).toBeTruthy();
    expect(removeButton()).toBeNull();
  });

  it('a session without a worktree shows nothing of it', () => {
    mount(session({ worktree: undefined }));
    expect(screen.queryByText(/ramo isolado/)).toBeNull();
    expect(removeButton()).toBeNull();
  });

  it('a stopped session offers "Remover ramo isolado", asks first and only a real click removes', async () => {
    const t = mount(session());
    fireEvent.click(removeButton()!);
    expect(t.request).not.toHaveBeenCalled();
    expect(screen.getByText(/Remover o ramo isolado e a pasta dele\?/)).toBeTruthy();
    // a keyboard "click" (detail 0) never confirms
    fireEvent.click(screen.getByRole('button', { name: 'Remover' }), { detail: 0 });
    await flush();
    expect(t.request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remover' }), { detail: 1 });
    await flush();
    expect(t.request).toHaveBeenCalledWith({ type: 'remove_worktree', sessionId: 's1' });
  });

  it('an ignored-files refusal offers a second explicit button that sends apagarIgnorados only on a real click', async () => {
    const msg = 'o ramo isolado tem 1 arquivo(s) ignorados pelo git (.env.local). Remover mesmo assim (apaga 1 arquivos ignorados)';
    const request = vi.fn(async (r: object) => {
      if (!('apagarIgnorados' in r)) throw new Error(msg);
      return { id: 's1' };
    });
    const t = mount(session(), request);
    fireEvent.click(removeButton()!);
    fireEvent.click(screen.getByRole('button', { name: 'Remover' }), { detail: 1 });
    await flush();
    await flush();
    expect(t.request).toHaveBeenLastCalledWith({ type: 'remove_worktree', sessionId: 's1' });
    const force = screen.getByRole('button', { name: /Remover mesmo assim/ });
    fireEvent.click(force, { detail: 0 });
    await flush();
    expect(t.request).toHaveBeenCalledTimes(1);
    fireEvent.click(force, { detail: 1 });
    await flush();
    expect(t.request).toHaveBeenLastCalledWith({ type: 'remove_worktree', sessionId: 's1', apagarIgnorados: true });
  });

  it('shows the daemon refusal (what is pending) and keeps the action available', async () => {
    const msg = 'o ramo isolado tem 2 arquivo(s) com mudança não salva em C:\dados\worktrees\app-abc123\abcd1234: faça commit ou descarte';
    const t = mount(session(), vi.fn(async () => { throw new Error(msg); }));
    fireEvent.click(removeButton()!);
    fireEvent.click(screen.getByRole('button', { name: 'Remover' }), { detail: 1 });
    await flush();
    await flush();
    expect(t.request).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toContain('2 arquivo(s) com mudança não salva');
  });
});

describe('worktreeLabel', () => {
  it('is undefined without a worktree and sanitizes the branch', () => {
    expect(worktreeLabel({})).toBeUndefined();
    expect(worktreeLabel({ worktree: { path: 'p', branch: 'jarbas/x\u001b[31m-1' } })).not.toContain('\u001b');
  });
});

describe('a caixa do ramo isolado', () => {
  it('the question and the refusal are a box under the title bar (not inside the clipped title), with a "Fechar"', async () => {
    mount(session(), vi.fn(async () => { throw new Error('o ramo isolado tem commits não integrados'); }));
    fireEvent.click(removeButton()!);
    fireEvent.click(screen.getByRole('button', { name: 'Remover' }), { detail: 1 });
    await flush();
    await flush();
    const box = document.querySelector('.jw-pop')!;
    expect(box.closest('.jw-title')).toBeNull();
    expect(box.closest('[data-window]')).not.toBeNull();
    expect(box.textContent).toContain('commits não integrados');
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(document.querySelector('.jw-pop')).toBeNull();
    expect(removeButton()).not.toBeNull();
  });
});

describe('parar uma sessão', () => {
  it('a failed stop says so in the window', async () => {
    const stop = vi.fn(async () => { throw new Error('x'); });
    const rpc = { request: vi.fn(async () => ({})), pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
    render(<SessionWindow session={session({ status: 'running' })} win={{ x: 0, y: 0, w: 720, h: 420, z: 1, minimized: false, maximized: false }} focused zoom={() => 1} actions={{ ...actions, stop }} rpc={rpc} subscribeOutput={() => () => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Parar a sessão' }));
    fireEvent.click(screen.getByRole('button', { name: 'Parar' }), { detail: 1 });
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('Não consegui parar a sessão');
  });
});
