// @vitest-environment jsdom
import { SESSION_NAME_MAX } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWindow, type WindowActions } from '../../src/renderer/canvas/SessionWindow';
import type { Rpc } from '../../src/renderer/rpc';
import type { SessionView } from '../../src/renderer/state/types';

// the terminal (xterm) is not under test here
vi.mock('../../src/renderer/canvas/Terminal', () => ({ Terminal: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const session = (title: string): SessionView => ({
  id: 's1',
  nodeId: 'n1',
  role: 'worker',
  status: 'running',
  createdAt: 1,
  updatedAt: 1,
  kind: 'pty',
  preset: 'claude',
  projectRoot: 'C:\\p',
  title,
  askingUser: false,
});
const actions: WindowActions = { focus: vi.fn(), move: vi.fn(), resize: vi.fn(), minimize: vi.fn(), toggleMaximize: vi.fn(), stop: vi.fn(), close: vi.fn() };
function mount(title = 'Ajustar login', request: Rpc['request'] = vi.fn(async () => ({}))) {
  const rpc = { request, pickFolder: vi.fn(), dispose: vi.fn() } as unknown as Rpc;
  render(<SessionWindow session={session(title)} win={{ x: 0, y: 0, w: 720, h: 420, z: 1, minimized: false, maximized: false }} focused zoom={() => 1} actions={actions} rpc={rpc} subscribeOutput={() => () => {}} />);
  return { rpc, request };
}
const flush = () =>
  act(async () => {
    await Promise.resolve();
  });
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Renomear a sessão' }));
const field = () => screen.getByRole('textbox', { name: 'Nome da sessão' }) as HTMLInputElement;

describe('renaming a session on its canvas window (Item 0, decision A9)', () => {
  it('the pencil shows a field filled with the title; Enter with a new text sends rename_session with the id and the clean text', async () => {
    const t = mount('Ajustar login');
    open();
    expect(field().value).toBe('Ajustar login');
    expect(field().maxLength).toBe(SESSION_NAME_MAX);
    fireEvent.change(field(), { target: { value: '  E-book   de   receitas ' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await flush();
    expect(t.request).toHaveBeenCalledWith({ type: 'rename_session', sessionId: 's1', title: 'E-book de receitas' });
    expect(screen.queryByRole('textbox', { name: 'Nome da sessão' })).toBeNull();
  });

  it('Esc, the same text and an empty text send nothing', async () => {
    const t = mount('Ajustar login');
    open();
    fireEvent.change(field(), { target: { value: 'Outro' } });
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(t.request).not.toHaveBeenCalled();
    open();
    fireEvent.keyDown(field(), { key: 'Enter' }); // unchanged
    open();
    fireEvent.change(field(), { target: { value: '   ' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await flush();
    expect(t.request).not.toHaveBeenCalled();
  });

  it('a failure says so with a fixed text (never the daemon text) and the title does not change', async () => {
    const request = vi.fn(async () => {
      throw new Error('C:\\segredo: não pode');
    });
    mount('Ajustar login', request as never);
    open();
    fireEvent.change(field(), { target: { value: 'Novo nome' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await flush();
    expect(screen.getByText('não consegui renomear')).toBeTruthy();
    expect(document.body.textContent).not.toContain('segredo');
    expect(document.querySelector('.jw-title-text')?.textContent).toBe('Ajustar login');
  });

  it('a title with markup is plain text (never HTML); keys typed in the field do not reach the canvas', () => {
    mount('<img src=x onerror=alert(1)>');
    expect(document.querySelector('img')).toBeNull();
    open();
    const onKey = vi.fn();
    window.addEventListener('keydown', onKey);
    fireEvent.keyDown(field(), { key: 'a' });
    window.removeEventListener('keydown', onKey);
    expect(onKey).not.toHaveBeenCalled();
  });
});
