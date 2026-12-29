// @vitest-environment jsdom
import { DEFAULT_VAULT_SETTINGS, type MemoryCategory } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWindowGeometry } from '../../src/renderer/canvas/geometry';
import { Dialogs } from '../../src/renderer/dialogs/Dialogs';
import { AUTO_LABEL, AUTO_NOTE, MemoriesDialog } from '../../src/renderer/dialogs/Memories';
import { SoulDialog } from '../../src/renderer/dialogs/Soul';
import { DialogTabsContext, MIND_TABS } from '../../src/renderer/dialogs/tabs';
import type { MemoryActions } from '../../src/renderer/memory/actions';
import type { RequestInput, Rpc } from '../../src/renderer/rpc';
import { Store } from '../../src/renderer/state/store';
import { undoDeletes } from '../../src/renderer/undo/undo-delete';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = 1_000_000;
const memory = (id: number, category: MemoryCategory, text: string, over: Record<string, unknown> = {}) => ({
  id, category, text, status: 'ativa' as const, createdAt: 1, approvedAt: 1, supersededAt: null, supersededBy: null, sourceConversationId: null, ...over,
});
const usage = { chars: 40, maxChars: 20000, count: 2, maxCount: 100 };
function actions(over: Partial<MemoryActions> = {}): MemoryActions {
  return {
    resolve: vi.fn(() => Promise.resolve(null)),
    add: vi.fn((category: MemoryCategory, text: string) => Promise.resolve({ memory: memory(9, category, text), warnings: [] })),
    update: vi.fn((_id: number, text: string, category?: MemoryCategory) => Promise.resolve({ memory: memory(10, category ?? 'fato', text), warnings: [] })),
    remove: vi.fn(() => Promise.resolve(null)),
    history: vi.fn(() =>
      Promise.resolve({ memories: [memory(2, 'fato', 'Usa Windows 10.', { status: 'substituida', supersededBy: 3, supersededAt: Date.UTC(2026, 9, 1, 12) })], usage }),
    ),
    discards: vi.fn(() =>
      Promise.resolve([
        { id: 5, createdAt: Date.UTC(2026, 10, 27, 12), origin: 'brain' as const, code: 'nao_apoiada' as const, operations: [{ tipo: 'adicionar' as const, categoria: 'fato' as const, texto: 'Mora em <b>Marte</b>.' }], restoredAt: null },
        { id: 4, createdAt: Date.UTC(2026, 10, 26, 12), origin: 'reflection' as const, code: 'sem_verificador' as const, operations: [{ tipo: 'adicionar' as const, categoria: 'preferencia' as const, texto: 'Prefere tema escuro.' }], restoredAt: Date.UTC(2026, 10, 26, 13) },
      ]),
    ),
    restoreDiscard: vi.fn(() => Promise.resolve({ memories: [], usage })),
    getSoul: vi.fn(() => Promise.resolve('Fale como um mordomo.')),
    setSoul: vi.fn((t: string) => Promise.resolve(t.trim())),
    ...over,
  } as MemoryActions;
}
const state = (over: Record<string, unknown> = {}) =>
  ({
    memories: [memory(3, 'fato', 'Usa Windows 11.'), memory(1, 'preferencia', 'Prefere respostas curtas.')],
    memoryUsage: usage,
    proposals: [],
    proposalResolutions: [],
    ...over,
  }) as Parameters<typeof MemoriesDialog>[0]['state'];
const flush = () => act(async () => {});
/** Opens or closes "Histórico" (jsdom fires `toggle` on a later task). */
const history = async () => {
  await act(async () => {
    fireEvent.click(screen.getByText('Histórico'));
    await new Promise((r) => setTimeout(r, 0));
  });
};

afterEach(() => {
  undoDeletes.reset();
  cleanup();
  vi.useRealTimers();
});

describe('MemoriesDialog: Descartadas pelo Jarbas', () => {
  it('is closed by default; opening it lists what the grounding check did not let in, with the reason as text, restorable with one click', async () => {
    const a = actions();
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} />);
    expect(screen.queryByRole('region', { name: 'Descartadas pelo Jarbas' })).toBeNull();
    expect(a.discards).not.toHaveBeenCalled();
    await history();
    const region = screen.getByRole('region', { name: 'Descartadas pelo Jarbas' });
    // the text is shown as text (never as markup), with the reason code in words
    expect(region.textContent).toContain('Mora em <b>Marte</b>.');
    expect(region.querySelector('b')).toBeNull();
    expect(region.textContent).toContain('nada do que você disse apoia isso');
    expect(region.textContent).toContain('veio de uma reflexão');
    // an already restored one has no button; the other restores with a click and the list is re-read
    expect(screen.getAllByRole('button', { name: /Restaurar descartada/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Restaurar descartada #5' }));
    await flush();
    expect(a.restoreDiscard).toHaveBeenCalledWith(5);
    expect(a.discards).toHaveBeenCalledTimes(2);
    await history();
    expect(screen.queryByRole('region', { name: 'Descartadas pelo Jarbas' })).toBeNull();
  });

  it('a refused restore shows the daemon\'s reason', async () => {
    const a = actions({ restoreDiscard: vi.fn(() => Promise.reject(new Error('já existe como #1'))) });
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} />);
    await history();
    fireEvent.click(screen.getByRole('button', { name: 'Restaurar descartada #5' }));
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('já existe como #1');
  });
});

describe('MemoriesDialog', () => {
  it('lists memories by category in the fixed order, with a plain count while far from the limit', () => {
    render(<MemoriesDialog state={state()} actions={actions()} onClose={() => {}} />);
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Preferências', 'Fatos']);
    expect(screen.getByText('2 memórias')).toBeTruthy();
    expect(screen.queryByRole('meter')).toBeNull();
  });

  it('shows the usage bar when the limit is close', () => {
    render(<MemoriesDialog state={state({ memoryUsage: { ...usage, chars: 17000 } })} actions={actions()} onClose={() => {}} />);
    const meter = screen.getByRole('meter', { name: 'Uso da memória' });
    expect(meter.getAttribute('aria-valuenow')).toBe('17000');
    expect(meter.textContent).toContain('2/100 memórias');
  });

  it('the automatic memory is a plain switch here: it sends only the setting, from a mouse or a keyboard, with no acknowledgement', async () => {
    const vault = { settings: vi.fn(), set: vi.fn(async () => ({ ...DEFAULT_VAULT_SETTINGS, memoriaAuto: 'automatica' as const })) };
    const dispatch = vi.fn();
    render(<MemoriesDialog state={state({ vaultSettings: { ...DEFAULT_VAULT_SETTINGS, memoriaAuto: 'off' } })} actions={actions()} vault={vault} dispatch={dispatch} onClose={() => {}} />);
    const sw = screen.getByRole('switch', { name: AUTO_LABEL }) as HTMLInputElement;
    expect(sw.checked).toBe(false);
    expect(screen.getByText('Como funciona').closest('details')!.open).toBe(false);
    expect(screen.getByText(AUTO_NOTE)).toBeTruthy();
    fireEvent.click(sw, { detail: 0 });
    await flush();
    expect(vault.set).toHaveBeenCalledWith({ memoriaAuto: 'automatica' });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'ui:vault_settings_loaded' }));
    expect(screen.queryByText(/confirme na janela do sistema/)).toBeNull();
  });

  it('a refused switch says why next to it; settings not yet loaded are asked for', async () => {
    const vault = { settings: vi.fn(async () => DEFAULT_VAULT_SETTINGS), set: vi.fn(async () => Promise.reject(new Error('sem resposta'))) };
    const dispatch = vi.fn();
    const view = render(<MemoriesDialog state={state()} actions={actions()} vault={vault} dispatch={dispatch} onClose={() => {}} />);
    await flush();
    expect(dispatch).toHaveBeenCalledWith({ type: 'ui:vault_settings_loaded', settings: DEFAULT_VAULT_SETTINGS });
    view.rerender(<MemoriesDialog state={state({ vaultSettings: DEFAULT_VAULT_SETTINGS })} actions={actions()} vault={vault} dispatch={dispatch} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('switch', { name: AUTO_LABEL }));
    await flush();
    expect(screen.getByRole('alert').textContent).toBe('sem resposta');
  });

  it('adds a memory (≤ 200 chars) and shows the scan warning the daemon returns', async () => {
    const a = actions({ add: vi.fn(() => Promise.resolve({ memory: memory(9, 'projeto', 'Docs em https://x.dev'), warnings: ['contém link: o Jarbas vai ver esta memória como BLOQUEADA'] })) });
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Categoria' }), { target: { value: 'projeto' } });
    const input = screen.getByRole('textbox', { name: 'Nova memória' }) as HTMLInputElement;
    expect(input.maxLength).toBe(200);
    fireEvent.change(input, { target: { value: 'Docs em https://x.dev' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar' }));
    await flush();
    expect(a.add).toHaveBeenCalledWith('projeto', 'Docs em https://x.dev');
    expect(screen.getByRole('status').textContent).toContain('BLOQUEADA');
    expect(input.value).toBe('');
  });

  it('mirrors the daemon limit client-side (over 200 chars is not sent)', async () => {
    const a = actions();
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Nova memória' }), { target: { value: 'x'.repeat(201) } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar' }));
    await flush();
    expect(a.add).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('200');
  });

  it('shows the daemon refusal (e.g. a duplicate)', async () => {
    const a = actions({ add: vi.fn(() => Promise.reject(new Error('já existe como #1'))) });
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Nova memória' }), { target: { value: 'prefere respostas CURTAS.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar' }));
    await flush();
    expect(screen.getByRole('alert').textContent).toBe('já existe como #1');
  });

  it('edits (replace) a memory', async () => {
    const a = actions();
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Editar #3' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Texto da memória #3' }), { target: { value: 'Usa Linux.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));
    await flush();
    expect(a.update).toHaveBeenCalledWith(3, 'Usa Linux.', 'fato');
  });

  it('deleting is ONE real single click: the memory leaves the list at once, "Desfazer" brings it back, and the daemon deletes only after 30 s', async () => {
    vi.useFakeTimers({ now: T0 });
    const a = actions();
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} trustedOnly={false} />);
    const del = screen.getByRole('button', { name: 'Apagar #1' });
    fireEvent.click(del, { detail: 0 }); // keyboard "click"
    fireEvent.click(del, { detail: 2 }); // second click of a double-click
    expect(screen.queryByText('Memória #1 apagada.')).toBeNull();
    fireEvent.click(del, { detail: 1 });
    expect(screen.queryByText('Prefere respostas curtas.')).toBeNull();
    expect(screen.getByText('Memória #1 apagada.')).toBeTruthy();
    expect(a.remove).not.toHaveBeenCalled();
    // Desfazer: shown again, never deleted
    fireEvent.click(screen.getByRole('button', { name: 'Desfazer' }));
    expect(screen.getByText('Prefere respostas curtas.')).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(31_000));
    expect(a.remove).not.toHaveBeenCalled();
    // not undone: after 30 s it is deleted for real
    fireEvent.click(screen.getByRole('button', { name: 'Apagar #1' }), { detail: 1 });
    await act(async () => vi.advanceTimersByTime(29_000));
    expect(a.remove).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1_500));
    expect(a.remove).toHaveBeenCalledWith(1);
    expect(a.remove).toHaveBeenCalledTimes(1);
  });

  it('an untrusted (script-made) click never deletes when trustedOnly is on (the default)', async () => {
    const a = actions();
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Apagar #1' }), { detail: 1 });
    expect(screen.getByText('Prefere respostas curtas.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Desfazer' })).toBeNull();
  });

  it('the undo window survives closing the dialog: reopening it still offers "Desfazer"', async () => {
    vi.useFakeTimers({ now: T0 });
    const a = actions();
    const first = render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} trustedOnly={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Apagar #1' }), { detail: 1 });
    first.unmount();
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} trustedOnly={false} />);
    expect(screen.queryByText('Prefere respostas curtas.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Desfazer' }));
    expect(screen.getByText('Prefere respostas curtas.')).toBeTruthy();
  });

  it('shows the superseded history on demand', async () => {
    render(<MemoriesDialog state={state()} actions={actions()} onClose={() => {}} />);
    await history();
    const list = screen.getByRole('list', { name: 'Memórias substituídas' });
    expect(list.querySelector('del')!.textContent).toBe('Usa Windows 10.');
    expect(list.textContent).toContain('substituída por #3');
  });

  it('pending proposals made after untrusted content are shown with the same armed Aprovar', async () => {
    vi.useFakeTimers({ now: T0 });
    const a = actions();
    const proposal = {
      id: 7, status: 'pendente' as const, reason: 'o usuário pediu', createdAt: T0, expiresAt: T0 + 60_000, resolvedAt: null, sourceConversationId: null, untrustedContext: false,
      operations: [{ tipo: 'adicionar' as const, categoria: 'fato' as const, texto: 'Usa pnpm.' }],
    };
    render(<MemoriesDialog state={state({ proposals: [{ ...proposal, untrustedContext: true }] })} actions={a} onClose={() => {}} trustedOnly={false} />);
    const yes = screen.getByRole('button', { name: 'Aprovar' });
    // Too soon after it appeared: not armed yet (a proposal that read untrusted content keeps the arming).
    fireEvent.pointerDown(yes, { button: 0, isPrimary: true });
    fireEvent.click(yes, { detail: 1 });
    expect(a.resolve).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(600));
    fireEvent.pointerDown(yes, { button: 0, isPrimary: true });
    fireEvent.click(yes, { detail: 1 });
    expect(a.resolve).toHaveBeenCalledWith(7, true);
  });

  it('a proposal made in a conversation that read untrusted content shows a visible warning (only then)', () => {
    vi.useFakeTimers({ now: T0 });
    const base = {
      status: 'pendente' as const, reason: 'r', createdAt: T0, expiresAt: T0 + 60_000, resolvedAt: null, sourceConversationId: null,
      operations: [{ tipo: 'adicionar' as const, categoria: 'fato' as const, texto: 'Usa pnpm.' }],
    };
    const proposals = [{ ...base, id: 7, untrustedContext: true }, { ...base, id: 8, untrustedContext: false }];
    render(<MemoriesDialog state={state({ proposals })} actions={actions()} onClose={() => {}} trustedOnly={false} />);
    const warned = screen.getByRole('group', { name: 'Proposta de memória #7' });
    const clean = screen.getByRole('group', { name: 'Proposta de memória #8' });
    expect(warned.textContent).toContain('⚠ feita numa conversa que leu saídas de sessões ou o histórico');
    expect(clean.textContent).not.toContain('⚠');
  });

  it('a pending proposal stops being actionable at its expiry (the dialog clock ticks)', () => {
    vi.useFakeTimers({ now: T0 });
    const proposal = {
      id: 8, status: 'pendente' as const, reason: 'r', createdAt: T0, expiresAt: T0 + 1500, resolvedAt: null, sourceConversationId: null, untrustedContext: false,
      operations: [{ tipo: 'adicionar' as const, categoria: 'fato' as const, texto: 'Usa pnpm.' }],
    };
    render(<MemoriesDialog state={state({ proposals: [proposal] })} actions={actions()} onClose={() => {}} trustedOnly={false} />);
    expect(screen.getByRole('button', { name: 'Aprovar' })).toBeTruthy();
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.queryByRole('button', { name: 'Aprovar' })).toBeNull();
    expect(screen.getByText('expirou')).toBeTruthy();
  });

  it('a failed proposal decision shows its error and the card can be tried again', async () => {
    vi.useFakeTimers({ now: T0 });
    const a = actions({ resolve: vi.fn(() => Promise.reject(new Error('limite de memórias atingido'))) });
    const proposal = {
      id: 7, status: 'pendente' as const, reason: 'r', createdAt: T0, expiresAt: T0 + 60_000, resolvedAt: null, sourceConversationId: null, untrustedContext: false,
      operations: [{ tipo: 'adicionar' as const, categoria: 'fato' as const, texto: 'Usa pnpm.' }],
    };
    render(<MemoriesDialog state={state({ proposals: [proposal] })} actions={a} onClose={() => {}} trustedOnly={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Recusar' }));
    await flush();
    expect(a.resolve).toHaveBeenCalledWith(7, false);
    expect(screen.getByText(/Falhou: limite de memórias atingido/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Recusar' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('edit Salvar is disabled while nothing changed', () => {
    render(<MemoriesDialog state={state()} actions={actions()} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Editar #3' }));
    const save = screen.getByRole('button', { name: 'Salvar' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Categoria da memória #3' }), { target: { value: 'projeto' } });
    expect(save.disabled).toBe(false);
    fireEvent.change(screen.getByRole('combobox', { name: 'Categoria da memória #3' }), { target: { value: 'fato' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Texto da memória #3' }), { target: { value: 'Usa Windows 11.  ' } });
    expect(save.disabled).toBe(true);
  });

  it('the open "substituídas" list is refreshed after an edit and after a delete', async () => {
    const a = actions();
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} trustedOnly={false} />);
    await history();
    expect(a.history).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Editar #3' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Texto da memória #3' }), { target: { value: 'Usa Linux.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));
    await flush();
    expect(a.history).toHaveBeenCalledTimes(2);
    vi.useFakeTimers({ now: T0 });
    fireEvent.click(screen.getByRole('button', { name: 'Apagar #1' }), { detail: 1 });
    await act(async () => vi.advanceTimersByTime(31_000));
    expect(a.history).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('list', { name: 'Memórias substituídas' })).toBeTruthy();
  });

  it('the history is not reloaded after an edit when it is closed', async () => {
    const a = actions();
    render(<MemoriesDialog state={state()} actions={a} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Editar #3' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Texto da memória #3' }), { target: { value: 'Usa Linux.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));
    await flush();
    expect(a.history).not.toHaveBeenCalled();
  });

  it('malicious memory text stays text', () => {
    render(<MemoriesDialog state={state({ memories: [memory(5, 'fato', '<img src=x onerror="window.__m=1">')] })} actions={actions()} onClose={() => {}} />);
    expect(document.querySelector('[role="dialog"] img')).toBeNull();
    expect(screen.getByText('<img src=x onerror="window.__m=1">')).toBeTruthy();
  });
});

describe('SoulDialog', () => {
  it('loads the Alma, counts up to 2 000 and saves', async () => {
    const a = actions();
    render(<SoulDialog actions={a} onClose={() => {}} />);
    await flush();
    const box = screen.getByRole('textbox', { name: 'Alma do Jarbas' }) as HTMLTextAreaElement;
    expect(box.value).toBe('Fale como um mordomo.');
    expect(box.maxLength).toBe(2000);
    expect(screen.getByText('21/2000')).toBeTruthy();
    expect(screen.getByText(/Não muda as regras de segurança/)).toBeTruthy();
    expect(screen.getByText(/na próxima conversa/)).toBeTruthy();
    fireEvent.change(box, { target: { value: ' Me chame de senhor. ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));
    await flush();
    expect(a.setSoul).toHaveBeenCalledWith(' Me chame de senhor. ');
    expect(screen.getByRole('status').textContent).toBe('salvo');
    expect(box.value).toBe('Me chame de senhor.');
  });
});

describe('SoulDialog — failures', () => {
  it('a failed load never lets Salvar wipe the Alma; "tentar de novo" reloads it', async () => {
    let fail = true;
    const a = actions({ getSoul: vi.fn(() => (fail ? Promise.reject(new Error('sem resposta do Jarbas')) : Promise.resolve('Fale como um mordomo.'))) });
    render(<SoulDialog actions={a} onClose={() => {}} />);
    await flush();
    expect(screen.getByRole('alert').textContent).toContain('sem resposta do Jarbas');
    const box = screen.getByRole('textbox', { name: 'Alma do Jarbas' }) as HTMLTextAreaElement;
    const save = screen.getByRole('button', { name: 'Salvar' }) as HTMLButtonElement;
    expect(box.disabled).toBe(true);
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    await flush();
    expect(a.setSoul).not.toHaveBeenCalled();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Tentar de novo' }));
    await flush();
    expect(a.getSoul).toHaveBeenCalledTimes(2);
    expect(box.value).toBe('Fale como um mordomo.');
    expect(box.disabled).toBe(false);
    expect(save.disabled).toBe(true); // nothing changed yet
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tentar de novo' })).toBeNull();
  });

  it('a set_soul refusal is shown as an alert and keeps the text', async () => {
    const a = actions({ setSoul: vi.fn(() => Promise.reject(new Error('a Alma tem no máximo 2000 caracteres'))) });
    render(<SoulDialog actions={a} onClose={() => {}} />);
    await flush();
    const box = screen.getByRole('textbox', { name: 'Alma do Jarbas' }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'Novo tom.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));
    await flush();
    expect(screen.getByRole('alert').textContent).toBe('a Alma tem no máximo 2000 caracteres');
    expect(screen.queryByRole('status')).toBeNull();
    expect(box.value).toBe('Novo tom.');
  });
});

describe('SoulDialog — unsaved text', () => {
  const mount = async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    render(
      <DialogTabsContext.Provider value={{ tabs: MIND_TABS, current: 'soul', onSelect }}>
        <SoulDialog actions={actions({ getSoul: vi.fn(() => Promise.resolve('')) })} onClose={onClose} />
      </DialogTabsContext.Provider>,
    );
    await flush();
    const box = screen.getByRole('textbox', { name: 'Alma do Jarbas' }) as HTMLTextAreaElement;
    return { onClose, onSelect, box, save: screen.getByRole('button', { name: 'Salvar' }) as HTMLButtonElement };
  };

  it('has an example as placeholder, and Salvar only when changed', async () => {
    const t = await mount();
    expect(t.box.placeholder).toContain('me chame de chefe');
    expect(t.save.disabled).toBe(true);
    fireEvent.change(t.box, { target: { value: 'Seja breve.' } });
    expect(t.save.disabled).toBe(false);
    fireEvent.click(t.save);
    await flush();
    expect(t.save.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(t.onClose).toHaveBeenCalledTimes(1);
  });

  it('asks before closing or switching tab with unsaved text; "Continuar editando" keeps it', async () => {
    const t = await mount();
    fireEvent.change(t.box, { target: { value: 'Seja breve.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(screen.getByRole('group', { name: 'Descartar as alterações?' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continuar editando' }));
    expect(t.box.value).toBe('Seja breve.');
    expect(t.onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: 'Vault' }));
    expect(t.onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Descartar' }));
    expect(t.onSelect).toHaveBeenCalledWith('vault');
    fireEvent.click(screen.getByRole('button', { name: 'Continuar editando' })); // the mocked host did not switch
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }); // a second Esc keeps editing
    expect(screen.queryByRole('group', { name: 'Descartar as alterações?' })).toBeNull();
    expect(t.onClose).not.toHaveBeenCalled();
  });
});

describe('Dialogs host', () => {
  it('opens the Memórias and Alma dialogs over the request channel', async () => {
    const calls: RequestInput[] = [];
    const rpc: Rpc = {
      request: vi.fn(async (req: RequestInput) => {
        calls.push(req);
        return req.type === 'get_soul' ? { text: 'Alma.' } : null;
      }),
      pickFolder: async () => undefined,
      dispose: () => {},
    };
    const store = new Store(() => {});
    render(<Dialogs store={store} rpc={rpc} geometry={createWindowGeometry()} />);
    act(() => store.dispatch({ type: 'ui:open_dialog', kind: 'memories' }));
    expect(screen.getByRole('dialog', { name: 'Memórias do Jarbas' })).toBeTruthy();
    act(() => store.dispatch({ type: 'ui:open_dialog', kind: 'soul' }));
    await flush();
    expect((screen.getByRole('textbox', { name: 'Alma do Jarbas' }) as HTMLTextAreaElement).value).toBe('Alma.');
    expect(calls.map((c) => c.type)).toContain('get_soul');
  });

  it('opens the Tarefas dialog on the task the island asked for', async () => {
    const calls: RequestInput[] = [];
    const rpc: Rpc = {
      request: vi.fn(async (req: RequestInput) => {
        calls.push(req);
        return null;
      }),
      pickFolder: async () => undefined,
      dispose: () => {},
    };
    const store = new Store(() => {});
    render(<Dialogs store={store} rpc={rpc} geometry={createWindowGeometry()} />);
    act(() => store.dispatch({ type: 'ui:open_dialog', kind: 'tasks', taskId: 7 }));
    await flush();
    expect(screen.getByRole('dialog', { name: 'Tarefas' })).toBeTruthy();
    expect(calls).toContainEqual({ type: 'get_task', id: 7 });
  });
});

describe('MemoriesDialog: the clock behind a proposal that lasts days', () => {
  it('does not tick every second; near the expiry it does, and the expiry shows on time', () => {
    vi.useFakeTimers({ now: T0 });
    const week = 7 * 24 * 3600_000;
    const proposal = {
      id: 7, status: 'pendente' as const, reason: 'r', createdAt: T0, expiresAt: T0 + week, resolvedAt: null, sourceConversationId: null, untrustedContext: false,
      operations: [{ tipo: 'adicionar' as const, categoria: 'fato' as const, texto: 'x' }],
    };
    const clock = vi.fn(() => Date.now());
    render(<MemoriesDialog state={state({ proposals: [proposal] })} actions={actions()} onClose={() => {}} clock={clock} />);
    clock.mockClear();
    act(() => void vi.advanceTimersByTime(10_000));
    expect(clock.mock.calls.length).toBeLessThan(3);
    act(() => void vi.advanceTimersByTime(week - 10_000 - 100));
    expect(screen.queryByText('expirou')).toBeNull();
    act(() => void vi.advanceTimersByTime(1_100));
    expect(screen.getByText('expirou')).toBeTruthy();
    act(() => void vi.advanceTimersByTime(4_000));
    expect(screen.queryByRole('group', { name: 'Proposta de memória #7' })).toBeNull();
  });
});
