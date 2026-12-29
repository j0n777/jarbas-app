// @vitest-environment jsdom
import { DEFAULT_VOICE_SETTINGS, type VoiceState } from '@jarbas/protocol';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Island } from '../../src/renderer/island/Island';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';
import { voiceActions, type VoiceActions } from '../../src/renderer/voice/actions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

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
function show(v: VoiceState | undefined) {
  const actions: VoiceActions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn() };
  const openDialog = vi.fn();
  const state: UiState = { ...initialState, conn: 'open', ...(v ? { voice: v } : {}) };
  render(<Island state={state} minimized={[]} onFocusSession={() => {}} confirm={async () => null} resolveProposal={async () => null} openDialog={openDialog} voice={actions} />);
  return { actions, openDialog };
}
const mic = () => document.querySelector<HTMLElement>('[data-ui="mic"]');

describe('island mic indicator (spec §2: off / watching / listening)', () => {
  it('absent until the first voice_state', () => {
    show(undefined);
    expect(mic()).toBeNull();
  });

  it.each([
    [voice({ enabled: false, phase: 'off', mic: 'off' }), 'off', 'microfone desligado'],
    [voice(), 'watching', 'vigiando (nada é transcrito)'],
    [voice({ phase: 'listening', mic: 'listening' }), 'listening', 'ouvindo (transcrevendo)'],
  ])('%#: shows the mode', (v, mode, label) => {
    show(v);
    expect(mic()!.dataset.mic).toBe(mode);
    expect(mic()!.getAttribute('aria-label')).toContain(label);
    expect(mic()!.getAttribute('title')).toContain(label);
  });

  it('says the state in one visible word', () => {
    for (const [v, word] of [[voice(), 'Aguardando'], [voice({ phase: 'listening', mic: 'listening' }), 'Ouvindo'], [voice({ muted: true, mic: 'off' }), 'Mudo'], [voice({ enabled: false, phase: 'off', mic: 'off' }), 'Desligado']] as const) {
      cleanup();
      show(v);
      expect(mic()!.querySelector('.jv-mic-word')!.textContent).toBe(word);
    }
  });

  it('mute toggles through voice_set; unmute too', () => {
    let a = show(voice()).actions;
    fireEvent.click(screen.getByRole('button', { name: 'Silenciar microfone' }));
    expect(a.set).toHaveBeenCalledWith({ muted: true });
    cleanup();
    a = show(voice({ muted: true, mic: 'off' })).actions;
    expect(mic()!.getAttribute('aria-label')).toContain('(mudo)');
    fireEvent.click(screen.getByRole('button', { name: 'Ativar microfone' }));
    expect(a.set).toHaveBeenCalledWith({ muted: false });
  });

  it('no mute button while the voice is off', () => {
    show(voice({ enabled: false, phase: 'off', mic: 'off' }));
    expect(screen.queryByRole('button', { name: /microfone/ })).toBeNull();
  });

  it('without engines: "voz indisponível", no mute, and the indicator opens the Voz dialog', () => {
    const { openDialog } = show(voice({ mic: 'off', engines: { whisper: 'missing', piper: 'missing', wake: 'missing' } }));
    expect(mic()!.getAttribute('aria-label')).toContain('voz indisponível');
    // compact: a muted-mic icon with a status dot, no red text; the full text is the tooltip
    expect(mic()!.querySelector('[data-ui="mic-off"] .jv-mic-dot')).toBeTruthy();
    expect(mic()!.textContent).toBe('');
    expect(screen.getByRole('button', { name: /Abrir voz/ }).getAttribute('title')).toContain('voz indisponível: baixe os motores');
    expect(screen.queryByRole('button', { name: /microfone/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Abrir voz/ }));
    expect(openDialog).toHaveBeenCalledWith('voice');
  });

  it('the Menu has "Voz" first in the Voz e autonomia group, then Autonomia (even before any voice_state)', () => {
    const { openDialog } = show(undefined);
    fireEvent.mouseEnter(document.querySelector('[data-ui="island"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    expect(within(screen.getByRole('group', { name: 'Voz e autonomia' })).getAllByRole('menuitem').map((b) => b.textContent)).toEqual(['Voz', 'Autonomia']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Voz' }));
    expect(openDialog).toHaveBeenCalledWith('voice');
  });

  it('without engines Menu → Voz e autonomia → Voz carries the "baixe os motores" badge (described, not in the name); with engines it has none', () => {
    show(voice({ mic: 'off', engines: { whisper: 'missing', piper: 'missing', wake: 'missing' } }));
    fireEvent.mouseEnter(document.querySelector('[data-ui="island"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const item = screen.getByRole('menuitem', { name: 'Voz' });
    expect(item.querySelector('.jq-badge')?.textContent).toBe('baixe os motores');
    expect(item.getAttribute('aria-describedby')).toBeTruthy();
    cleanup();
    show(voice());
    fireEvent.mouseEnter(document.querySelector('[data-ui="island"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    expect(screen.getByRole('menuitem', { name: 'Voz' }).querySelector('.jq-badge')).toBeNull();
  });

  it('the indicator opens the Voz dialog in any state', () => {
    const { openDialog } = show(voice());
    fireEvent.click(screen.getByRole('button', { name: /Abrir voz/ }));
    expect(openDialog).toHaveBeenCalledWith('voice');
  });
});

describe('voiceActions', () => {
  it('sends only the allowed voice requests through the api', () => {
    const send = vi.fn();
    const a = voiceActions({ send, on: () => () => {} });
    a.set({ muted: true });
    a.download('piper');
    a.stopSpeaking();
    expect(send.mock.calls.map((c) => c[0])).toEqual([{ type: 'voice_set', muted: true }, { type: 'voice_download', item: 'piper' }, { type: 'voice_stop_speaking' }]);
  });
});
