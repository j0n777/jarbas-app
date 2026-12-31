// @vitest-environment jsdom
import { DEFAULT_VOICE_SETTINGS, type RoutinesState, type VoiceState } from '@jarbas/protocol';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Island } from '../../src/renderer/island/Island';
import { initialState } from '../../src/renderer/state/reducers';
import type { UiState } from '../../src/renderer/state/types';
import type { VoiceActions } from '../../src/renderer/voice/actions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const voice: VoiceState = { phase: 'sleeping', mic: 'watching', enabled: true, muted: false, engines: { whisper: 'ready', piper: 'ready', wake: 'ready' }, settings: DEFAULT_VOICE_SETTINGS, items: [], devices: { inputs: [], outputs: [] } };
const routines = (running?: string): RoutinesState => ({ routines: [{ id: 'tres-palmas', name: 'Três palmas', enabled: true, trigger: { kind: 'claps3' }, actions: [{ kind: 'briefing' }] }], ...(running ? { running } : {}) });
function show(over: Partial<UiState>) {
  const actions: VoiceActions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn() };
  const openDialog = vi.fn();
  const state: UiState = { ...initialState, conn: 'open', ...over };
  render(<Island state={state} minimized={[]} onFocusSession={() => {}} confirm={async () => null} resolveProposal={async () => null} openDialog={openDialog} voice={actions} />);
  return { openDialog };
}

describe('island: routines (Plan 3R §7)', () => {
  it('the Menu has "Rotinas" in the Capacidades group, after Skills; it opens the Rotinas dialog', () => {
    const { openDialog } = show({});
    fireEvent.mouseEnter(document.querySelector('[data-ui="island"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
    const caps = within(screen.getByRole('group', { name: 'Capacidades' })).getAllByRole('menuitem').map((b) => b.textContent);
    expect(caps).toEqual(['Cérebro', 'Conexões', 'Skills', 'Rotinas', 'Outros agentes', 'Celular']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rotinas' }));
    expect(openDialog).toHaveBeenCalledWith('routines');
  });

  it('a running routine shows as "rotina: ‹nome›" in the mic indicator while it lasts', () => {
    show({ voice, routines: routines('tres-palmas') });
    const mic = document.querySelector('[data-ui="mic"]')!;
    expect(mic.querySelector('[data-ui="routine"]')?.textContent).toBe('rotina: Três palmas');
    expect(mic.getAttribute('aria-label')).toContain('rotina: Três palmas');
    cleanup();
    show({ voice, routines: routines() });
    expect(document.querySelector('[data-ui="routine"]')).toBeNull();
  });
});
