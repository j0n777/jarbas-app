// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Island, type IslandProps } from '../../src/renderer/island/Island';
import { fitMenu } from '../../src/renderer/quick-menu/QuickMenu';
import { initialState } from '../../src/renderer/state/reducers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

function setup(over: Partial<IslandProps> = {}, { withMode = true }: { withMode?: boolean } = {}) {
  const all: IslandProps = {
    state: { ...initialState, conn: 'open', autonomy: { global: 'perguntar', projects: {} } },
    minimized: [],
    onFocusSession: vi.fn(),
    confirm: vi.fn(async () => null),
    resolveProposal: vi.fn(async () => null),
    openDialog: vi.fn(),
    onModeSystem: vi.fn(),
    onQuit: vi.fn(),
    trustedOnly: false,
    ...over,
  };
  const { onModeSystem, ...rest } = all;
  const props: IslandProps = withMode && onModeSystem ? { ...rest, onModeSystem } : rest;
  render(<Island {...props} />);
  const island = document.querySelector<HTMLElement>('[data-ui="island"]')!;
  act(() => {
    fireEvent.mouseEnter(island);
  });
  return { props, island };
}
const menuButton = () => screen.getByRole('button', { name: 'Menu' });
const openByMouse = () => fireEvent.click(menuButton(), { detail: 1 });
const items = () => screen.getAllByRole('menuitem');

/** The menu's groups and items, in order (the decided layout). */
const LAYOUT = [
  ['Trabalho', ['Tarefas', 'Sessões', 'Sessões externas', 'Projetos']],
  ['Mente', ['Memória']],
  ['Capacidades', ['Cérebro', 'Conexões', 'Skills', 'Rotinas', 'Outros agentes', 'Celular']],
  ['Voz e autonomia', ['Voz', 'Autonomia']],
  ['Sistema', ['Backup', 'Painel (HUD)', 'Ajuda e tutorial', 'O que pedir', 'Modo sistema', 'Sair do Jarbas']],
] as const;

describe('island: one top row with "Nova sessão" and one "Menu"', () => {
  it('the expanded island has no footer: "Nova sessão" and "Menu" are only in the top row; nothing else until the menu opens', () => {
    const { props } = setup();
    expect(document.querySelector('.ji-actions')).toBeNull();
    const tools = [...document.querySelectorAll('.ji-tools button')].map((b) => b.getAttribute('aria-label'));
    expect(tools).toEqual(['Nova sessão', 'Menu']);
    for (const name of ['Backup', 'Rotinas', 'Memórias', 'Alma do Jarbas', 'Modo sistema', 'Sessões externas']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Nova sessão' }));
    expect(props.openDialog).toHaveBeenCalledWith('new_session');
  });

  it('the Menu button is a real, tabbable menu button (aria-haspopup, aria-expanded, aria-controls)', () => {
    setup();
    const b = menuButton();
    expect(b.tagName).toBe('BUTTON');
    expect(b.tabIndex).toBe(0);
    expect(b.getAttribute('aria-haspopup')).toBe('menu');
    expect(b.getAttribute('aria-expanded')).toBe('false');
    openByMouse();
    expect(b.getAttribute('aria-expanded')).toBe('true');
    expect(b.getAttribute('aria-controls')).toBe(screen.getByRole('menu').id);
  });

  it('opens a role="menu" with the Trabalho / Mente / Capacidades / Voz e autonomia / Sistema groups, each with its items in order', () => {
    setup();
    openByMouse();
    const menu = screen.getByRole('menu', { name: 'Menu' });
    const groups = within(menu).getAllByRole('group');
    expect(groups.map((g) => g.getAttribute('aria-labelledby') && document.getElementById(g.getAttribute('aria-labelledby')!)?.textContent)).toEqual(LAYOUT.map(([t]) => t));
    LAYOUT.forEach(([title, labels], i) => {
      expect(within(screen.getByRole('group', { name: title })).getAllByRole('menuitem').map((m) => m.textContent)).toEqual([...labels]);
      expect(groups[i]).toBe(screen.getByRole('group', { name: title }));
    });
  });

  it('each item calls the same action as the old quick action, and the menu closes after it', () => {
    const { props } = setup();
    const expected: Record<string, string> = {
      Tarefas: 'tasks',
      Sessões: 'sessions',
      'Sessões externas': 'external',
      Conexões: 'connections',
      Projetos: 'register_project',
      Cérebro: 'brain',
      Skills: 'skills',
      Voz: 'voice',
      Rotinas: 'routines',
      Memória: 'memories',
      Autonomia: 'autonomy',
      Backup: 'backup',
      'Painel (HUD)': 'hud',
      'Ajuda e tutorial': 'help',
      'O que pedir': 'commands',
      'Outros agentes': 'agents',
      Celular: 'remote',
    };
    for (const [label, kind] of Object.entries(expected)) {
      openByMouse();
      fireEvent.click(screen.getByRole('menuitem', { name: label }), { detail: 1 });
      expect(props.openDialog).toHaveBeenLastCalledWith(kind);
      expect(screen.queryByRole('menu')).toBeNull();
    }
    expect(props.openDialog).toHaveBeenCalledTimes(Object.keys(expected).length);
    openByMouse();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Modo sistema' }), { detail: 1 });
    expect(props.onModeSystem).toHaveBeenCalledTimes(1);
    expect(props.openDialog).toHaveBeenCalledTimes(Object.keys(expected).length);
  });

  it('"Sair do Jarbas" (last item of Sistema) asks main to quit, and the menu closes', () => {
    const { props } = setup();
    openByMouse();
    const sistema = within(screen.getByRole('group', { name: 'Sistema' })).getAllByRole('menuitem');
    expect(sistema[sistema.length - 1]!.textContent).toBe('Sair do Jarbas');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sair do Jarbas' }), { detail: 1 });
    expect(props.onQuit).toHaveBeenCalledTimes(1);
    expect(props.openDialog).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('every dialog stays reachable: the items plus the tabs of "Projetos" and "Memória" cover every menu dialog of the old Menu', async () => {
    const { MENU_DIALOGS } = await import('../../src/renderer/quick-menu/QuickMenu');
    const { MIND_TABS, PROJECT_TABS } = await import('../../src/renderer/dialogs/tabs');
    const reachable = new Set<string>([...MENU_DIALOGS.flatMap((g) => g.items.map((i) => i.kind)), ...PROJECT_TABS.map((t) => t.kind), ...MIND_TABS.map((t) => t.kind), 'first_run']);
    for (const kind of ['tasks', 'external', 'connections', 'register_project', 'project_rules', 'first_run', 'voice', 'routines', 'memories', 'soul', 'autonomy', 'brain', 'vault', 'reflections', 'skills', 'backup']) expect(reachable.has(kind), kind).toBe(true);
    // at most 6 groups and about a dozen top items (more since "O que pedir", "Outros agentes", "Sessões" and "Celular")
    expect(MENU_DIALOGS.length).toBeLessThanOrEqual(6);
    expect(MENU_DIALOGS.flatMap((g) => g.items).length + 2).toBeLessThanOrEqual(19);
  });

  it('without onModeSystem and onQuit the Sistema group has only Backup, Painel (HUD), Ajuda and O que pedir', () => {
    setup({ onQuit: undefined }, { withMode: false });
    openByMouse();
    expect(within(screen.getByRole('group', { name: 'Sistema' })).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Backup', 'Painel (HUD)', 'Ajuda e tutorial', 'O que pedir']);
  });

  it('Esc closes the menu and gives the focus back to the Menu button — the island itself stays open', () => {
    const { island } = setup();
    fireEvent.keyDown(menuButton(), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items()[0]);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(menuButton());
    expect(island.querySelector('.ji-panel')).not.toBeNull();
  });

  it('a click outside closes it (focus stays where it was); a click on the button toggles it', () => {
    setup();
    openByMouse();
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    openByMouse();
    fireEvent.pointerDown(menuButton());
    openByMouse();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('the window losing focus closes it', () => {
    setup();
    openByMouse();
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('arrow keys move through the items (wrapping), Home/End jump; ArrowUp on the button opens at the last item', () => {
    setup();
    fireEvent.keyDown(menuButton(), { key: 'ArrowUp' });
    const all = items();
    expect(document.activeElement).toBe(all.at(-1));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(all[0]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(all[1]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(all.at(-1));
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement).toBe(all[0]);
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toBe(all.at(-1));
    // every item is reachable by the arrows only (roving focus: never in the Tab order)
    for (const m of all) expect(m.tabIndex).toBe(-1);
  });

  it('opened from the keyboard (Enter/Space → a click with detail 0) the first item takes the focus; a mouse open leaves it on the button', () => {
    setup();
    fireEvent.click(menuButton(), { detail: 0 });
    expect(document.activeElement).toBe(items()[0]);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    menuButton().focus();
    openByMouse();
    expect(document.activeElement).toBe(menuButton());
    // ArrowDown on the button of an open menu moves into it
    fireEvent.keyDown(menuButton(), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items()[0]);
  });

  it('an item chosen from the keyboard gives the focus back to the Menu button before the dialog opens (the dialog returns it there)', () => {
    let focusedAtOpen: Element | null = null;
    setup({ openDialog: vi.fn(() => void (focusedAtOpen = document.activeElement)) });
    fireEvent.keyDown(menuButton(), { key: 'ArrowDown' });
    fireEvent.click(document.activeElement!, { detail: 0 });
    expect(focusedAtOpen).toBe(menuButton());
  });

  it('Tab out of the menu closes it', () => {
    setup();
    fireEvent.keyDown(menuButton(), { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('M1: the menu fits the window — below when it fits, above when there is more room there, capped (scrolling itself) otherwise', () => {
    const H = window.innerHeight; // jsdom: 768
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 232, width: 232, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    const place = (menuTop: number, menuH: number, anchorTop: number) => {
      cleanup();
      const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('role') === 'menu') return rect(menuTop, menuH);
        if (this.classList.contains('jq-anchor')) return rect(anchorTop, 30);
        return rect(0, 0);
      });
      try {
        setup();
        openByMouse();
        const m = screen.getByRole('menu');
        return { up: m.classList.contains('is-up'), max: m.style.maxHeight };
      } finally {
        spy.mockRestore();
      }
    };
    expect(place(300, 378, 270)).toEqual({ up: false, max: '' }); // fits below
    expect(place(H - 100, 378, H - 130)).toEqual({ up: true, max: '' }); // no room below, plenty above
    expect(place(220, 700, 190)).toEqual({ up: false, max: `${H - 220 - 8}px` }); // more room below: capped there
    expect(place(500, 700, 470)).toEqual({ up: true, max: `${470 - 16}px` }); // more room above: capped there
    expect(fitMenu({ top: 100, height: 50 }, { top: 70 }, 768)).toEqual({ up: false });
  });

  it('M1: arrowing through the items never scrolls the page (focus with preventScroll); the menu scrolls itself', () => {
    setup();
    const calls: (FocusOptions | undefined)[] = [];
    const orig = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, o?: FocusOptions) {
      calls.push(o);
      orig.call(this, o);
    });
    try {
      fireEvent.keyDown(menuButton(), { key: 'ArrowDown' });
      fireEvent.keyDown(document.activeElement!, { key: 'End' });
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(calls.length).toBeGreaterThanOrEqual(3);
      expect(calls.every((o) => o?.preventScroll === true)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('M2: a dialog opened from the menu by the keyboard keeps the island open under it, so its close gives the focus back to Menu', () => {
    vi.useFakeTimers();
    const { island } = setup();
    // keyboard only: the pointer leaves the island (its collapse delay runs out)
    act(() => {
      fireEvent.mouseLeave(island);
    });
    fireEvent.keyDown(menuButton(), { key: 'ArrowDown' });
    act(() => vi.advanceTimersByTime(1000));
    expect(island.querySelector('.ji-panel')).not.toBeNull(); // kept open by the keyboard focus
    const btn = menuButton();
    fireEvent.click(document.activeElement!, { detail: 0 }); // Tarefas, from the keyboard: the focus is back on Menu
    expect(document.activeElement).toBe(btn);
    // the dialog (outside the island) takes the focus
    const dlg = document.createElement('div');
    dlg.setAttribute('aria-modal', 'true');
    const inner = document.createElement('button');
    dlg.appendChild(inner);
    document.body.appendChild(dlg);
    try {
      act(() => inner.focus());
      act(() => vi.advanceTimersByTime(1000));
      expect(island.querySelector('.ji-panel')).not.toBeNull();
      expect(menuButton().isConnected).toBe(true);
      // the dialog closes and returns the focus: still the Menu button, still open
      act(() => menuButton().focus());
      expect(document.activeElement).toBe(menuButton());
      // leaving the island for the page (not a dialog) collapses it as before
      const out = document.createElement('button');
      document.body.appendChild(out);
      act(() => out.focus());
      act(() => vi.advanceTimersByTime(1000));
      expect(island.querySelector('.ji-panel')).toBeNull();
      out.remove();
    } finally {
      dlg.remove();
      vi.useRealTimers();
    }
  });

  it('a modal outside the store (pairing, a drop confirmation) that closes without giving the focus back releases the island', () => {
    vi.useFakeTimers();
    try {
      const { island } = setup();
      act(() => {
        fireEvent.mouseLeave(island);
      });
      fireEvent.keyDown(menuButton(), { key: 'ArrowDown' }); // keyboard focus inside the island
      act(() => vi.advanceTimersByTime(1000));
      expect(island.querySelector('.ji-panel')).not.toBeNull();
      const dlg = document.createElement('div');
      dlg.setAttribute('aria-modal', 'true');
      const inner = document.createElement('button');
      dlg.appendChild(inner);
      document.body.appendChild(dlg);
      act(() => inner.focus());
      act(() => vi.advanceTimersByTime(1000));
      expect(island.querySelector('.ji-panel')).not.toBeNull(); // held open under the modal
      // the modal goes away; the focus falls to the body (no event at all)
      act(() => {
        dlg.remove();
      });
      expect(document.activeElement === document.body || document.activeElement === null).toBe(true);
      act(() => vi.advanceTimersByTime(300));
      expect(island.querySelector('.ji-panel')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('simpler compact island: only the non-zero counts, "Nenhuma sessão" with none; no autonomy chip at the default level', () => {
    cleanup();
    render(<Island state={{ ...initialState, conn: 'open', autonomy: { global: 'automatico', projects: {} } }} minimized={[]} onFocusSession={() => {}} confirm={async () => null} resolveProposal={async () => null} openDialog={() => {}} />);
    expect(document.querySelector('.ji-pill')!.textContent).toBe('Nenhuma sessão');
    expect(document.querySelector('.ji-autonomy')).toBeNull();
    cleanup();
    const sv = (id: string, status: 'running' | 'waiting_user') => ({ id, nodeId: 'n', role: 'worker' as const, status, createdAt: 1, updatedAt: 1, kind: 'pty' as const, preset: 'shell', projectRoot: 'C:\\p', title: id, askingUser: status === 'waiting_user' });
    render(<Island state={{ ...initialState, conn: 'open', sessions: { a: sv('a', 'running'), b: sv('b', 'running'), c: sv('c', 'waiting_user') }, autonomy: { global: 'perguntar', projects: {} } }} minimized={[]} onFocusSession={() => {}} confirm={async () => null} resolveProposal={async () => null} openDialog={() => {}} />);
    expect(document.querySelector('.ji-pill')!.textContent).toBe('2 rodando·1 aguardando');
    expect(document.querySelector('.ji-pill')!.getAttribute('aria-label')).toContain('2 rodando, 1 aguardando, 0 ociosa');
    expect(document.querySelector('.ji-autonomy')!.textContent).toBe('⚙ Perguntar'); // off the default: the chip shows
  });

  it('collapsing the island closes the menu (it does not come back open)', () => {
    vi.useFakeTimers();
    try {
      const { island } = setup();
      openByMouse();
      act(() => {
        fireEvent.mouseLeave(island);
      });
      act(() => vi.advanceTimersByTime(1000));
      expect(island.querySelector('.ji-panel')).toBeNull();
      act(() => {
        fireEvent.mouseEnter(island);
      });
      expect(screen.queryByRole('menu')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('island: what a waiting card opens', () => {
  it('nobody pointing at it: only the cards, no lists; "Sair do Jarbas" stands apart', () => {
    const request = { id: 'r1', action: 'send_to_session' as const, summary: 'Jarbas quer enviar: ls', createdAt: Date.now(), expiresAt: Date.now() + 60_000 };
    render(<Island state={{ ...initialState, conn: 'open', approvals: [request] }} minimized={[]} onFocusSession={() => {}} confirm={async () => null} resolveProposal={async () => null} openDialog={() => {}} onQuit={() => {}} />);
    expect(screen.queryByRole('region', { name: 'Sessões' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Pedidos do Jarbas' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }), { detail: 1 });
    expect(screen.getByRole('menuitem', { name: 'Sair do Jarbas' }).className).toContain('jq-quit');
  });
});

describe('island: Menu and "Nova sessão" are findable without hovering (compact island)', () => {
  function compact(over: Partial<IslandProps> = {}) {
    const props: IslandProps = {
      state: { ...initialState, conn: 'open', autonomy: { global: 'perguntar', projects: {} } },
      minimized: [],
      onFocusSession: vi.fn(),
      confirm: vi.fn(async () => null),
      resolveProposal: vi.fn(async () => null),
      openDialog: vi.fn(),
      onModeSystem: vi.fn(),
      onQuit: vi.fn(),
      trustedOnly: false,
      ...over,
    };
    render(<Island {...props} />);
    return props;
  }

  it('hovering opens the island without moving or replacing ＋ and ☰', () => {
    compact();
    const before = [screen.getByRole('button', { name: 'Nova sessão' }), screen.getByRole('button', { name: 'Menu' })];
    act(() => {
      fireEvent.mouseEnter(document.querySelector('[data-ui="island"]')!);
    });
    expect(document.querySelector('.ji-island.is-expanded')).not.toBeNull();
    expect([screen.getByRole('button', { name: 'Nova sessão' }), screen.getByRole('button', { name: 'Menu' })]).toEqual(before);
    expect(before.every((b) => b.isConnected)).toBe(true);
  });

  it('collapsed: a ☰ button and a ＋ (Nova sessão) button are in the compact bar, before any hover', () => {
    const props = compact();
    expect(document.querySelector('.ji-island.is-expanded')).toBeNull();
    const compactBar = document.querySelector('.ji-compact')!;
    expect(within(compactBar as HTMLElement).getByRole('button', { name: 'Menu' }).querySelector('.jq-icon')!.textContent).toBe('☰');
    fireEvent.click(within(compactBar as HTMLElement).getByRole('button', { name: 'Nova sessão' }));
    expect(props.openDialog).toHaveBeenCalledWith('new_session');
  });

  it('clicking ☰ expands the island and opens the Menu at once', () => {
    compact();
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }), { detail: 1 });
    expect(document.querySelector('.ji-island.is-expanded')).not.toBeNull();
    expect(screen.getByRole('menu', { name: 'Menu' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Sair do Jarbas' })).toBeTruthy();
  });

  it('the Menu shortcut (main → open_menu → window event) opens the island\'s Menu', async () => {
    const { OPEN_MENU_EVENT } = await import('../../src/renderer/quick-menu/open-menu');
    compact();
    expect(screen.queryByRole('menu')).toBeNull();
    act(() => {
      window.dispatchEvent(new Event(OPEN_MENU_EVENT));
    });
    expect(screen.getByRole('menu', { name: 'Menu' })).toBeTruthy();
  });

  it('forwardOpenMenu turns only main\'s open_menu into the window event', async () => {
    const { OPEN_MENU_EVENT, forwardOpenMenu } = await import('../../src/renderer/quick-menu/open-menu');
    let cb: (m: unknown) => void = () => {};
    const off = vi.fn();
    const api = { send: vi.fn(), on: (c: (m: unknown) => void) => ((cb = c), off) };
    const seen = vi.fn();
    window.addEventListener(OPEN_MENU_EVENT, seen);
    const unsub = forwardOpenMenu(api as never);
    cb({ type: 'conn', state: 'open' });
    expect(seen).not.toHaveBeenCalled();
    cb({ type: 'open_menu' });
    expect(seen).toHaveBeenCalledTimes(1);
    expect(unsub).toBe(off);
    window.removeEventListener(OPEN_MENU_EVENT, seen);
  });
});
