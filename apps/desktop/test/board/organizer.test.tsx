// @vitest-environment jsdom
import type { SessionBoard } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardPanel } from '../../src/renderer/board/BoardPanel';
import { BoardSidebar, initialOpen } from '../../src/renderer/board/BoardSidebar';
import { AI_DISCLOSURE, ALREADY_ORGANIZED, COUNT_PATIENCE_MS, NOTE_MS, offerQuestion } from '../../src/renderer/board/Organizer';
import { SessionsDialog } from '../../src/renderer/dialogs/Sessions';
import { boardOf, click, fakeBoard, fakeExternal, flush, item, key } from './fake';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  localStorage.clear();
  document.body.innerHTML = '';
});

const five = (over: Partial<SessionBoard> = {}) => boardOf({ offer: 'new', items: Array.from({ length: 5 }, (_, n) => item(`s${n}`, { name: `titulo ${n}` })), ...over });
const q = () => screen.queryByText(offerQuestion(5));

async function mount(board: SessionBoard, trustedOnly = false, external = fakeExternal()) {
  const fake = fakeBoard(board);
  render(<BoardPanel actions={fake.actions} external={external} connected sessions={{}} onOpenSession={() => {}} onShowExternal={() => {}} trustedOnly={trustedOnly} />);
  await flush();
  return { ...fake, external };
}

describe('the organizer', () => {
  it('offers by itself only when the offer is new and there are at least 5 sessions', async () => {
    await mount(five());
    expect(q()).toBeTruthy();
    expect(screen.getByText(AI_DISCLOSURE).textContent).toBe('Os títulos e o nome das pastas vão para o seu Claude. O conteúdo das conversas não.');
    cleanup();
    for (const b of [five({ offer: 'later' }), five({ offer: 'done' }), five({ items: five().items.slice(0, 4), total: 4 })]) {
      await mount(b);
      expect(screen.queryByRole('group', { name: 'Organizar sessões' })).toBeNull();
      cleanup();
    }
  });

  it('"Agora não" is remembered and the "Organizar" button still offers it', async () => {
    const t = await mount(five());
    await click(screen.getByRole('button', { name: 'Agora não' }));
    expect(t.actions.offerLater).toHaveBeenCalled();
    expect(q()).toBeNull();
    await click(screen.getByRole('button', { name: 'Organizar' }));
    expect(q()).toBeTruthy();
    expect(t.actions.propose).not.toHaveBeenCalled();
  });

  it('previews before → after, applies only the ticked rows and can undo', async () => {
    const t = await mount(five());
    await click(screen.getByRole('button', { name: 'Organizar com IA' }));
    expect(t.actions.propose).toHaveBeenCalledExactlyOnceWith('ai');
    const dialog = screen.getByRole('dialog', { name: 'Organizar sessões' });
    expect(dialog.textContent).toContain('🛍️ Loja (5)');
    expect(dialog.textContent).toContain('titulo 0→🛒 Nova 1');
    const [master] = within(dialog).getAllByRole('checkbox') as HTMLInputElement[];
    expect(master!.getAttribute('aria-label')).toBe('Marcar o grupo Loja');
    await click(master!);
    expect((within(dialog).getByRole('button', { name: 'Aplicar' }) as HTMLButtonElement).disabled).toBe(true);
    await click(master!);
    expect(t.actions.apply).not.toHaveBeenCalled();
    await click(within(dialog).getAllByRole('checkbox')[2]!);
    expect(master!.indeterminate).toBe(true);
    await click(within(dialog).getByRole('button', { name: 'Aplicar' }));
    expect(t.actions.apply).toHaveBeenCalledExactlyOnceWith('p1', [{ source: 'claude', id: 's1' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
    const done = screen.getByRole('group', { name: 'Organizar sessões' });
    expect(done.textContent).toContain('Pronto, tudo organizado.');
    expect(screen.getAllByRole('button', { name: 'Desfazer' })).toHaveLength(1);
    await click(within(done).getByRole('button', { name: 'Desfazer' }));
    expect(t.actions.undo).toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'Organizar sessões' }).textContent).toContain('Desfeito');
  });

  it('the "Pronto" note leaves after 10 s; "Desfazer" then lives in the Organizar menu', async () => {
    await mount(five());
    await click(screen.getByRole('button', { name: 'Só por pasta' }));
    vi.useFakeTimers();
    try {
      await click(screen.getByRole('button', { name: 'Aplicar' }));
      await click(screen.getByRole('button', { name: 'Organizar' }));
      expect(screen.queryByRole('button', { name: 'Organizar', expanded: true })).toBeNull();
      await act(async () => void vi.advanceTimersByTime(NOTE_MS));
    } finally {
      vi.useRealTimers();
    }
    expect(screen.queryByText('Pronto, tudo organizado.')).toBeNull();
    await click(screen.getByRole('button', { name: 'Organizar' }));
    expect(screen.getByRole('menuitem', { name: /Desfazer organização/ })).toBeTruthy();
  });

  it('shows a rename that only changes the emoji as just that', async () => {
    const t = await mount(five());
    t.actions.propose.mockResolvedValueOnce({ id: 'p', mode: 'folder', groups: [{ key: 'k', name: 'Loja', emoji: '🛍️' }], items: [{ ref: { source: 'claude', id: 's0' }, from: 'titulo 0', name: 'titulo 0', emoji: '🚀', group: 'k' }], expiresAt: 0 });
    await click(screen.getByRole('button', { name: 'Só por pasta' }));
    expect(screen.getByRole('dialog').textContent).toContain('titulo 0# → 🚀');
  });

  it('"Cancelar" and Esc change nothing; "Só por pasta" asks without the model', async () => {
    const t = await mount(five());
    await click(screen.getByRole('button', { name: 'Só por pasta' }));
    expect(t.actions.propose).toHaveBeenCalledWith('folder');
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancelar' }));
    await click(screen.getByRole('button', { name: 'Só por pasta' }));
    await key(screen.getByRole('dialog'), 'Escape');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(t.actions.apply).not.toHaveBeenCalled();
  });

  it('shows why a proposal or an apply failed', async () => {
    const t = await mount(five());
    t.actions.propose.mockRejectedValueOnce(new Error('o modelo não respondeu'));
    await click(screen.getByRole('button', { name: 'Organizar com IA' }));
    expect(screen.getByRole('alert').textContent).toBe('o modelo não respondeu');
    t.actions.apply.mockRejectedValueOnce(new Error('a proposta expirou'));
    await click(screen.getByRole('button', { name: 'Organizar com IA' }));
    await click(screen.getByRole('button', { name: 'Aplicar' }));
    expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toBe('a proposta expirou');
  });

  it('shows progress while the model thinks; "Cancelar" gives up and the late answer is ignored', async () => {
    const t = await mount(five());
    let answer!: (p: never) => void;
    t.actions.propose.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    await click(screen.getByRole('button', { name: 'Organizar com IA' }));
    expect(screen.getByRole('progressbar', { name: 'Organizando' })).toBeTruthy();
    await click(screen.getByRole('button', { name: 'Cancelar' }));
    await act(async () => answer({ id: 'p', mode: 'ai', groups: [], items: [], expiresAt: 0 } as never));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(ALREADY_ORGANIZED)).toBeNull();
    await click(screen.getByRole('button', { name: 'Só por pasta' }));
    expect(screen.getByRole('dialog', { name: 'Organizar sessões' })).toBeTruthy();
  });

  it('says there is nothing to change when the proposal is empty', async () => {
    const t = await mount(five());
    t.actions.propose.mockResolvedValueOnce({ id: 'p', mode: 'folder', groups: [], items: [], expiresAt: 0 });
    await click(screen.getByRole('button', { name: 'Só por pasta' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(ALREADY_ORGANIZED)).toBeTruthy();
  });

  it('with the index off, first offers to turn it on (the existing consent) and only then to organize', async () => {
    const external = fakeExternal(7);
    const t = await mount(five({ indexOn: false, items: [], total: 0 }), false, external);
    expect(screen.queryByRole('button', { name: 'Organizar com IA' })).toBeNull();
    t.actions.get.mockResolvedValueOnce(five());
    await click(screen.getByRole('button', { name: 'Conhecer todas (recomendado)' }));
    await flush();
    expect(external.setIndex).toHaveBeenCalledExactlyOnceWith('all');
    expect(screen.getByRole('button', { name: 'Organizar com IA' })).toBeTruthy();
  });

  it('a count that takes long (or fails) does not hide the consent; a quick count of a few sessions does not offer', async () => {
    const consent = () => screen.queryByRole('button', { name: 'Conhecer todas (recomendado)' });
    const empty = five({ indexOn: false, items: [], total: 0 });
    const patience = () => act(() => new Promise<void>((r) => setTimeout(r, COUNT_PATIENCE_MS + 100)));
    for (const slow of [() => new Promise<never>(() => {}), () => Promise.reject(new Error('timeout'))]) {
      const external = fakeExternal(0);
      external.indexStatus.mockImplementation(slow);
      await mount(empty, false, external);
      expect(consent()).toBeNull();
      await patience();
      expect(consent()).toBeTruthy();
      cleanup();
    }
    await mount(empty, false, fakeExternal(4));
    await patience();
    expect(consent()).toBeNull();
  });

  it('waits for the first reading of the history before offering to organize', async () => {
    await mount(five({ scanning: true }));
    expect(q()).toBeNull();
  });

  it('only trusted activations consent, send titles to the model, apply or delete', async () => {
    const external = fakeExternal(7);
    const t = await mount(five({ indexOn: false }), true, external);
    await click(screen.getByRole('button', { name: 'Conhecer todas (recomendado)' }));
    expect(external.setIndex).not.toHaveBeenCalled();
    await click(screen.getByRole('button', { name: 'Seguir sem elas' }));
    await click(screen.getByRole('button', { name: 'Organizar com IA' }));
    await click(screen.getByRole('button', { name: 'Só por pasta' }));
    expect(t.actions.propose).not.toHaveBeenCalled();
  });
});

const sidebar = (width: number) => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  const fake = fakeBoard(five({ offer: 'done' }));
  const onOpenChange = vi.fn();
  const view = render(<BoardSidebar actions={fake.actions} external={fakeExternal()} connected sessions={{}} onOpenSession={() => {}} onShowExternal={() => {}} onOpenChange={onOpenChange} />);
  return { ...view, onOpenChange };
};
const ctrlB = (target: Element | Window = window) => act(async () => void fireEvent.keyDown(target, { key: 'b', ctrlKey: true }));
const isOpen = () => screen.queryByRole('complementary', { name: 'Sessões' }) !== null;

describe('the sidebar', () => {
  it('starts open only in a wide window, never as a sheet, and remembers the choice', () => {
    expect(initialOpen(1400, null)).toBe(true);
    expect(initialOpen(900, null)).toBe(false);
    expect(initialOpen(900, '1')).toBe(true);
    expect(initialOpen(1400, '0')).toBe(false);
    expect(initialOpen(500, '1')).toBe(false);
  });

  it('Ctrl+B and its buttons fold and open it, and the choice stays', async () => {
    const view = sidebar(1400);
    await flush();
    expect(isOpen()).toBe(true);
    await ctrlB();
    expect(isOpen()).toBe(false);
    expect(localStorage.getItem('jarbas.board.open')).toBe('0');
    expect(view.onOpenChange).toHaveBeenLastCalledWith(false);
    await click(screen.getByRole('button', { name: 'Sessões' }));
    expect(isOpen()).toBe(true);
    await click(screen.getByRole('button', { name: 'Recolher a lista de sessões' }));
    expect(isOpen()).toBe(false);
  });

  it('leaves Ctrl+B to a terminal, a text field or an open window', async () => {
    sidebar(1400);
    await flush();
    for (const html of ['<input type="text">', '<textarea></textarea>', '<div class="xterm"><button></button></div>']) {
      const host = document.body.appendChild(document.createElement('div'));
      host.innerHTML = html;
      host.querySelector<HTMLElement>('input, textarea, button')!.focus();
      await ctrlB(document.activeElement!);
      expect(isOpen(), html).toBe(true);
      host.remove();
    }
    const modal = document.body.appendChild(document.createElement('div'));
    modal.setAttribute('aria-modal', 'true');
    await ctrlB();
    expect(isOpen()).toBe(true);
  });

  it('in a narrow window it is a passing sheet: closed at start and not remembered', async () => {
    sidebar(480);
    expect(isOpen()).toBe(false);
    await ctrlB();
    expect(isOpen()).toBe(true);
    expect(localStorage.getItem('jarbas.board.open')).toBeNull();
  });
});

describe('the "Sessões" window', () => {
  it('is the same list in a dialog; opening a session closes it first', async () => {
    const fake = fakeBoard(boardOf({ items: [item('j1', { ref: { source: 'jarbas', id: 'j1' }, name: 'Aberta' })] }));
    const calls: string[] = [];
    render(<SessionsDialog actions={fake.actions} external={fakeExternal()} connected sessions={{ j1: { id: 'j1', status: 'running' } as never }} onOpenSession={(id) => calls.push(id)} onShowExternal={() => {}} onClose={() => calls.push('closed')} />);
    await flush();
    const dialog = screen.getByRole('dialog', { name: 'Sessões' });
    await click(within(dialog).getByText('Aberta'));
    await flush();
    expect(calls).toEqual(['closed', 'j1']);
  });
});
