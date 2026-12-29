import { describe, expect, it } from 'vitest';
import { RENDERER_TYPES_FOR, WINDOW_KINDS, allowsMessage } from '../../src/main/windows/routing';
import { MainToRenderer, RENDERER_REQUEST_TYPES, RendererToMain } from '../../src/shared/ipc';

describe('Navegador pane messages', () => {
  it('browser_decision is strict and never a daemon request', () => {
    expect(RendererToMain.safeParse({ type: 'browser_decision', id: 'c1', click: true }).success).toBe(true);
    expect(RendererToMain.safeParse({ type: 'browser_decision', id: 'c1', click: 'yes' }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'browser_decision', id: '', click: true }).success).toBe(false);
    expect(RendererToMain.safeParse({ type: 'browser_decision', id: 'c1', click: true, url: 'x' }).success).toBe(false);
    expect(RENDERER_REQUEST_TYPES).not.toContain('browser_decision');
    expect(RENDERER_REQUEST_TYPES).not.toContain('browser_endpoint_set');
  });

  it('only the canvas window may send the decision', () => {
    for (const k of WINDOW_KINDS) expect(RENDERER_TYPES_FOR[k].has('browser_decision'), k).toBe(k === 'canvas');
  });

  it('browser_open and browser_state reach the canvas window only', () => {
    const open = MainToRenderer.parse({ type: 'browser_open', url: 'https://example.com/' });
    const state = MainToRenderer.parse({ type: 'browser_state', busy: true, confirm: { id: 'c1', name: 'Publicar' } });
    for (const k of WINDOW_KINDS) {
      expect(allowsMessage(k, open), k).toBe(k === 'canvas');
      expect(allowsMessage(k, state), k).toBe(k === 'canvas');
    }
    expect(MainToRenderer.safeParse({ type: 'browser_state', busy: true, extra: 1 }).success).toBe(false);
  });
});
