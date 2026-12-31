import { describe, expect, it } from 'vitest';
import { RENDERER_TYPES_FOR, allowsDockRequest, allowsHudRequest, allowsIslandRequest, allowsMessage, allowsSessionRequest } from '../../src/main/windows/routing';
import { type MainToRenderer, RENDERER_REQUEST_TYPES, RendererToMain } from '../../src/shared/ipc';

const BOARD = ['get_session_board', 'board_group_create', 'board_group_update', 'board_group_delete', 'board_group_order', 'board_items_set', 'board_propose', 'board_apply', 'board_undo', 'board_offer_later'];
const update = { type: 'push', msg: { type: 'session_board_update', board: { groups: [], items: [], total: 0, offer: 'new', canUndo: false, indexOn: false } } } as MainToRenderer;

describe('session board: who may ask and who hears', () => {
  it('the renderer may ask for every board message (and only through a request)', () => {
    for (const t of BOARD) expect(RENDERER_REQUEST_TYPES as readonly string[], t).toContain(t);
    expect(RendererToMain.safeParse({ type: 'request', id: 'a', req: { type: 'board_apply', proposalId: 'p1' } }).success).toBe(true);
  });

  it('the dock, the island, the HUD, the aura and a session window can neither read nor change it', () => {
    for (const t of BOARD) {
      expect(allowsDockRequest(t), `dock ${t}`).toBe(false);
      expect(allowsIslandRequest(t), `island ${t}`).toBe(false);
      expect(allowsSessionRequest('s1', { type: t, sessionId: 's1' }), `session ${t}`).toBe(false);
    }
    for (const t of BOARD) expect(allowsHudRequest(t), `hud ${t}`).toBe(false);
    expect(RENDERER_TYPES_FOR.aura.size).toBe(0);
  });

  it('the board push (titles and folders) reaches only the windows that draw the list', () => {
    expect(allowsMessage('canvas', update)).toBe(true);
    expect(allowsMessage('dialogs', update)).toBe(true);
    for (const kind of ['dock', 'island', 'hud', 'aura', 'session'] as const) expect(allowsMessage(kind, update, 's1'), kind).toBe(false);
  });
});
