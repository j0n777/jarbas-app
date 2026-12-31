import { BoardProposal, type BoardRef, SessionBoard } from '@jarbas/protocol';
import type { JarbasApi } from '../../shared/ipc';
import type { Rpc } from '../rpc';

/** How long the page waits for a proposal (main allows 5 min: the model answers in batches). */
export const BOARD_PROPOSE_MS = 305_000;

export interface ItemsPatch {
  groupId?: string | null;
  name?: string | null;
  emoji?: string | null;
  pinned?: boolean;
  hidden?: boolean;
}

/** The session board's calls (ids, short names and one emoji only). Every change answers the new board. */
export interface BoardActions {
  get(): Promise<SessionBoard>;
  /** The daemon's `session_board_update` pushes. */
  subscribe(cb: (board: SessionBoard) => void): () => void;
  createGroup(name: string, emoji: string): Promise<SessionBoard>;
  updateGroup(groupId: string, patch: { name?: string; emoji?: string; collapsed?: boolean }): Promise<SessionBoard>;
  deleteGroup(groupId: string): Promise<SessionBoard>;
  orderGroups(groupIds: readonly string[]): Promise<SessionBoard>;
  setItems(refs: readonly BoardRef[], patch: ItemsPatch): Promise<SessionBoard>;
  /** Changes nothing until `apply`. */
  propose(mode: 'ai' | 'folder'): Promise<BoardProposal>;
  apply(proposalId: string, skip: readonly BoardRef[]): Promise<SessionBoard>;
  undo(): Promise<SessionBoard>;
  offerLater(): Promise<SessionBoard>;
}

type Req = Parameters<Rpc['request']>[0];

export function boardActions(rpc: Rpc, api: JarbasApi): BoardActions {
  const ask = async (req: Req) => SessionBoard.parse(await rpc.request(req));
  return {
    get: () => ask({ type: 'get_session_board' }),
    subscribe: (cb) =>
      api.on((msg) => {
        if (msg.type === 'push' && msg.msg.type === 'session_board_update') cb(msg.msg.board);
      }),
    createGroup: (name, emoji) => ask({ type: 'board_group_create', name, emoji }),
    updateGroup: (groupId, patch) => ask({ type: 'board_group_update', groupId, ...patch }),
    deleteGroup: (groupId) => ask({ type: 'board_group_delete', groupId }),
    orderGroups: (groupIds) => ask({ type: 'board_group_order', groupIds: [...groupIds] }),
    setItems: (refs, patch) => ask({ type: 'board_items_set', refs: [...refs], ...patch }),
    propose: async (mode) => BoardProposal.parse(await rpc.request({ type: 'board_propose', mode }, BOARD_PROPOSE_MS)),
    apply: (proposalId, skip) => ask({ type: 'board_apply', proposalId, ...(skip.length > 0 ? { skip: [...skip] } : {}) }),
    undo: () => ask({ type: 'board_undo' }),
    offerLater: () => ask({ type: 'board_offer_later' }),
  };
}
