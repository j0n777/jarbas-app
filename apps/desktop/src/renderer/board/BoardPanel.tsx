import { sanitize } from '@jarbas/client';
import { BOARD_REFS_MAX, type BoardItem, type BoardRef, type ExternalProvider, GROUP_NAME_MAX, type ResumableProvider, ResumableProvider as Resumable, SESSION_NAME_MAX, type SessionBoard, type SessionInfo } from '@jarbas/protocol';
import { type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ExternalActions } from '../external/actions';
import { isRealClick, isUserActivation } from '../real-click';
import { errMsg } from '../rpc';
import type { BoardActions, ItemsPatch } from './actions';
import { EmojiPicker } from './EmojiPicker';
import { buildRows, detailOf, type ItemRow, itemKey, matches, nameOf, NO_GROUP, PINNED, relativeTime, ROW_H, type Row, type SectionRow, STATUS_LABEL, isLive, tool, windowOf } from './model';
import { Organizer } from './Organizer'; // also brings board.css
import { useBoard } from './useBoard';

export interface BoardPanelProps {
  actions: BoardActions;
  external: ExternalActions;
  connected: boolean;
  /** The store's sessions: live statuses, and which Jarbas sessions can be brought to the front. */
  sessions: Record<string, SessionInfo>;
  onOpenSession(id: string): void;
  /** The details of an external session, in "Sessões externas". */
  onShowExternal(ref: { provider: ExternalProvider; externalId: string }): void;
  /** System mode: only a live session has a window to raise. */
  liveOnly?: boolean;
  /** The canvas brings back a finished session whose window was closed. */
  reopens?: boolean;
  trustedOnly?: boolean;
  /** Last button of the header (the sidebar's "recolher", the dialog's "fechar"). */
  header?: ReactNode;
}

/** The area under the list: one thing at a time. */
type Drawer =
  | { kind: 'card'; key: string }
  | { kind: 'organize' }
  | { kind: 'menu'; keys: string[] }
  | { kind: 'move'; keys: string[] }
  | { kind: 'emoji'; keys: string[] }
  | { kind: 'group-menu'; id: string; confirm?: boolean }
  /** `id` absent: a new group; `keys` move into it once created. */
  | { kind: 'group-form'; id?: string; name: string; emoji: string; keys?: string[]; picking?: boolean };

const chunks = <T,>(list: T[], n: number): T[][] => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));

export function BoardPanel({ actions, external, connected, sessions, onOpenSession, onShowExternal, liveOnly = false, reopens = false, trustedOnly = true, header }: BoardPanelProps) {
  const { board, setBoard, error, setError, reload } = useBoard(actions, connected, sessions);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [showHidden, setShowHidden] = useState(false);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [active, setActive] = useState<string>();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [drawer, setDrawer] = useState<Drawer>();
  const [renaming, setRenaming] = useState<string>();
  const [organize, setOrganize] = useState(false);
  /** The "Pronto… Desfazer" note is on screen: the menu does not offer a second "Desfazer". */
  const [noted, setNoted] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [scroll, setScroll] = useState(0);
  const [height, setHeight] = useState(600);
  const anchor = useRef<string | undefined>(undefined);
  const dragged = useRef<string[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  const focusAfter = useRef(false);
  const inFlight = useRef(false);
  const searchId = useId();

  // the store knows a session's status before the board is read again
  const items = useMemo(
    () => (board?.items ?? []).map((i) => (i.ref.source === 'jarbas' && sessions[i.ref.id] ? { ...i, status: sessions[i.ref.id]!.status } : i)),
    [board, sessions],
  );
  const byKey = useMemo(() => new Map(items.map((i) => [itemKey(i.ref), i])), [items]);
  const groups = useMemo(() => [...(board?.groups ?? [])].sort((a, b) => a.position - b.position), [board]);
  const rows = useMemo(() => buildRows(groups, items, { text: query, filter, showHidden, folded, dragging }), [groups, items, query, filter, showHidden, folded, dragging]);
  const tools = useMemo(() => [...new Map(items.map((i) => [tool(i.agent).id, tool(i.agent)])).values()].sort((a, b) => a.label.localeCompare(b.label)), [items]);
  const hiddenCount = items.filter((i) => i.hidden).length;
  const canUndo = board?.canUndo === true && !noted;
  const hasMenu = canUndo || hiddenCount > 0;
  const activeAt = Math.max(0, rows.findIndex((r) => r.key === active));
  const activeKey = rows[activeAt]?.key;
  const now = Date.now();

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setHeight(el.clientHeight || 600);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [board === undefined]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (!focusAfter.current) return;
    focusAfter.current = false;
    const el = scroller.current;
    if (!el || activeKey === undefined) return;
    const top = activeAt * ROW_H;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_H > el.scrollTop + height) el.scrollTop = top + ROW_H - height;
    setScroll(el.scrollTop);
    el.querySelector<HTMLElement>(`[data-key="${CSS.escape(activeKey)}"]`)?.focus();
  });

  // a new search or filter starts at the top
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
    setScroll(0);
  }, [query, filter]);

  const fail = (e: unknown) => setError(sanitize(errMsg(e), 300));
  const change = (fn: () => Promise<SessionBoard>) => {
    if (inFlight.current) return Promise.resolve(false);
    inFlight.current = true;
    setError(undefined);
    return fn()
      .then(
        (b) => (setBoard(b), true),
        (e) => (fail(e), false),
      )
      .finally(() => {
        inFlight.current = false;
      });
  };
  const refsOf = (keys: readonly string[]) => keys.flatMap((k): BoardRef[] => (byKey.has(k) ? [byKey.get(k)!.ref] : []));
  const set = (keys: readonly string[], patch: ItemsPatch) => {
    const refs = refsOf(keys);
    if (refs.length === 0) return Promise.resolve(false);
    return change(async () => {
      let out!: SessionBoard;
      for (const part of chunks(refs, BOARD_REFS_MAX)) out = await actions.setItems(part, patch);
      return out;
    });
  };
  const moveTo = (keys: readonly string[], section: string) =>
    set(keys, section === PINNED ? { pinned: true } : { groupId: section === NO_GROUP ? null : section, pinned: false });

  const canOpen = (i: BoardItem) => {
    if (reopens) return true;
    const s = sessions[i.ref.id];
    return s !== undefined && (!liveOnly || isLive({ ...i, status: s.status }));
  };
  /** A click on a row never starts anything: it raises a window, shows a card or opens the details. */
  const activate = (key: string) => {
    const i = byKey.get(key);
    if (!i) return;
    if (i.ref.source === 'jarbas') {
      if (canOpen(i)) {
        setDrawer(undefined);
        onOpenSession(i.ref.id);
      } else setDrawer({ kind: 'card', key });
    } else if (i.resumable === true && Resumable.safeParse(i.ref.source).success) setDrawer({ kind: 'card', key });
    else onShowExternal({ provider: i.ref.source, externalId: i.ref.id });
  };

  const go = (index: number, extend = false) => {
    const row = rows[Math.max(0, Math.min(rows.length - 1, index))];
    if (!row) return;
    focusAfter.current = true;
    setActive(row.key);
    if (extend && row.type === 'item') setSelected(rangeTo(row.key));
  };
  const rangeTo = (key: string) => {
    const a = rows.findIndex((r) => r.key === (anchor.current ?? activeKey));
    const b = rows.findIndex((r) => r.key === key);
    const [from, to] = a < 0 ? [b, b] : [Math.min(a, b), Math.max(a, b)];
    return new Set(rows.slice(from, to + 1).flatMap((r) => (r.type === 'item' ? [r.key] : [])));
  };
  const toggleSelected = (key: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const toggleSection = (row: SectionRow) => {
    if (row.group) {
      void change(() => actions.updateGroup(row.group!.id, { collapsed: !row.collapsed }));
      return;
    }
    setFolded((prev) => {
      const next = new Set(prev);
      if (!next.delete(row.section)) next.add(row.section);
      return next;
    });
  };
  const menuKeys = (key: string) => (selected.has(key) ? [...selected] : [key]);

  const onTreeKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const row = rows[activeAt];
    // keys typed in the rename box or on a row's own button are theirs
    if (!row || e.target instanceof HTMLInputElement || e.target instanceof HTMLButtonElement) return;
    const done = () => (e.preventDefault(), e.stopPropagation());
    if (e.key === 'ArrowDown') return done(), go(activeAt + 1, e.shiftKey);
    if (e.key === 'ArrowUp') return done(), go(activeAt - 1, e.shiftKey);
    if (e.key === 'Home') return done(), go(0);
    if (e.key === 'End') return done(), go(rows.length - 1);
    if (e.key === 'ArrowRight' && row.type === 'section') return done(), row.collapsed ? toggleSection(row) : go(activeAt + 1);
    if (e.key === 'ArrowLeft') {
      done();
      if (row.type === 'section') return void (!row.collapsed && toggleSection(row));
      return go(rows.findIndex((r) => r.type === 'section' && r.section === row.section));
    }
    if (e.key === 'F2') {
      done();
      if (row.type === 'item') setRenaming(row.key);
      else if (row.group) setDrawer({ kind: 'group-form', id: row.group.id, name: row.group.name, emoji: row.group.emoji });
      return;
    }
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      done();
      if (row.type === 'item') setDrawer({ kind: 'menu', keys: menuKeys(row.key) });
      else if (row.group) setDrawer({ kind: 'group-menu', id: row.group.id });
      return;
    }
    if (e.key === ' ' && row.type === 'item') {
      done();
      anchor.current = row.key;
      return toggleSelected(row.key);
    }
    if (e.key === 'Enter' || e.key === ' ') {
      done();
      return row.type === 'section' ? toggleSection(row) : activate(row.key);
    }
    if (e.key === 'Escape' && (selected.size > 0 || drawer)) return done(), setSelected(new Set()), setDrawer(undefined);
  };

  const onItemClick = (e: MouseEvent, row: ItemRow) => {
    setActive(row.key);
    if (e.ctrlKey || e.metaKey) {
      anchor.current = row.key;
      return toggleSelected(row.key);
    }
    if (e.shiftKey) return setSelected(rangeTo(row.key));
    anchor.current = row.key;
    setSelected(new Set());
    activate(row.key);
  };

  const dnd = (section: string) => ({
    onDragOver: (e: DragEvent) => {
      if (dragged.current.length === 0) return;
      e.preventDefault();
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      const keys = dragged.current;
      dragged.current = [];
      setDragging(false);
      if (keys.length > 0) void moveTo(keys, section);
    },
  });

  const closeDrawer = () => {
    setDrawer(undefined);
    focusAfter.current = true;
  };

  const renderRow = (row: Row, index: number) => {
    const common = {
      key: row.key,
      'data-key': row.key,
      role: 'treeitem',
      'aria-level': row.type === 'section' ? 1 : 2,
      'aria-posinset': row.pos,
      'aria-setsize': row.size,
      tabIndex: row.key === activeKey ? 0 : -1,
      style: { top: index * ROW_H, height: ROW_H },
      ...dnd(row.section),
    };
    if (row.type === 'section')
      return (
        <div
          {...common}
          key={row.key}
          className="jbd-row jbd-section"
          aria-expanded={!row.collapsed}
          onClick={() => {
            setActive(row.key);
            toggleSection(row);
          }}
        >
          <span className="jbd-chevron" aria-hidden="true">
            {row.collapsed ? '▸' : '▾'}
          </span>
          <span aria-hidden="true">{row.emoji}</span>
          <span className="jbd-name">{row.name}</span>
          <span className="jbd-count">{row.count}</span>
          {row.group && (
            <button
              type="button"
              className="jbd-more"
              tabIndex={-1}
              aria-label={`Ações do grupo ${row.name}`}
              onClick={(e) => {
                e.stopPropagation();
                setDrawer({ kind: 'group-menu', id: row.group!.id });
              }}
            >
              ⋯
            </button>
          )}
        </div>
      );
    const i = row.item;
    const name = nameOf(i);
    const t = tool(i.agent);
    return (
      <div
        {...common}
        key={row.key}
        className={`jbd-row jbd-item${selected.has(row.key) ? ' is-selected' : ''}${i.hidden ? ' is-hidden' : ''}`}
        aria-selected={selected.has(row.key)}
        title={detailOf(i)}
        draggable={renaming !== row.key}
        onDragStart={(e) => {
          dragged.current = menuKeys(row.key);
          e.dataTransfer?.setData('text/plain', name);
          // after the browser has taken its drag image: changing the list inside dragstart can cancel the drag
          setTimeout(() => setDragging(dragged.current.length > 0));
        }}
        onDragEnd={() => {
          dragged.current = [];
          setDragging(false);
        }}
        onClick={(e) => onItemClick(e, row)}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setActive(row.key);
          setDrawer({ kind: 'menu', keys: menuKeys(row.key) });
        }}
      >
        <span className="jbd-emoji-mark" aria-hidden="true">
          {i.emoji ?? <span className="jbd-hash">#</span>}
        </span>
        {renaming === row.key ? (
          <RenameBox
            initial={name}
            onDone={(value) => {
              setRenaming(undefined);
              focusAfter.current = true;
              if (value !== undefined && value !== name) void set([row.key], { name: value === '' ? null : value });
            }}
          />
        ) : (
          <span className="jbd-name">{name}</span>
        )}
        <span className={`jbd-tool jbd-tool-${t.id}`} title={t.label} aria-label={t.label}>
          {t.mark}
        </span>
        {isLive(i) && <span className={`jbd-dot is-${i.status}`} role="img" aria-label={STATUS_LABEL[i.status!]} />}
        <span className="jbd-time">{relativeTime(i.updatedAt, now)}</span>
        <button
          type="button"
          className="jbd-more"
          tabIndex={-1}
          aria-label={`Ações de ${name}`}
          onClick={(e) => {
            e.stopPropagation();
            setActive(row.key);
            setDrawer({ kind: 'menu', keys: menuKeys(row.key) });
          }}
        >
          ⋯
        </button>
      </div>
    );
  };

  return (
    <div className="jbd">
      <div className="jbd-title">
        <strong>Sessões</strong>
        <span className="jbd-total">{board ? items.filter((i) => !i.hidden).length : ''}</span>
        {board && (
          <>
            <button
              type="button"
              className="jbd-icon"
              aria-label="Organizar"
              title="Organizar sessões"
              {...(hasMenu ? { 'aria-haspopup': 'menu' as const, 'aria-expanded': drawer?.kind === 'organize' } : {})}
              onClick={() => (hasMenu ? setDrawer({ kind: 'organize' }) : setOrganize(true))}
            >
              ✨
            </button>
            <button type="button" className="jbd-icon" aria-label="Novo grupo" title="Novo grupo" onClick={() => setDrawer({ kind: 'group-form', name: '', emoji: '📁' })}>
              ＋
            </button>
          </>
        )}
        {header}
      </div>
      <div className="jbd-head">
        <label className="jbd-sr" htmlFor={searchId}>
          Buscar sessão
        </label>
        <input
          id={searchId}
          type="search"
          placeholder="Buscar nome, pasta, ferramenta"
          value={query}
          autoComplete="off"
          spellCheck={false}
          data-autofocus
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              go(0);
            }
          }}
        />
      </div>
      <div className="jbd-chips" role="group" aria-label="Filtro" onWheel={(e) => (e.currentTarget.scrollLeft += e.deltaY)}>
        {[{ id: 'all', label: 'Todas' }, { id: 'open', label: 'Abertas' }, ...tools].map((f) => (
          <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
            {f.label}
          </button>
        ))}
      </div>
      {board && <Organizer board={board} actions={actions} external={external} onBoard={setBoard} open={organize} onClose={() => setOrganize(false)} onNote={setNoted} trustedOnly={trustedOnly} />}
      {error !== undefined && (
        <div role="alert" className="jbd-error">
          {error}{' '}
          <button type="button" onClick={reload}>
            Tentar de novo
          </button>
        </div>
      )}
      {selected.size > 1 && (
        <div className="jbd-selection" role="group" aria-label="Selecionadas">
          <span>{`${selected.size} selecionadas`}</span>
          <button type="button" onClick={() => setDrawer({ kind: 'move', keys: [...selected] })}>
            Mover para…
          </button>
          <button type="button" onClick={() => setDrawer({ kind: 'menu', keys: [...selected] })}>
            Ações
          </button>
          <button type="button" onClick={() => setSelected(new Set())}>
            Limpar
          </button>
        </div>
      )}
      {board?.scanning && (
        <p className="jbd-note" role="status">
          {`Procurando as suas conversas… ${board.total} até agora.`}
        </p>
      )}
      <div ref={scroller} className="jbd-scroll" onScroll={(e) => setScroll(e.currentTarget.scrollTop)}>
        {!board ? (
          error === undefined && <p className="jbd-note">Carregando…</p>
        ) : rows.length === 0 ? (
          !board.scanning && <p className="jbd-note">{items.some((i) => matches(i, { text: '', filter: 'all', showHidden, folded })) ? 'Nada encontrado.' : 'Nenhuma sessão ainda.'}</p>
        ) : (
          <div role="tree" aria-label="Sessões" aria-multiselectable="true" className="jbd-tree" style={{ height: rows.length * ROW_H }} onKeyDown={onTreeKey}>
            {windowOf(rows.length, scroll, height, activeAt).map((n) => renderRow(rows[n]!, n))}
          </div>
        )}
      </div>
      {drawer && (
        <div
          className="jbd-drawer"
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            closeDrawer();
          }}
        >
          {renderDrawer(drawer)}
        </div>
      )}
    </div>
  );

  function renderDrawer(d: Drawer) {
    switch (d.kind) {
      case 'card': {
        const i = byKey.get(d.key);
        return i ? <SessionCard key={d.key} item={i} external={external} onClose={closeDrawer} onOpened={onOpenSession} onShowExternal={onShowExternal} trustedOnly={trustedOnly} /> : null;
      }
      case 'menu': {
        const list = d.keys.flatMap((k) => byKey.get(k) ?? []);
        const one = d.keys.length === 1 ? list[0] : undefined;
        if (list.length === 0) return null;
        const pinned = list.every((i) => i.pinned);
        const hidden = list.every((i) => i.hidden);
        return (
          <Menu label={one ? `Ações de ${nameOf(one)}` : `Ações de ${list.length} sessões`} onClose={closeDrawer}>
            {one && <MenuButton onClick={() => (closeDrawer(), activate(d.keys[0]!))}>Abrir</MenuButton>}
            {one && <MenuButton onClick={() => (setDrawer(undefined), setRenaming(d.keys[0]!))}>Renomear (F2)</MenuButton>}
            <MenuButton onClick={() => setDrawer({ kind: 'emoji', keys: d.keys })}>Emoji…</MenuButton>
            <MenuButton onClick={() => setDrawer({ kind: 'move', keys: d.keys })}>Mover para…</MenuButton>
            <MenuButton onClick={() => (closeDrawer(), void set(d.keys, { pinned: !pinned }))}>{pinned ? 'Desafixar' : 'Fixar'}</MenuButton>
            <MenuButton onClick={() => (closeDrawer(), setSelected(new Set()), void set(d.keys, { hidden: !hidden }))}>{hidden ? 'Mostrar de novo' : 'Ocultar'}</MenuButton>
          </Menu>
        );
      }
      case 'organize':
        return (
          <Menu label="Organizar" onClose={closeDrawer}>
            <MenuButton onClick={() => (setDrawer(undefined), setOrganize(true))}>✨ Organizar sessões…</MenuButton>
            {canUndo && <MenuButton onClick={(e) => isUserActivation(e, trustedOnly) && (closeDrawer(), void change(() => actions.undo()))}>↩ Desfazer organização</MenuButton>}
            {hiddenCount > 0 && <MenuButton onClick={() => (closeDrawer(), setShowHidden((v) => !v))}>{showHidden ? 'Esconder ocultas' : `Mostrar ocultas (${hiddenCount})`}</MenuButton>}
          </Menu>
        );
      case 'move':
        return (
          <Menu label="Mover para" onClose={closeDrawer}>
            {groups.map((g) => (
              <MenuButton key={g.id} onClick={() => (closeDrawer(), void moveTo(d.keys, g.id))}>{`${g.emoji} ${sanitize(g.name, GROUP_NAME_MAX)}`}</MenuButton>
            ))}
            <MenuButton onClick={() => (closeDrawer(), void moveTo(d.keys, NO_GROUP))}>🗂️ Sem grupo</MenuButton>
            <MenuButton onClick={() => setDrawer({ kind: 'group-form', name: '', emoji: '📁', keys: d.keys })}>➕ Novo grupo…</MenuButton>
          </Menu>
        );
      case 'emoji':
        return <EmojiPicker onPick={(emoji) => (closeDrawer(), void set(d.keys, { emoji }))} />;
      case 'group-menu': {
        const g = groups.find((x) => x.id === d.id);
        if (!g) return null;
        const at = groups.indexOf(g);
        const order = (to: number) => {
          const ids = groups.map((x) => x.id);
          ids.splice(to, 0, ...ids.splice(at, 1));
          closeDrawer();
          void change(() => actions.orderGroups(ids));
        };
        const name = sanitize(g.name, GROUP_NAME_MAX);
        if (d.confirm)
          return (
            <div role="group" aria-label="Excluir grupo" className="jbd-menu">
              <p>{`Excluir o grupo “${name}”? As sessões voltam para “Sem grupo”; nenhuma é apagada.`}</p>
              <button type="button" autoFocus onClick={closeDrawer}>
                Cancelar
              </button>
              <button type="button" onClick={(e) => isUserActivation(e, trustedOnly) && (closeDrawer(), void change(() => actions.deleteGroup(g.id)))}>
                Excluir grupo
              </button>
            </div>
          );
        return (
          <Menu label={`Grupo ${name}`} onClose={closeDrawer}>
            <MenuButton onClick={() => setDrawer({ kind: 'group-form', id: g.id, name: g.name, emoji: g.emoji })}>Renomear e emoji… (F2)</MenuButton>
            <MenuButton disabled={at === 0} onClick={() => order(at - 1)}>
              Subir
            </MenuButton>
            <MenuButton disabled={at === groups.length - 1} onClick={() => order(at + 1)}>
              Descer
            </MenuButton>
            <MenuButton onClick={() => setDrawer({ ...d, confirm: true })}>Excluir grupo…</MenuButton>
          </Menu>
        );
      }
      case 'group-form': {
        const save = async () => {
          const name = d.name.replace(/\s+/g, ' ').trim();
          if (name === '') return;
          closeDrawer();
          if (d.id !== undefined) return void change(() => actions.updateGroup(d.id!, { name, emoji: d.emoji }));
          const before = new Set(groups.map((g) => g.id));
          let created: string | undefined;
          const ok = await change(async () => {
            const b = await actions.createGroup(name, d.emoji);
            created = b.groups.find((g) => !before.has(g.id))?.id;
            return b;
          });
          if (ok && created !== undefined && d.keys) void moveTo(d.keys, created);
        };
        return (
          <form
            className="jbd-form"
            aria-label={d.id === undefined ? 'Novo grupo' : 'Editar grupo'}
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <button type="button" className="jbd-pick" aria-label={`Emoji do grupo: ${d.emoji}`} aria-expanded={d.picking === true} onClick={() => setDrawer({ ...d, picking: !d.picking })}>
              {d.emoji}
            </button>
            <input type="text" aria-label="Nome do grupo" placeholder="Nome do grupo" maxLength={GROUP_NAME_MAX} value={d.name} autoFocus autoComplete="off" onChange={(e) => setDrawer({ ...d, name: e.target.value })} />
            <button type="submit" disabled={d.name.trim() === ''}>
              Salvar
            </button>
            <button type="button" onClick={closeDrawer}>
              Cancelar
            </button>
            {d.picking && <EmojiPicker onPick={(emoji) => setDrawer({ ...d, emoji, picking: false })} />}
          </form>
        );
      }
    }
  }
}

/** Enter saves, Esc or leaving cancels; an emptied box asks for the original title back. */
function RenameBox({ initial, onDone }: { initial: string; onDone(value: string | undefined): void }) {
  const done = useRef(false);
  const finish = (value: string | undefined) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <input
      className="jbd-rename"
      aria-label="Novo nome"
      defaultValue={initial}
      maxLength={SESSION_NAME_MAX}
      autoFocus
      autoComplete="off"
      spellCheck={false}
      onFocus={(e) => e.target.select()}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => finish(undefined)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(e.currentTarget.value.replace(/\s+/g, ' ').trim());
        else if (e.key === 'Escape') finish(undefined);
      }}
    />
  );
}

function Menu({ label, children, onClose }: { label: string; children: ReactNode; onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const all = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
  useEffect(() => all()[0]?.focus(), [label]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      className="jbd-menu"
      onKeyDown={(e) => {
        const list = all();
        const at = list.indexOf(document.activeElement as HTMLButtonElement);
        const to = e.key === 'ArrowDown' ? at + 1 : e.key === 'ArrowUp' ? at - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : undefined;
        if (e.key === 'Tab') return onClose();
        if (to === undefined) return;
        e.preventDefault();
        list[(to + list.length) % list.length]?.focus();
      }}
    >
      {children}
    </div>
  );
}

const MenuButton = ({ children, onClick, disabled }: { children: ReactNode; onClick(e: MouseEvent): void; disabled?: boolean }) => (
  <button type="button" role="menuitem" tabIndex={-1} disabled={disabled} onClick={onClick}>
    {children}
  </button>
);

interface CardProps {
  item: BoardItem;
  external: ExternalActions;
  onClose(): void;
  onOpened(id: string): void;
  onShowExternal: BoardPanelProps['onShowExternal'];
  trustedOnly: boolean;
}

/** What a row cannot just raise: an external session ("Continuar no Jarbas", by a real click) or a finished one. */
function SessionCard({ item, external, onClose, onOpened, onShowExternal, trustedOnly }: CardProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const name = nameOf(item);
  const folder = item.cwd !== undefined ? sanitize(item.cwd, 1024) : 'desconhecida';
  const source = item.ref.source;
  const resume = (e: MouseEvent) => {
    if (inFlight.current || !isRealClick(e, trustedOnly)) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    external.importSession(source as ResumableProvider, item.ref.id, undefined).then(
      (info) => {
        onClose();
        onOpened(info.id);
      },
      (err) => {
        inFlight.current = false;
        setBusy(false);
        setError(sanitize(errMsg(err), 300));
      },
    );
  };
  return (
    <div role="group" aria-label={`Sessão ${name}`} className="jbd-card">
      <strong>{`${item.emoji ?? '#'} ${name}`}</strong>
      {item.originalTitle !== undefined && <span className="jbd-note">{sanitize(item.originalTitle, 200)}</span>}
      {source === 'jarbas' ? (
        <p>Esta sessão já terminou e não tem janela aberta.</p>
      ) : (
        <>
          <span className="jbd-note">{`O agente começa nesta pasta: ${folder}`}</span>
          {item.recentlyActive === true && <span className="jbd-warn">Usada há pouco; talvez aberta em outro terminal.</span>}
        </>
      )}
      {error !== undefined && (
        <span role="alert" className="jbd-error">
          {error}
        </span>
      )}
      <div className="jbd-buttons">
        {source !== 'jarbas' && (
          <>
            <button type="button" className="primary" disabled={busy} onClick={resume}>
              Continuar no Jarbas
            </button>
            <button type="button" disabled={busy} onClick={() => onShowExternal({ provider: source, externalId: item.ref.id })}>
              Detalhes
            </button>
          </>
        )}
        <button type="button" disabled={busy} autoFocus onClick={onClose}>
          Fechar
        </button>
      </div>
    </div>
  );
}
