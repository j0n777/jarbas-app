import type { BoardGroup, BoardItem, BoardProposal, BoardRef, SessionBoard } from '@jarbas/protocol';
import { act, fireEvent } from '@testing-library/react';
import { vi } from 'vitest';
import type { BoardActions, ItemsPatch } from '../../src/renderer/board/actions';
import { itemKey } from '../../src/renderer/board/model';
import type { ExternalActions } from '../../src/renderer/external/actions';

export const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
export const click = (el: Element, init: object = {}) => act(async () => void fireEvent.click(el, { detail: 1, ...init }));
export const key = (el: Element, k: string, init: object = {}) => act(async () => void fireEvent.keyDown(el, { key: k, ...init }));

export const item = (id: string, over: Partial<BoardItem> = {}): BoardItem => ({ ref: { source: 'claude', id }, name: `Sessão ${id}`, pinned: false, hidden: false, agent: 'claude', updatedAt: 1000, resumable: true, cwd: 'D:\\code\\loja', ...over });
export const group = (id: string, position: number, over: Partial<BoardGroup> = {}): BoardGroup => ({ id, name: `Grupo ${id}`, emoji: '📁', position, collapsed: false, ...over });
export const boardOf = (over: Partial<SessionBoard> = {}): SessionBoard => {
  const items = over.items ?? [];
  return { groups: [], items, total: items.length, offer: 'done', canUndo: false, indexOn: true, ...over };
};

/** An in-memory daemon: every change answers the new board, as the contract says. */
export function fakeBoard(initial: SessionBoard) {
  let board = initial;
  let push: ((b: SessionBoard) => void) | undefined;
  const set = (next: Partial<SessionBoard>) => (board = { ...board, ...next });
  const actions = {
    get: vi.fn(async () => board),
    subscribe: vi.fn((cb: (b: SessionBoard) => void) => {
      push = cb;
      return () => (push = undefined);
    }),
    createGroup: vi.fn(async (name: string, emoji: string) => set({ groups: [...board.groups, group(`g${board.groups.length + 1}`, board.groups.length, { name, emoji })] })),
    updateGroup: vi.fn(async (id: string, patch: object) => set({ groups: board.groups.map((g) => (g.id === id ? { ...g, ...patch } : g)) })),
    deleteGroup: vi.fn(async (id: string) => set({ groups: board.groups.filter((g) => g.id !== id), items: board.items.map((i) => (i.groupId === id ? { ...i, groupId: undefined } : i)) })),
    orderGroups: vi.fn(async (ids: readonly string[]) => set({ groups: ids.map((id, position) => ({ ...board.groups.find((g) => g.id === id)!, position })) })),
    setItems: vi.fn(async (refs: readonly BoardRef[], patch: ItemsPatch) => {
      const keys = new Set(refs.map(itemKey));
      return set({
        items: board.items.map((i) => {
          if (!keys.has(itemKey(i.ref))) return i;
          const next = { ...i } as Record<string, unknown>;
          for (const [k, v] of Object.entries(patch)) v === null ? delete next[k] : (next[k] = v);
          // an emptied name falls back to the original title, as the daemon does
          next.name ??= i.originalTitle ?? `Sessão ${i.ref.id}`;
          return next as BoardItem;
        }),
      });
    }),
    propose: vi.fn(
      async (mode: 'ai' | 'folder'): Promise<BoardProposal> => ({
        id: 'p1',
        mode,
        groups: [{ key: 'loja', name: 'Loja', emoji: '🛍️' }],
        items: board.items.map((i, n) => ({ ref: i.ref, from: i.name, name: `Nova ${n + 1}`, emoji: '🛒', group: 'loja' })),
        expiresAt: Date.now() + 60_000,
      }),
    ),
    apply: vi.fn(async (_id: string, _skip: readonly BoardRef[]) => set({ offer: 'done', canUndo: true })),
    undo: vi.fn(async () => set({ canUndo: false })),
    offerLater: vi.fn(async () => set({ offer: 'later' })),
  } satisfies BoardActions;
  return { actions, push: (next: Partial<SessionBoard>) => act(async () => void push?.(set(next))), board: () => board };
}

export function fakeExternal(total = 0) {
  return {
    importSession: vi.fn(async () => ({ id: 'novo' }) as never),
    indexStatus: vi.fn(async () => ({ mode: 'off' as const, scanning: false, persisted: false, total, byProvider: { claude: total, codex: 0, opencode: 0 }, folders: [], scopeFolders: [] })),
    setIndex: vi.fn(async () => ({}) as never),
  } as unknown as ExternalActions & { importSession: ReturnType<typeof vi.fn>; setIndex: ReturnType<typeof vi.fn>; indexStatus: ReturnType<typeof vi.fn> };
}
