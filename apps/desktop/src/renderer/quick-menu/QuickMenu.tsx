import { type KeyboardEvent, type MouseEvent, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { DialogKind } from '../state/types';
import { Icon, type IconName } from '../ui/Icon';
import './quick-menu.css';

/** One choice of the menu: a label and what it does (the same handler the old quick-action button had). */
export interface MenuItem {
  key: string;
  icon?: IconName;
  label: string;
  title?: string;
  /** A short call to action next to the label ("baixe os motores"); described to screen readers, not in the name. */
  badge?: string;
  onSelect(): void;
}
export interface MenuGroup {
  title: string;
  items: readonly MenuItem[];
}

/**
 * The quick actions behind the "Menu" button, grouped — the island and the system-mode dock show the same list. The
 * mode switch ("Modo sistema" on the island, "Canvas" on the dock) and "Sair do Jarbas" are appended to "Sistema" by
 * each host. "Projetos" (Registrar | Regras) and "Memória" (Memórias | Alma | Vault | Reflexões) are one item each:
 * the other dialogs of the group are tabs of the same window (dialogs/tabs.tsx).
 */
export const MENU_DIALOGS: readonly { title: string; items: readonly { kind: DialogKind; label: string }[] }[] = [
  {
    title: 'Trabalho',
    items: [
      { kind: 'tasks', label: 'Tarefas' },
      { kind: 'sessions', label: 'Sessões' },
      { kind: 'external', label: 'Sessões externas' },
      { kind: 'register_project', label: 'Projetos' },
    ],
  },
  { title: 'Mente', items: [{ kind: 'memories', label: 'Memória' }] },
  {
    title: 'Capacidades',
    items: [
      { kind: 'brain', label: 'Cérebro' },
      { kind: 'connections', label: 'Conexões' },
      { kind: 'skills', label: 'Skills' },
      { kind: 'routines', label: 'Rotinas' },
      { kind: 'agents', label: 'Outros agentes' },
      { kind: 'remote', label: 'Celular' },
    ],
  },
  {
    title: 'Voz e autonomia',
    items: [
      { kind: 'voice', label: 'Voz' },
      { kind: 'autonomy', label: 'Autonomia' },
    ],
  },
  {
    title: 'Sistema',
    items: [
      { kind: 'backup', label: 'Backup' },
      { kind: 'hud', label: 'Painel (HUD)' },
      { kind: 'help', label: 'Ajuda e tutorial' },
      { kind: 'commands', label: 'O que pedir' },
    ],
  },
];

/** What each screen is for, in one line (the item's tooltip). */
const MENU_HINTS: Partial<Record<DialogKind, string>> = {
  tasks: 'O que está em andamento e o que falta fazer',
  sessions: 'Todas as sessões em grupos, com nome e emoji',
  external: 'Continuar aqui uma conversa do Claude Code, do Codex ou do claude.ai',
  register_project: 'As pastas em que o Jarbas pode trabalhar, e as regras de cada uma',
  memories: 'O que o Jarbas lembra de você, o jeito dele e as suas notas',
  brain: 'Qual inteligência responde',
  connections: 'Ligar serviços ao Jarbas, como Spotify ou agenda',
  skills: 'Instruções prontas para tarefas que se repetem',
  routines: 'O que o Jarbas faz sozinho, por horário, frase ou palmas',
  agents: 'Perguntar ao Hermes, ao Grok Bot ou ao Muse',
  remote: 'Comandar o Jarbas pelo seu celular',
  voice: 'Microfone, palavra de ativação e a voz do Jarbas',
  autonomy: 'Quanto o Jarbas pode fazer sem perguntar',
  backup: 'Guardar e restaurar tudo do Jarbas',
  hud: 'O painel de tela cheia',
  help: 'O tutorial e as páginas de ajuda',
  commands: 'Exemplos do que dá para pedir',
};

/** The badge on Menu → Voz e autonomia → Voz while the voice engines are missing (the Voz dialog explains how to get them). */
export const VOICE_BADGE = 'baixe os motores';

/**
 * The menu's groups for a host: every dialog asks `openDialog`; `mode` and `quit` (if any) close the Sistema group, in
 * that order; `badges` puts a call to action on a dialog's item; `map` closes Capacidades (canvas only: the page opens in
 * the canvas's Navegador).
 */
export function menuGroups(
  openDialog: (kind: DialogKind) => void,
  mode?: MenuItem,
  badges: Partial<Record<DialogKind, string>> = {},
  quit?: MenuItem,
  map?: MenuItem,
  collapse?: MenuItem,
): MenuGroup[] {
  return MENU_DIALOGS.map((g) => ({
    title: g.title,
    items: [
      ...g.items.map((i): MenuItem => {
        const badge = badges[i.kind];
        return { key: i.kind, icon: i.kind, label: i.label, title: MENU_HINTS[i.kind], ...(badge ? { badge } : {}), onSelect: () => openDialog(i.kind) };
      }),
      ...(g.title === 'Capacidades' && map ? [map] : []),
      ...(g.title === 'Sistema' ? [...(collapse ? [collapse] : []), ...(mode ? [mode] : []), ...(quit ? [quit] : [])] : []),
    ],
  }));
}

/** "Sair do Jarbas": the graceful quit (main's before-quit), the same as the tray's item. */
export const quitItem = (onSelect: () => void): MenuItem => ({ key: 'quit', icon: 'quit', label: 'Sair do Jarbas', title: 'Encerra o Jarbas por completo (voz e sessões param)', onSelect });

/** "Recolher para a ilha": every window put away, a small pill left at the top of the screen. */
export const collapseItem = (onSelect: () => void): MenuItem => ({ key: 'island', icon: 'island', label: 'Recolher para a ilha', title: 'Guarda as telas e deixa só a ilha (Ctrl+Alt+J)', onSelect });

/** "Mapa ao vivo": End Times Monitor (endtimes.live) in the Navegador pane. */
export const mapItem = (onSelect: () => void): MenuItem => ({ key: 'map', icon: 'map', label: 'Mapa ao vivo', title: 'Conflitos, desastres e notícias do mundo no mapa do endtimes.live', onSelect });

type Focus = 'first' | 'last' | null;

export interface QuickMenuState {
  open: boolean;
  id: string;
  button: RefObject<HTMLButtonElement | null>;
  menu: RefObject<HTMLDivElement | null>;
  /** Opens it; `focus` moves the focus into it (keyboard), null leaves it on the button (pointer). */
  show(focus: Focus): void;
  /** Closes it; `refocus` gives the focus back to the Menu button (keyboard paths only). */
  close(refocus?: boolean): void;
}

/**
 * The menu's state, kept by the host (so it can close it when it collapses). Closes on a press outside the button
 * and the menu, and when the window loses the focus.
 */
export function useQuickMenu(): QuickMenuState {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<Focus>(null);
  const id = useId();
  const show = useCallback((focus: Focus) => {
    pendingFocus.current = focus;
    setOpen(true);
    // already open (ArrowDown on the button of a menu opened by the mouse): move the focus now
    if (focus && menu.current) focusItem(menu.current, focus === 'first' ? 0 : -1);
  }, []);
  const close = useCallback((refocus = false) => {
    pendingFocus.current = null;
    setOpen(false);
    if (refocus) button.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!open) return;
    if (pendingFocus.current && menu.current) focusItem(menu.current, pendingFocus.current === 'first' ? 0 : -1);
    pendingFocus.current = null;
    const onDown = (e: Event) => {
      const t = e.target as Node | null;
      if (t && (button.current?.contains(t) || menu.current?.contains(t))) return;
      setOpen(false);
    };
    const onBlur = () => setOpen(false);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [open]);
  return { open, id, button, menu, show, close };
}

const itemsOf = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
/**
 * Focuses an item without letting the browser scroll anything to show it (an `overflow: hidden` ancestor such as the
 * canvas would be scrolled and stay offset); a menu taller than its room scrolls itself to keep the item in view.
 */
function focusItem(menu: HTMLElement, index: number) {
  const all = itemsOf(menu);
  if (all.length === 0) return;
  const item = all[((index % all.length) + all.length) % all.length];
  if (!item) return;
  item.focus({ preventScroll: true });
  const top = item.offsetTop;
  const bottom = top + item.offsetHeight;
  if (top < menu.scrollTop) menu.scrollTop = top;
  else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
}

/** The room a popover keeps from the window's edges. */
const EDGE_PX = 8;

/**
 * Where an overlay menu fits (the island's): below its anchor when it fits there, else on the side with more room
 * (above when that is larger), capped to that room so every item stays inside the window (it scrolls itself then).
 * Pure: the rects come from the page.
 */
export function fitMenu(menu: { top: number; height: number }, anchor: { top: number }, viewportH: number): { up: boolean; maxHeight?: number } {
  const below = viewportH - menu.top - EDGE_PX;
  if (menu.height <= below) return { up: false };
  const above = anchor.top - EDGE_PX * 2;
  if (above > below) return menu.height <= above ? { up: true } : { up: true, maxHeight: Math.max(0, Math.floor(above)) };
  return { up: false, maxHeight: Math.max(0, Math.floor(below)) };
}

/** A menu button's keys: ArrowDown opens at the first item, ArrowUp at the last, Esc closes. */
export const menuButtonKeyDown = (menu: QuickMenuState) => (e: KeyboardEvent<HTMLButtonElement>) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    menu.show(e.key === 'ArrowDown' ? 'first' : 'last');
  } else if (e.key === 'Escape' && menu.open) {
    e.stopPropagation();
    menu.close(true);
  }
};

/** An open menu's keys: arrows/Home/End move over the items, Esc closes it back to its button, Tab just closes it. */
export const menuKeyDown = (menu: QuickMenuState) => (e: KeyboardEvent<HTMLDivElement>) => {
  const el = menu.menu.current;
  if (!el) return;
  const all = itemsOf(el);
  const at = all.indexOf(document.activeElement as HTMLElement);
  switch (e.key) {
    case 'ArrowDown':
      e.preventDefault();
      focusItem(el, at + 1);
      break;
    case 'ArrowUp':
      e.preventDefault();
      focusItem(el, at < 0 ? -1 : at - 1);
      break;
    case 'ArrowLeft':
    case 'ArrowRight': {
      // the wide menu has two columns: the item beside this one
      const from = all[at]?.getBoundingClientRect();
      if (!from) break;
      e.preventDefault();
      const beside = all
        .map((el, i) => ({ i, r: el.getBoundingClientRect() }))
        .filter(({ r }) => (e.key === 'ArrowRight' ? r.left >= from.right : r.right <= from.left))
        .sort((a, b) => Math.abs(a.r.top - from.top) - Math.abs(b.r.top - from.top))[0];
      if (beside) focusItem(el, beside.i);
      break;
    }
    case 'Home':
      e.preventDefault();
      focusItem(el, 0);
      break;
    case 'End':
      e.preventDefault();
      focusItem(el, -1);
      break;
    case 'Escape':
      e.preventDefault();
      e.stopPropagation(); // the host's own Esc (collapse the island, close the panel) must not run too
      menu.close(true);
      break;
    case 'Tab':
      menu.close();
      break;
  }
};

/** The "Menu" button (☰): a menu button — Enter/Space/ArrowDown open it at the first item, ArrowUp at the last. */
export function MenuButton({ menu, className }: { menu: QuickMenuState; className: string }) {
  return (
    <button
      ref={menu.button}
      type="button"
      className={`jq-button ${className}`}
      aria-label="Menu"
      aria-haspopup="menu"
      aria-expanded={menu.open}
      {...(menu.open ? { 'aria-controls': menu.id } : {})}
      title="Tarefas, projetos, memória, cérebro, voz, backup, ajuda…"
      // a keyboard "click" (Enter/Space) has detail 0: it moves the focus into the menu; a mouse click leaves it here
      onClick={(e) => (menu.open ? menu.close() : menu.show(e.detail === 0 ? 'first' : null))}
      onKeyDown={menuButtonKeyDown(menu)}
    >
      <span className="jq-icon" aria-hidden="true">
        ☰
      </span>
      <span aria-hidden="true">Menu</span>
    </button>
  );
}

/** The wide menu's two columns: whole groups, in order, the first column up to half of the rows (a heading is a row). */
function menuColumns(groups: readonly MenuGroup[], wide: boolean): { g: MenuGroup; gi: number }[][] {
  const all = groups.map((g, gi) => ({ g, gi }));
  if (!wide) return [all];
  const rows = (list: typeof all) => list.reduce((n, { g }) => n + g.items.length + 1, 0);
  let cut = 1;
  while (cut < all.length && rows(all.slice(0, cut + 1)) <= rows(all.slice(cut + 1)) + 4) cut += 1;
  return [all.slice(0, cut), all.slice(cut)];
}

/**
 * The popover itself (role="menu"): small group headings, roving focus over the items, Esc/Tab close it. `fit` (an
 * overlay, the island's): placed and capped by fitMenu before it paints. Without it (the dock's, in the flow) the
 * window grows to the menu instead.
 */
export function MenuPopover({ menu, groups, className = '', fit = false }: { menu: QuickMenuState; groups: readonly MenuGroup[]; className?: string; fit?: boolean }) {
  useLayoutEffect(() => {
    const el = menu.menu.current;
    if (!fit || !menu.open || !el) return;
    el.classList.remove('is-up');
    el.style.maxHeight = '';
    const anchor = (el.offsetParent as HTMLElement | null) ?? el.parentElement;
    const r = el.getBoundingClientRect();
    const place = fitMenu({ top: r.top, height: r.height }, { top: anchor?.getBoundingClientRect().top ?? 0 }, window.innerHeight);
    if (place.up) el.classList.add('is-up');
    if (place.maxHeight !== undefined) el.style.maxHeight = `${place.maxHeight}px`;
  }, [fit, menu.open, menu.menu, groups]);
  if (!menu.open) return null;
  const columns = menuColumns(groups, fit);
  const choose = (item: MenuItem) => (e: MouseEvent<HTMLButtonElement>) => {
    // from the keyboard the focus goes back to the Menu button first, so a dialog opened now returns it there
    menu.close(e.detail === 0);
    item.onSelect();
  };
  return (
    <div ref={menu.menu} id={menu.id} role="menu" aria-label="Menu" aria-orientation="vertical" className={`jq-menu${fit ? ' is-wide' : ''} ${className}`} onKeyDown={menuKeyDown(menu)}>
      {columns.map((column, ci) => (
       <div key={ci} role="presentation" className="jq-column">
        {column.map(({ g, gi }) => (
        <div key={g.title} role="group" aria-labelledby={`${menu.id}-g${gi}`} className="jq-group">
          <div id={`${menu.id}-g${gi}`} role="presentation" className="jq-heading">
            {g.title}
          </div>
          {g.items.map((it) => {
            const badgeId = `${menu.id}-b-${it.key}`;
            return (
              <button
                key={it.key}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={`jq-item${it.key === 'quit' ? ' jq-quit' : ''}`}
                {...(it.title ? { title: it.title } : {})}
                {...(it.badge ? { 'aria-label': it.label, 'aria-describedby': badgeId } : {})}
                onClick={choose(it)}
              >
                {it.icon && <Icon name={it.icon} size={16} className="jq-item-icon" />}
                <span className="jq-label">{it.label}</span>
                {it.badge && (
                  <span id={badgeId} className="jq-badge">
                    {it.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        ))}
       </div>
      ))}
      <div role="presentation" className="jq-build">{`Jarbas ${typeof __JARBAS_BUILD__ === 'string' ? __JARBAS_BUILD__ : 'dev'}`}</div>
    </div>
  );
}
