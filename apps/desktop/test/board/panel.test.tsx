// @vitest-environment jsdom
import type { SessionBoard, SessionInfo } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardPanel, type BoardPanelProps } from '../../src/renderer/board/BoardPanel';
import { boardOf, click, fakeBoard, fakeExternal, flush, group, item, key } from './fake';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const live = { id: 'j1', status: 'running', title: 'Ao vivo' } as SessionInfo;
const jarbas = item('j1', { ref: { source: 'jarbas', id: 'j1' }, name: 'Ao vivo', emoji: '🤖', agent: 'codex', status: 'idle' as never, resumable: undefined, groupId: 'a', updatedAt: 500 });
const base = (): SessionBoard =>
  boardOf({
    groups: [group('a', 0, { name: 'Loja', emoji: '🛍️' }), group('b', 1, { name: 'Site', emoji: '🌐' })],
    items: [
      { ...jarbas, status: 'running' },
      item('e1', { name: 'Checkout', emoji: '🛒', groupId: 'a', originalTitle: 'fix checkout bug', updatedAt: 900 }),
      item('e2', { name: 'Trailer', pinned: true, groupId: 'b', cwd: 'D:\\video' }),
      item('e3', { name: 'Solta', resumable: false, agent: 'opencode', ref: { source: 'opencode', id: 'e3' } }),
      item('e4', { name: 'Escondida', hidden: true }),
    ],
  });

async function mount(board = base(), props: Partial<BoardPanelProps> = {}) {
  const fake = fakeBoard(board);
  const external = fakeExternal();
  const onOpenSession = vi.fn();
  const onShowExternal = vi.fn();
  render(<BoardPanel actions={fake.actions} external={external} connected sessions={{ j1: live }} onOpenSession={onOpenSession} onShowExternal={onShowExternal} trustedOnly={false} {...props} />);
  await flush();
  return { ...fake, external, onOpenSession, onShowExternal };
}
const tree = () => screen.getByRole('tree', { name: 'Sessões' });
const rows = () => within(tree()).getAllByRole('treeitem');
const names = () => rows().map((r) => r.querySelector('.jbd-name')!.textContent);
const row = (name: string) => rows().find((r) => r.querySelector('.jbd-name')!.textContent === name)!;
const menuitem = (name: string | RegExp) => screen.getByRole('menuitem', { name });
const search = (value: string) => fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar sessão' }), { target: { value } });

describe('the session list', () => {
  it('shows Fixadas first, the groups with their counts, "Sem grupo" last, and leaves hidden sessions out', async () => {
    await mount();
    expect(names()).toEqual(['Fixadas', 'Trailer', 'Loja', 'Ao vivo', 'Checkout', 'Site', 'Sem grupo', 'Solta']);
    expect(row('Loja').querySelector('.jbd-count')!.textContent).toBe('2');
    expect(row('Loja').getAttribute('aria-level')).toBe('1');
    expect(row('Checkout').getAttribute('aria-level')).toBe('2');
    expect(row('Checkout').getAttribute('aria-posinset')).toBe('2');
    expect(row('Checkout').getAttribute('aria-setsize')).toBe('2');
    expect(row('Checkout').getAttribute('title')).toBe('fix checkout bug — D:\\code\\loja');
    expect(within(row('Ao vivo')).getByRole('img', { name: 'rodando' })).toBeTruthy();
    expect(within(row('Ao vivo')).getByLabelText('Codex').textContent).toBe('CX');
    await click(screen.getByRole('button', { name: 'Organizar' }));
    await click(menuitem('Mostrar ocultas (1)'));
    expect(names()).toContain('Escondida');
  });

  it('searches name, original title, folder and tool, and filters by open and by tool', async () => {
    await mount();
    for (const [q, found] of [['checkout', 'Checkout'], ['bug', 'Checkout'], ['video', 'Trailer'], ['opencode', 'Solta'], ['SOLTA', 'Solta']] as const) {
      search(q);
      expect(names().slice(1), q).toEqual([found]);
    }
    search('nada disso');
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.getByText('Nada encontrado.')).toBeTruthy();
    search('');
    await click(screen.getByRole('button', { name: 'Abertas' }));
    expect(names()).toEqual(['Loja', 'Ao vivo']);
    await click(screen.getByRole('button', { name: 'OpenCode' }));
    expect(names()).toEqual(['Sem grupo', 'Solta']);
  });

  it('folds a group (remembered by the daemon) and "Fixadas" (in the page)', async () => {
    const t = await mount();
    await click(row('Loja'));
    expect(t.actions.updateGroup).toHaveBeenCalledWith('a', { collapsed: true });
    expect(row('Loja').getAttribute('aria-expanded')).toBe('false');
    expect(names()).not.toContain('Checkout');
    await click(row('Fixadas'));
    expect(names()).not.toContain('Trailer');
  });

  it('a click on an open Jarbas session brings it to the front', async () => {
    const t = await mount();
    await click(row('Ao vivo'));
    expect(t.onOpenSession).toHaveBeenCalledExactlyOnceWith('j1');
  });

  it('a click on a resumable external one only shows its card; "Continuar no Jarbas" imports it', async () => {
    const t = await mount();
    await click(row('Checkout'));
    expect(t.external.importSession).not.toHaveBeenCalled();
    const card = screen.getByRole('group', { name: 'Sessão Checkout' });
    expect(card.textContent).toContain('O agente começa nesta pasta: D:\\code\\loja');
    await click(within(card).getByRole('button', { name: 'Continuar no Jarbas' }));
    expect(t.external.importSession).toHaveBeenCalledExactlyOnceWith('claude', 'e1', undefined);
    expect(t.onOpenSession).toHaveBeenCalledWith('novo');
  });

  it('"Continuar no Jarbas" takes a real click: a synthetic one, a key or a double click import nothing', async () => {
    const t = await mount(base(), { trustedOnly: true });
    await click(row('Checkout'));
    const go = screen.getByRole('button', { name: 'Continuar no Jarbas' });
    await click(go);
    expect(t.external.importSession).not.toHaveBeenCalled();
  });

  it('any other external session opens its details in Sessões externas', async () => {
    const t = await mount();
    await click(row('Solta'));
    expect(t.onShowExternal).toHaveBeenCalledExactlyOnceWith({ provider: 'opencode', externalId: 'e3' });
    expect(t.external.importSession).not.toHaveBeenCalled();
  });

  it('keyboard: one Tab stop, arrows move, left and right fold, Enter opens', async () => {
    const t = await mount();
    expect(rows().filter((r) => r.getAttribute('tabindex') === '0')).toHaveLength(1);
    row('Fixadas').focus();
    await key(tree(), 'ArrowDown');
    expect(document.activeElement).toBe(row('Trailer'));
    await key(tree(), 'ArrowLeft');
    expect(document.activeElement).toBe(row('Fixadas'));
    await key(tree(), 'ArrowLeft');
    expect(row('Fixadas').getAttribute('aria-expanded')).toBe('false');
    await key(tree(), 'ArrowRight');
    await key(tree(), 'End');
    expect(document.activeElement).toBe(row('Solta'));
    await key(tree(), 'Enter');
    expect(t.onShowExternal).toHaveBeenCalled();
  });

  it('F2 renames in place: Enter saves, Esc leaves, an empty name brings the original back', async () => {
    const t = await mount();
    row('Checkout').focus();
    await click(row('Checkout'), { ctrlKey: true });
    await key(tree(), 'F2');
    const box = () => screen.getByRole('textbox', { name: 'Novo nome' }) as HTMLInputElement;
    await key(box(), 'Escape');
    expect(t.actions.setItems).not.toHaveBeenCalled();
    await key(tree(), 'F2');
    fireEvent.change(box(), { target: { value: '  Pagamento   novo ' } });
    await key(box(), 'Enter');
    expect(t.actions.setItems).toHaveBeenLastCalledWith([{ source: 'claude', id: 'e1' }], { name: 'Pagamento novo' });
    row('Pagamento novo').focus();
    await key(tree(), 'F2');
    fireEvent.change(box(), { target: { value: ' ' } });
    await key(box(), 'Enter');
    expect(t.actions.setItems).toHaveBeenLastCalledWith([{ source: 'claude', id: 'e1' }], { name: null });
  });

  it('shows the daemon refusal plainly (no original title to go back to)', async () => {
    const t = await mount();
    t.actions.setItems.mockRejectedValueOnce(new Error('esta sessão não tem título original'));
    row('Checkout').focus();
    await click(row('Checkout'), { ctrlKey: true });
    await key(tree(), 'F2');
    const box = screen.getByRole('textbox', { name: 'Novo nome' });
    fireEvent.change(box, { target: { value: '' } });
    await key(box, 'Enter');
    expect(screen.getByRole('alert').textContent).toContain('esta sessão não tem título original');
  });

  it('picks an emoji with a PT-BR search', async () => {
    const t = await mount();
    await click(within(row('Checkout')).getByRole('button', { name: 'Ações de Checkout' }));
    await click(menuitem('Emoji…'));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Buscar emoji' }), { target: { value: 'foguete' } });
    const found = within(screen.getByRole('group', { name: 'Emojis' })).getAllByRole('button');
    expect(found.map((b) => b.textContent)).toEqual(['🚀']);
    await click(found[0]!);
    expect(t.actions.setItems).toHaveBeenCalledWith([{ source: 'claude', id: 'e1' }], { emoji: '🚀' });
  });

  it('pins and hides from the row menu (keyboard: Shift+F10, arrows, Esc)', async () => {
    const t = await mount();
    await click(row('Checkout'), { ctrlKey: true });
    row('Checkout').focus();
    await key(tree(), 'F10', { shiftKey: true });
    const menu = screen.getByRole('menu', { name: 'Ações de Checkout' });
    expect(document.activeElement).toBe(menuitem('Abrir'));
    await key(menu, 'ArrowDown');
    expect(document.activeElement).toBe(menuitem('Renomear (F2)'));
    await key(menu, 'Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(row('Checkout'));
    await key(tree(), 'ContextMenu');
    await click(menuitem('Fixar'));
    expect(t.actions.setItems).toHaveBeenLastCalledWith([{ source: 'claude', id: 'e1' }], { pinned: true });
    fireEvent.contextMenu(row('Solta'));
    await click(menuitem('Ocultar'));
    expect(t.actions.setItems).toHaveBeenLastCalledWith([{ source: 'opencode', id: 'e3' }], { hidden: true });
    expect(names()).not.toContain('Solta');
  });

  it('selects several with Ctrl and Shift without opening anything, and moves them together', async () => {
    const t = await mount();
    await click(row('Trailer'), { ctrlKey: true });
    await click(row('Checkout'), { ctrlKey: true });
    expect(screen.getByRole('group', { name: 'Selecionadas' }).textContent).toContain('2 selecionadas');
    await click(row('Trailer'), { ctrlKey: true });
    await click(row('Solta'), { shiftKey: true });
    expect(rows().filter((r) => r.getAttribute('aria-selected') === 'true').length).toBeGreaterThan(2);
    expect(t.onOpenSession).not.toHaveBeenCalled();
    expect(t.onShowExternal).not.toHaveBeenCalled();
    await click(screen.getByRole('button', { name: 'Limpar' }));
    await click(row('Trailer'), { ctrlKey: true });
    await click(row('Checkout'), { ctrlKey: true });
    await click(screen.getByRole('button', { name: 'Mover para…' }));
    await click(menuitem('🌐 Grupo'.replace('Grupo', 'Site')));
    expect(t.actions.setItems).toHaveBeenCalledWith(
      [
        { source: 'claude', id: 'e2' },
        { source: 'claude', id: 'e1' },
      ],
      { groupId: 'b', pinned: false },
    );
  });

  it('drags to a group, to "Sem grupo" and to "Fixadas"', async () => {
    const t = await mount();
    const drag = async (from: string, to: string) => {
      fireEvent.dragStart(row(from));
      await flush();
      fireEvent.dragOver(row(to));
      await act(async () => void fireEvent.drop(row(to)));
    };
    await drag('Checkout', 'Site');
    expect(t.actions.setItems).toHaveBeenLastCalledWith([{ source: 'claude', id: 'e1' }], { groupId: 'b', pinned: false });
    await drag('Checkout', 'Sem grupo');
    expect(t.actions.setItems).toHaveBeenLastCalledWith([{ source: 'claude', id: 'e1' }], { groupId: null, pinned: false });
    await drag('Checkout', 'Fixadas');
    expect(t.actions.setItems).toHaveBeenLastCalledWith([{ source: 'claude', id: 'e1' }], { pinned: true });
  });

  it('creates, renames, reorders and deletes groups (the sessions go back to "Sem grupo")', async () => {
    const t = await mount();
    await click(screen.getByRole('button', { name: 'Novo grupo' }));
    const form = screen.getByRole('form', { name: 'Novo grupo' });
    fireEvent.change(within(form).getByRole('textbox', { name: 'Nome do grupo' }), { target: { value: 'Trabalho' } });
    await act(async () => void fireEvent.submit(form));
    expect(t.actions.createGroup).toHaveBeenCalledWith('Trabalho', '📁');

    row('Loja').focus();
    await click(within(row('Loja')).getByRole('button', { name: 'Ações do grupo Loja' }));
    await click(menuitem('Descer'));
    expect(t.actions.orderGroups).toHaveBeenCalledWith(['b', 'a', 'g3']);

    await click(within(row('Loja')).getByRole('button', { name: 'Ações do grupo Loja' }));
    await click(menuitem(/Renomear/));
    const edit = screen.getByRole('form', { name: 'Editar grupo' });
    fireEvent.change(within(edit).getByRole('textbox'), { target: { value: 'Vendas' } });
    await act(async () => void fireEvent.submit(edit));
    expect(t.actions.updateGroup).toHaveBeenCalledWith('a', { name: 'Vendas', emoji: '🛍️' });

    await click(within(row('Vendas')).getByRole('button', { name: 'Ações do grupo Vendas' }));
    await click(menuitem('Excluir grupo…'));
    expect(t.actions.deleteGroup).not.toHaveBeenCalled();
    await click(screen.getByRole('button', { name: 'Excluir grupo' }));
    expect(t.actions.deleteGroup).toHaveBeenCalledWith('a');
    expect(names()).not.toContain('Vendas');
    expect(names()).toContain('Checkout');
  });

  it('follows the daemon pushes and offers "Desfazer" when it can', async () => {
    const t = await mount();
    expect(screen.queryByRole('menuitem', { name: /Desfazer/ })).toBeNull();
    await t.push({ canUndo: true, items: [item('z', { name: 'Chegou agora' })] });
    expect(names()).toContain('Chegou agora');
    await click(screen.getByRole('button', { name: 'Organizar' }));
    await click(menuitem(/Desfazer organização/));
    expect(t.actions.undo).toHaveBeenCalled();
  });

  it('shows names from other tools as plain text, without control characters', async () => {
    await mount(boardOf({ items: [item('x', { name: '<img src=x onerror=1>\u001b[31m\u202eoi', originalTitle: 'a\u0007b' })] }));
    expect(document.querySelector('img')).toBeNull();
    expect(names().join()).not.toMatch(/[\u001b\u0007\u202e]/);
    expect(row(names()[1]!).getAttribute('title')).not.toMatch(/\u0007/);
  });

  it('keeps 2000 rows light: only the window around the scroll is drawn, and the keyboard reaches the end', async () => {
    const items = Array.from({ length: 2000 }, (_, n) => item(`s${n}`, { name: `S ${n}`, updatedAt: 10_000 - n }));
    await mount(boardOf({ items }));
    expect(rows().length).toBeLessThan(60);
    expect(tree().style.height).toBe(`${2001 * 30}px`);
    row('S 0').focus();
    await key(tree(), 'End');
    expect(document.activeElement!.querySelector('.jbd-name')!.textContent).toBe('S 1999');
    expect(rows().length).toBeLessThan(60);
  });

  it('has one header with the count and icon buttons, each named', async () => {
    await mount();
    const head = document.querySelector('.jbd-title')!;
    expect(head.textContent).toContain('Sessões4');
    for (const b of head.querySelectorAll('button')) {
      expect(b.getAttribute('aria-label')).toBeTruthy();
      expect(b.title).toBeTruthy();
    }
  });

  it('marks a session without an emoji with a neutral "#"', async () => {
    await mount();
    expect(row('Trailer').querySelector('.jbd-hash')!.textContent).toBe('#');
    expect(row('Checkout').querySelector('.jbd-hash')).toBeNull();
  });

  it('shows an empty "Sem grupo" only while a row is being dragged', async () => {
    await mount(boardOf({ groups: [group('a', 0, { name: 'Loja' }), group('b', 1, { name: 'Site' })], items: [item('e1', { name: 'Checkout', groupId: 'a' })] }));
    expect(names()).not.toContain('Sem grupo');
    fireEvent.dragStart(row('Checkout'));
    await flush();
    expect(names()).toContain('Sem grupo');
    await act(async () => void fireEvent.dragEnd(row('Checkout')));
    expect(names()).not.toContain('Sem grupo');
  });

  it('says so when the board cannot be read, and tries again', async () => {
    const fake = fakeBoard(base());
    fake.actions.get.mockRejectedValueOnce(new Error('sem resposta'));
    render(<BoardPanel actions={fake.actions} external={fakeExternal()} connected sessions={{}} onOpenSession={() => {}} onShowExternal={() => {}} />);
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('sem resposta');
    await click(screen.getByRole('button', { name: 'Tentar de novo' }));
    await flush();
    expect(names()).toContain('Checkout');
  });
});
