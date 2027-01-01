// @vitest-environment jsdom
import { DEFAULT_VOICE_SETTINGS, type VoiceState } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DockBar, type DockBarProps } from '../../src/renderer/pages/dock/DockBar';
import { MENU_DIALOGS } from '../../src/renderer/quick-menu/QuickMenu';
import { initialState } from '../../src/renderer/state/reducers';
import type { SessionView, UiState } from '../../src/renderer/state/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const T0 = 1_000_000;
const sv = (id: string, status: SessionView['status']): SessionView => ({
  id,
  nodeId: 'n',
  role: 'worker',
  status,
  createdAt: 1,
  updatedAt: 1,
  kind: 'pty',
  preset: 'shell',
  projectRoot: 'C:\\p',
  title: `sessão ${id}`,
  askingUser: status === 'waiting_user',
});
const voice = (over: Partial<VoiceState> = {}): VoiceState => ({
  phase: 'sleeping',
  mic: 'watching',
  enabled: true,
  muted: false,
  engines: { whisper: 'ready', piper: 'ready', wake: 'ready' },
  settings: DEFAULT_VOICE_SETTINGS,
  items: [],
  devices: { inputs: [], outputs: [] },
  ...over,
});
const baseState = (over: Partial<UiState> = {}): UiState => ({
  ...initialState,
  conn: 'open',
  sessions: { a: sv('a', 'running'), b: sv('b', 'waiting_user'), c: sv('c', 'stalled') },
  autonomy: { global: 'automatico', projects: {} }, // the shipped default (17/11): no chip
  voice: voice(),
  ...over,
});

function show(over: Partial<DockBarProps> = {}, { productionTrust = false }: { productionTrust?: boolean } = {}) {
  const all: DockBarProps = {
    state: baseState(),
    conn: { state: 'open' },
    confirm: vi.fn(async () => null),
    resolveProposal: vi.fn(async () => null),
    openDialog: vi.fn(),
    focusSession: vi.fn(),
    dismissPairedAlert: vi.fn(),
    onCanvasMode: vi.fn(),
    onQuit: vi.fn(),
    onRetry: vi.fn(),
    voice: { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn() },
    clock: () => T0,
    trustedOnly: false,
    ...over,
  };
  // productionTrust: the production default (trustedOnly omitted → only browser-generated events confirm)
  const { trustedOnly, ...rest } = all;
  const props: DockBarProps = productionTrust ? rest : { ...rest, ...(trustedOnly !== undefined ? { trustedOnly } : {}) };
  render(<DockBar {...props} />);
  return all;
}

describe('DockBar (spec §2: counts, autonomy, mic, quick actions, Canvas, approval cards)', () => {
  it('shows the counts, the autonomy, the mic and a drag grip; "Canvas" (in the Menu, Sistema group) switches the mode', () => {
    const p = show({ state: baseState({ autonomy: { global: 'perguntar', projects: {} } }) });
    expect(screen.getByRole('button', { name: /Sessões: 1 rodando, 1 aguardando, 1 ociosa/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Autonomia: Perguntar/ })).toBeTruthy();
    expect(document.querySelector('[data-ui="mic"]')?.getAttribute('data-mic')).toBe('watching');
    expect(document.querySelector('.jx-grip')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Canvas' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    expect(within(screen.getByRole('group', { name: 'Sistema' })).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Backup', 'Painel (HUD)', 'Ajuda e tutorial', 'O que pedir', 'Canvas', 'Sair do Jarbas']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Canvas' }), { detail: 1 });
    expect(p.onCanvasMode).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('"Sair do Jarbas" (last item of Sistema) asks main to quit; the global Menu shortcut (open_menu) opens the dock Menu', async () => {
    const p = show();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sair do Jarbas' }), { detail: 1 });
    expect(p.onQuit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
    const { OPEN_MENU_EVENT } = await import('../../src/renderer/quick-menu/open-menu');
    act(() => {
      window.dispatchEvent(new Event(OPEN_MENU_EVENT));
    });
    expect(screen.getByRole('menu', { name: 'Menu' })).toBeTruthy();
  });

  it('an auto-saved notice shows even when nothing else waits, with its "Desfazer"', () => {
    show({ state: baseState({ sessions: {}, autoSaved: [{ proposalId: 7, texts: ['gosta de café'], at: T0 }] }), undoAuto: vi.fn(async () => null), dismissAutoSaved: vi.fn() });
    expect(screen.getByText(/gosta de café/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Desfazer/ })).toBeTruthy();
  });

  it('the bar carries only two actions — "Nova sessão" (primary) and "Menu" — after the grip and the status', () => {
    const p = show();
    const actions = [...document.querySelectorAll('.jk-bar .jk-action')].map((b) => b.getAttribute('aria-label') ?? b.textContent);
    expect(actions).toEqual(['Nova sessão', 'Menu']);
    const menu = screen.getByRole('button', { name: 'Menu' });
    expect(menu.getAttribute('aria-haspopup')).toBe('menu');
    expect(menu.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('.jk-bar')!.lastElementChild).toBe(menu);
    expect(document.querySelector('.jx-grip')!.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Nova sessão' }));
    expect(p.openDialog).toHaveBeenCalledWith('new_session');
  });

  it('the menu opens downward, in the flow right below the bar (before any card), so the dock window grows to fit it', () => {
    show({ state: baseState({ pairedAlert: T0 }) });
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const menu = screen.getByRole('menu', { name: 'Menu' });
    const area = document.querySelector('.jk-menu-area')!;
    expect(area.contains(menu)).toBe(true);
    expect(document.querySelector('.jk-bar')!.nextElementSibling).toBe(area);
    expect(area.nextElementSibling).toBe(document.querySelector('.jk-cards'));
    expect(screen.getByRole('button', { name: 'Menu' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('menu keyboard: ArrowDown opens at the first item, arrows wrap, Esc closes and returns the focus; a click outside closes', () => {
    show();
    const btn = screen.getByRole('button', { name: 'Menu' });
    fireEvent.keyDown(btn, { key: 'ArrowDown' });
    const all = screen.getAllByRole('menuitem');
    expect(document.activeElement).toBe(all[0]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(all.at(-1));
    expect(all.at(-1)!.textContent).toBe('Sair do Jarbas');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(btn);
    fireEvent.click(btn, { detail: 1 });
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('the counts pill brings the first waiting session to the front, else the first one; with none it does nothing (never "Nova sessão")', () => {
    const p = show();
    fireEvent.click(screen.getByRole('button', { name: /Sessões:/ }));
    expect(p.focusSession).toHaveBeenCalledWith('b');
    expect(p.openDialog).not.toHaveBeenCalled();
    cleanup();
    const q = show({ state: baseState({ sessions: { a: sv('a', 'running') } }) });
    fireEvent.click(screen.getByRole('button', { name: /Sessões:/ }));
    expect(q.focusSession).toHaveBeenCalledWith('a');
    cleanup();
    const r = show({ state: baseState({ sessions: {} }) });
    const pill = screen.getByRole('button', { name: /Sessões:/ });
    expect(pill.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(pill);
    expect(r.focusSession).not.toHaveBeenCalled();
    expect(r.openDialog).not.toHaveBeenCalled();
  });

  it('after the supervisor gave up (conn error) "Tentar novamente" asks main to retry; not shown otherwise', () => {
    const p = show({ state: baseState({ conn: 'error' }), conn: { state: 'error', detail: 'o Jarbas parou' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tentar novamente' }));
    expect(p.onRetry).toHaveBeenCalledTimes(1);
    cleanup();
    show({ state: baseState({ conn: 'reconnecting' }), conn: { state: 'reconnecting' } });
    expect(screen.queryByRole('button', { name: 'Tentar novamente' })).toBeNull();
  });

  it('with the production default (trustedOnly) a synthetic click never confirms a Jarbas request', () => {
    vi.useFakeTimers({ now: T0 });
    try {
      const p = show(
        { clock: () => Date.now(), state: baseState({ approvals: [{ id: 'r1', action: 'send_to_session', sessionId: 'a', summary: 'Jarbas quer enviar: pnpm build', createdAt: T0 - 1000, expiresAt: T0 + 30_000 }] }) },
        { productionTrust: true },
      );
      act(() => vi.advanceTimersByTime(600));
      const yes = document.querySelector('.ji-approval .ji-yes')!;
      fireEvent.pointerDown(yes, { button: 0, isPrimary: true });
      fireEvent.click(yes, { detail: 1 });
      expect(p.confirm).not.toHaveBeenCalled();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('the menu is the island\'s (same groups, same order), each item asking main for its dialog; the autonomy and task pills too', () => {
    const task = { id: 1, title: 't', projectRoot: 'C:\\p', cwd: 'C:\\p', branch: null, status: 'em_andamento' as const, summary: '', card: null, createdAt: 1, updatedAt: 1, startedAt: 1, doneAt: null, cancelledAt: null, archivedAt: null, lastActivityAt: T0, sessionIds: [] };
    const p = show({ state: baseState({ tasks: [task], tasksLoaded: true, autonomy: { global: 'perguntar', projects: { 'C:\\p': 'autonomo_total' } } }) });
    const dialogs = MENU_DIALOGS.flatMap((g) => g.items);
    expect(MENU_DIALOGS.map((g) => [g.title, g.items.map((i) => i.label)])).toEqual([
      ['Trabalho', ['Tarefas', 'Sessões', 'Sessões externas', 'Projetos']],
      ['Mente', ['Memória']],
      ['Capacidades', ['Cérebro', 'Conexões', 'Skills', 'Rotinas', 'Outros agentes', 'Celular']],
      ['Voz e autonomia', ['Voz', 'Autonomia']],
      ['Sistema', ['Backup', 'Painel (HUD)', 'Ajuda e tutorial', 'O que pedir']],
    ]);
    for (const a of dialogs) {
      fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
      fireEvent.click(screen.getByRole('menuitem', { name: a.label }), { detail: 1 });
    }
    expect((p.openDialog as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).toEqual(dialogs.map((a) => a.kind));
    fireEvent.click(screen.getByRole('button', { name: /Autonomia: Perguntar/ }));
    expect(p.openDialog).toHaveBeenLastCalledWith('autonomy');
    fireEvent.click(screen.getByRole('button', { name: /Tarefas: 1 aberta/ }));
    expect(p.openDialog).toHaveBeenLastCalledWith('tasks');
  });

  it('simpler bar: only the non-zero counts ("Nenhuma sessão" with none); the autonomy chip only off the default or with overrides', () => {
    show({ state: baseState({ sessions: { a: sv('a', 'running'), d: sv('d', 'running') } }) });
    expect(document.querySelector('.jk-pill')!.textContent).toBe('2 rodando');
    // the default level and no override: no chip (Menu → Voz e autonomia → Autonomia still opens it)
    expect(document.querySelector('.ji-autonomy')).toBeNull();
    cleanup();
    show({ state: baseState({ sessions: {} }) });
    expect(document.querySelector('.jk-pill')!.textContent).toBe('Nenhuma sessão');
    cleanup();
    show({ state: baseState({ autonomy: { global: 'planejar', projects: {} } }) });
    expect(document.querySelector('.jk-pill')!.textContent).toBe('1 rodando·1 aguardando·1 ociosa');
    expect(document.querySelector('.ji-autonomy')!.textContent).toBe('⚙ Planejar');
  });

  it('at the default level ("automatico", 17/11) the dock chip shows only for an override; a raised project is never invisible', () => {
    const chipFor = (projects: Record<string, 'planejar' | 'perguntar' | 'autonomo_total'>) => {
      cleanup();
      show({ state: baseState({ autonomy: { global: 'automatico', projects } }) });
      return document.querySelector('.ji-autonomy');
    };
    expect(chipFor({})).toBeNull();
    expect(chipFor({ 'C:\p': 'planejar' })!.getAttribute('aria-label')).toContain('1 projeto abaixo do padrão');
    expect(chipFor({ 'C:\p': 'perguntar' })!.getAttribute('aria-label')).toContain('1 projeto abaixo do padrão');
    expect(chipFor({ 'C:\p': 'autonomo_total' })!.textContent).toBe('⚙ Automático · ⚠ 1 em Autônomo total');
  });

  it('with a "perguntar" global (off the default) the dock chip always shows; raised overrides are called out', () => {
    const chipFor = (projects: Record<string, 'planejar' | 'automatico' | 'autonomo_total'>) => {
      cleanup();
      show({ state: baseState({ autonomy: { global: 'perguntar', projects } }) });
      return document.querySelector('.ji-autonomy');
    };
    expect(chipFor({})!.textContent).toBe('⚙ Perguntar');
    expect(chipFor({ 'C:\p': 'automatico' })!.textContent).toBe('⚙ Perguntar · ⚠ 1 projeto acima');
    expect(chipFor({ 'C:\p': 'planejar' })!.getAttribute('aria-label')).toContain('1 projeto abaixo do padrão');
    expect(chipFor({ 'C:\p': 'autonomo_total' })!.textContent).toBe('⚙ Perguntar · ⚠ 1 em Autônomo total');
  });

  it('voice engines missing: a compact muted-mic icon (full text in its tooltip/label) and a "baixe os motores" badge on Menu → Voz e autonomia → Voz', () => {
    const p = show({ state: baseState({ voice: voice({ mic: 'off', engines: { whisper: 'missing', piper: 'missing', wake: 'missing' } }) }) });
    const mic = document.querySelector('[data-ui="mic"]')!;
    expect(mic.querySelector('[data-ui="mic-off"]')).toBeTruthy();
    expect(mic.textContent).toBe('');
    const open = screen.getByRole('button', { name: /Abrir voz/ });
    expect(open.getAttribute('title')).toContain('voz indisponível: baixe os motores');
    fireEvent.click(open);
    expect(p.openDialog).toHaveBeenLastCalledWith('voice');
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const item = screen.getByRole('menuitem', { name: 'Voz' });
    expect(item.querySelector('.jq-badge')!.textContent).toBe('baixe os motores');
    expect(document.getElementById(item.getAttribute('aria-describedby')!)!.textContent).toBe('baixe os motores');
  });

  it('a Jarbas request drops from the bar as a card; Confirmar sends brain_confirm; a Claude ask focuses its session window', () => {
    // the card's arming (useArmedConfirm) reads the clock: a fake clock that advances, as in island.test.tsx
    vi.useFakeTimers({ now: T0 });
    try {
      const now = T0;
      const p = show({
        clock: () => Date.now(),
        state: baseState({
          approvals: [{ id: 'r1', action: 'send_to_session', sessionId: 'a', summary: 'Jarbas quer enviar: pnpm build', createdAt: now - 1000, expiresAt: now + 30_000 }],
          claudeAsks: [{ requestId: 'p1', sessionId: 'b', tool: 'Bash(rm -rf dist)', at: now }],
        }),
      });
      expect(document.querySelector('.jk-attn')).toBeTruthy();
      const card = document.querySelector('.ji-approval')!;
      expect(card.textContent).toContain('pnpm build');
      act(() => vi.advanceTimersByTime(600)); // past the card's arming delay
      const yes = card.querySelector('.ji-yes')!;
      fireEvent.pointerDown(yes, { button: 0, isPrimary: true });
      fireEvent.click(yes, { detail: 1 });
      expect(p.confirm).toHaveBeenCalledWith('r1', true);
      fireEvent.click(screen.getByRole('button', { name: /Pediu permissão para Bash\(rm -rf dist\)/ }));
      expect(p.focusSession).toHaveBeenCalledWith('b');
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('while not connected the bar says so instead of the counts; the mic is absent until the first voice_state', () => {
    show({ state: baseState({ conn: 'reconnecting', voice: undefined }), conn: { state: 'reconnecting', detail: 'nova tentativa em 3 s' } });
    expect(screen.getByText('Reconectando…')).toBeTruthy();
    expect(screen.getByText('nova tentativa em 3 s')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sessões:/ })).toBeNull();
    expect(document.querySelector('[data-ui="mic"]')).toBeNull();
  });

  it('the paired alert shows with "Entendi"', () => {
    const p = show({ state: baseState({ pairedAlert: T0 }) });
    fireEvent.click(screen.getByRole('button', { name: 'Entendi' }));
    expect(p.dismissPairedAlert).toHaveBeenCalled();
  });
});
