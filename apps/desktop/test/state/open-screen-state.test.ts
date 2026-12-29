import { SCREEN_IDS, ServerMessage } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { allowsMessage } from '../../src/main/windows/routing';
import { initialState, reduceWithEffects } from '../../src/renderer/state/reducers';
import { toolLabel } from '../../src/renderer/state/tool-labels';
import type { UiState } from '../../src/renderer/state/types';
import { DialogKindSchema, type MainToRenderer } from '../../src/shared/ipc';

const push = (msg: ServerMessage): MainToRenderer => ({ type: 'push', msg }) as MainToRenderer;
const open: UiState = { ...initialState, conn: 'open' };

describe('open_screen (the brain opened a Jarbas screen for the user)', () => {
  it('opens the dialog, and on Conexões remembers which connection to show; it sends no request', () => {
    const a = reduceWithEffects(open, { type: 'ui:at', at: 5, action: push({ type: 'open_screen', screen: 'voice' }) });
    expect(a.state.dialog).toMatchObject({ kind: 'voice' });
    expect(a.state.dialog?.connectionId).toBeUndefined();
    expect(a.effects).toEqual([]);
    const b = reduceWithEffects(open, { type: 'ui:at', at: 5, action: push({ type: 'open_screen', screen: 'connections', connectionId: 'casa' }) });
    expect(b.state.dialog).toMatchObject({ kind: 'connections', connectionId: 'casa' });
  });

  it('every screen the brain may name is a real dialog of the app', () => {
    const kinds = new Set<string>(DialogKindSchema.options);
    for (const id of SCREEN_IDS) expect(kinds.has(id), id).toBe(true);
  });

  it('the protocol only accepts a listed screen and a slug as the connection', () => {
    expect(ServerMessage.safeParse({ type: 'open_screen', screen: 'connections', connectionId: 'casa' }).success).toBe(true);
    expect(ServerMessage.safeParse({ type: 'open_screen', screen: 'terminal' }).success).toBe(false);
    expect(ServerMessage.safeParse({ type: 'open_screen', screen: 'connections', connectionId: '../x' }).success).toBe(false);
    expect(ServerMessage.safeParse({ type: 'open_screen', screen: 'voice', extra: 1 }).success).toBe(false);
  });

  it('reaches the main window and the dialogs window only', () => {
    const m = push({ type: 'open_screen', screen: 'connections' });
    expect(allowsMessage('canvas', m)).toBe(true);
    expect(allowsMessage('dialogs', m)).toBe(true);
    for (const k of ['dock', 'hud', 'aura'] as const) expect(allowsMessage(k, m), k).toBe(false);
    expect(allowsMessage('session', m, 'a')).toBe(false);
  });

  it('the tool labels are plain Portuguese for both new tools', () => {
    expect(toolLabel('propor_conexao')).not.toBe('propor_conexao');
    expect(toolLabel('abrir_tela')).not.toBe('abrir_tela');
  });
});
