// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { NO_HUD, createHudPrefs } from '../../src/renderer/appearance/hud-prefs';
import { HudDialog } from '../../src/renderer/dialogs/Hud';
import type { HudState, MainToRenderer, RendererToMainInput } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

function fake() {
  const sent: RendererToMainInput[] = [];
  const listeners = new Set<(m: MainToRenderer) => void>();
  const api = {
    send: (m: RendererToMainInput) => void sent.push(m),
    on: (cb: (m: MainToRenderer) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  const emit = (state: HudState) =>
    act(() => {
      for (const cb of [...listeners]) cb({ type: 'hud_state', state });
    });
  return { api, sent, emit };
}

const two: HudState = {
  enabled: true,
  display: 'auto',
  visible: true,
  single: false,
  displays: [
    { id: 1, label: 'Tela 1 · 1920×1080 (principal)', primary: true },
    { id: 2, label: 'Tela 2 · 1280×720', primary: false },
  ],
};

describe('createHudPrefs (main\'s hud_state, never an optimistic value)', () => {
  it('starts off and follows hud_state; the setters send only hud_set / hud_toggle', () => {
    const f = fake();
    const prefs = createHudPrefs(f.api);
    expect(prefs.getState()).toBe(NO_HUD);
    let n = 0;
    prefs.subscribe(() => n++);
    f.emit(two);
    expect(prefs.getState()).toEqual(two);
    expect(n).toBe(1);
    prefs.setEnabled(false);
    prefs.setDisplay(2);
    prefs.setDisplay('auto');
    prefs.toggle();
    expect(f.sent).toEqual([{ type: 'hud_set', enabled: false }, { type: 'hud_set', display: 2 }, { type: 'hud_set', display: 'auto' }, { type: 'hud_toggle' }]);
    // the state did not change by itself
    expect(prefs.getState()).toEqual(two);
  });
});

describe('HudDialog', () => {
  it('two displays: the on/off, the display list (Automática + each display) and the show/hide button', () => {
    const f = fake();
    const prefs = createHudPrefs(f.api);
    f.emit(two);
    let closed = 0;
    render(<HudDialog prefs={prefs} onClose={() => closed++} />);
    expect(screen.getByRole('dialog', { name: 'Painel (HUD)' })).toBeTruthy();
    const check = screen.getByRole('checkbox') as HTMLInputElement;
    expect(check.checked).toBe(true);
    fireEvent.click(check);
    expect(f.sent.at(-1)).toEqual({ type: 'hud_set', enabled: false });
    const select = screen.getByLabelText(/Tela do painel/) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Automática (a que não tem o canvas)', 'Tela 1 · 1920×1080 (principal)', 'Tela 2 · 1280×720']);
    fireEvent.change(select, { target: { value: '2' } });
    expect(f.sent.at(-1)).toEqual({ type: 'hud_set', display: 2 });
    fireEvent.change(select, { target: { value: 'auto' } });
    expect(f.sent.at(-1)).toEqual({ type: 'hud_set', display: 'auto' });
    fireEvent.click(screen.getByRole('button', { name: 'Ocultar agora' }));
    expect(f.sent.at(-1)).toEqual({ type: 'hud_toggle' });
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(closed).toBe(1);
  });
  it('the saved display shows as selected; with the HUD off the list is disabled and the button says "Abrir agora"', () => {
    const f = fake();
    const prefs = createHudPrefs(f.api);
    f.emit({ ...two, display: 2, enabled: false, visible: false });
    render(<HudDialog prefs={prefs} onClose={() => {}} />);
    const select = screen.getByLabelText(/Tela do painel/) as HTMLSelectElement;
    expect(select.value).toBe('2');
    expect(select.disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Abrir agora' })).toBeTruthy();
  });
  it('one display: explains the shortcut and has no display list', () => {
    const f = fake();
    const prefs = createHudPrefs(f.api);
    f.emit({ enabled: false, display: 'auto', visible: false, single: true, displays: [{ id: 1, label: 'Tela 1 · 1920×1080 (principal)', primary: true }] });
    render(<HudDialog prefs={prefs} onClose={() => {}} />);
    expect(screen.getByRole('dialog').textContent).toContain('Ctrl+Shift+H');
    expect(screen.queryByLabelText(/Tela do painel/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Abrir agora' }));
    expect(f.sent.at(-1)).toEqual({ type: 'hud_toggle' });
  });
});
