// @vitest-environment jsdom
import type { ExternalIndexStatus } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FirstRunSessions } from '../../src/renderer/dialogs/FirstRunSessions';
import type { ExternalActions } from '../../src/renderer/external/actions';
import { INDEX_INTRO, indexSummary } from '../../src/renderer/external/model';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const status = (o: Partial<ExternalIndexStatus> = {}): ExternalIndexStatus => ({
  mode: 'off',
  scanning: false,
  persisted: false,
  total: 42,
  byProvider: { claude: 37, codex: 5, opencode: 0 },
  folders: [
    { cwd: 'C:\\p\\a', count: 30 },
    { cwd: 'C:\\p\\b', count: 12 },
  ],
  scopeFolders: [],
  ...o,
});
function mount(initial: ExternalIndexStatus) {
  const external = {
    indexStatus: vi.fn(async () => initial),
    setIndex: vi.fn(async (mode) => status({ mode, persisted: true, scanning: true })),
  } as unknown as ExternalActions;
  render(<FirstRunSessions external={external} trustedOnly={false} />);
  return external;
}
const flush = () =>
  act(async () => {
    await Promise.resolve();
  });
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });

describe('indexSummary', () => {
  it('counts per tool, folders, singular/plural and the "at least" note for a preview', () => {
    expect(indexSummary(status())).toBe('Encontrei 37 sessões do Claude Code, 5 do Codex em 2 pastas. (pelo menos; conto as mais recentes de cada ferramenta)');
    expect(indexSummary(status({ persisted: true, byProvider: { claude: 1, codex: 0, opencode: 0 }, total: 1, folders: [{ cwd: 'C:\\p', count: 1 }] }))).toBe('Encontrei 1 sessão do Claude Code em 1 pasta.');
    expect(indexSummary(status({ total: 0, byProvider: { claude: 0, codex: 0, opencode: 0 }, folders: [] }))).toBe('Não encontrei sessões ainda.');
    expect(indexSummary(status({ persisted: true, byProvider: { claude: 0, codex: 3, opencode: 2 }, total: 5 }))).toBe('Encontrei 3 sessões do Codex, 2 do opencode em 2 pastas.');
  });
});

describe('FirstRunSessions (spec A step 3, item 0 §2)', () => {
  it('asks with the recommended default and writes nothing until the user chooses', async () => {
    const external = mount(status());
    await flush();
    expect(screen.getByText(INDEX_INTRO)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Sim, conhecer todas \(recomendado\)/ })).toBeTruthy();
    expect(external.setIndex).not.toHaveBeenCalled();
  });

  it('"Sim, conhecer todas" sets mode all, then follows the scan until it ends', async () => {
    vi.useFakeTimers();
    const external = mount(status());
    await flush();
    click(screen.getByRole('button', { name: /Sim, conhecer todas/ }));
    await flush();
    expect(external.setIndex).toHaveBeenCalledWith('all');
    expect(screen.getByText(/Conhecendo… 42 sessões/)).toBeTruthy();
    (external.indexStatus as ReturnType<typeof vi.fn>).mockResolvedValue(status({ mode: 'all', persisted: true, scanning: false }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(screen.getByText('Pronto: conheço 42 sessões em 2 pastas.')).toBeTruthy();
  });

  it('"Escolher pastas…" lists the folders ticked; sends exactly the ticked ones; hostile names are shown clean and cannot be picked', async () => {
    const hostile = 'C:\\x\u202E\u001b[2Jevil';
    const external = mount(
      status({
        folders: [
          { cwd: 'C:\\p\\a', count: 30 },
          { cwd: 'C:\\p\\b', count: 12 },
          { cwd: hostile, count: 1 },
        ],
      }),
    );
    await flush();
    click(screen.getByRole('button', { name: /Escolher pastas/ }));
    expect(document.body.textContent).not.toContain('\u202E');
    expect(document.body.textContent).not.toContain('\u001b');
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes).toHaveLength(3);
    expect(boxes[2]!.disabled).toBe(true);
    click(boxes[1]!); // untick b
    click(screen.getByRole('button', { name: 'Conhecer só as marcadas' }));
    await flush();
    expect(external.setIndex).toHaveBeenCalledWith('folders', ['C:\\p\\a']);
  });

  it('with no folder ticked "Conhecer só as marcadas" is disabled', async () => {
    const external = mount(status());
    await flush();
    click(screen.getByRole('button', { name: /Escolher pastas/ }));
    for (const b of screen.getAllByRole('checkbox') as HTMLInputElement[]) click(b);
    expect((screen.getByRole('button', { name: 'Conhecer só as marcadas' }) as HTMLButtonElement).disabled).toBe(true);
    expect(external.setIndex).not.toHaveBeenCalled();
  });

  it('"Agora não" changes nothing; an error shows a fixed label', async () => {
    const external = mount(status());
    await flush();
    click(screen.getByRole('button', { name: 'Agora não' }));
    expect(external.setIndex).not.toHaveBeenCalled();
    cleanup();
    const e2 = mount(status());
    (e2.setIndex as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom: C:\\segredo'));
    await flush();
    click(screen.getByRole('button', { name: /Sim, conhecer todas/ }));
    await flush();
    expect(document.body.textContent).toContain('não consegui falar com o Jarbas');
    expect(document.body.textContent).not.toContain('segredo');
  });

  it('when the index is already on it says so and offers to change', async () => {
    mount(status({ mode: 'all', persisted: true }));
    await flush();
    expect(screen.getByText(/O Jarbas já conhece suas sessões/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mudar escolha' })).toBeTruthy();
  });

  it('changing the choice of an index that is on offers "Desligar o índice" (not "Agora não"): it sets mode off and says what happened', async () => {
    const external = mount(status({ mode: 'all', persisted: true }));
    (external.setIndex as ReturnType<typeof vi.fn>).mockResolvedValueOnce(status({ mode: 'off', persisted: false, total: 0, byProvider: { claude: 0, codex: 0, opencode: 0 }, folders: [] }));
    await flush();
    click(screen.getByRole('button', { name: 'Mudar escolha' }));
    expect(screen.queryByRole('button', { name: 'Agora não' })).toBeNull();
    click(screen.getByRole('button', { name: 'Desligar o índice' }));
    await flush();
    expect(external.setIndex).toHaveBeenCalledWith('off');
    expect(screen.getByText(/Índice desligado: apaguei o que o Jarbas tinha guardado/)).toBeTruthy();
  });
});
