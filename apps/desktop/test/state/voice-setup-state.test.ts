import { DEFAULT_VOICE_SETTINGS, type VoiceSetupState, type VoiceState } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';
import { MIC_LABEL, micView } from '../../src/renderer/voice/model';

const setup = (over: Partial<VoiceSetupState> = {}): VoiceSetupState => ({
  setupDone: false,
  step: 'engines',
  phase: 'idle',
  clips: { count: 0, target: 24, min: 16, items: [] },
  pending: false,
  envReady: true,
  retrainAvailable: true,
  recordReady: true,
  modelKind: 'repo',
  savedUserModel: false,
  meterOn: false,
  checks: { clap: false, word: false },
  ...over,
});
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
const run = (actions: UiAction[], from: UiState = { ...initialState, conn: 'open' }) => actions.reduce(reduce, from);
const vs = (s: Partial<VoiceSetupState> | undefined) => ({ type: 'voice_state', state: voice(s ? { setup: setup(s) } : {}) }) as UiAction;

describe('the voice assistant in the renderer state (item 0: the first run is the tutorial)', () => {
  it('the voice assistant no longer opens by itself (the tutorial offers it at the end)', () => {
    expect(run([vs({})]).dialog).toBeUndefined();
    const s = run([{ type: 'conn', state: 'open' }, vs({})], { ...initialState });
    expect(s.dialog).toBeUndefined();
    expect(s.voice?.setup?.setupDone).toBe(false);
    // not even after another dialog closes
    expect(run([{ type: 'ui:open_dialog', kind: 'tasks' }, vs({}), { type: 'ui:close_dialog' }]).dialog).toBeUndefined();
  });

  it('"Configurar…" can open it any time (ui:open_dialog voice_setup)', () => {
    const s = run([vs({ setupDone: true }), { type: 'ui:open_dialog', kind: 'voice_setup' }]);
    expect(s.dialog).toEqual({ kind: 'voice_setup' });
    expect(run([vs({}), { type: 'ui:open_dialog', kind: 'voice_setup' }]).dialog).toEqual({ kind: 'voice_setup' });
  });

  it('the island mic reads "gravando" while a clip is captured', () => {
    expect(micView(voice({ mic: 'recording' }))).toEqual({ mode: 'recording', label: MIC_LABEL.recording, muted: false });
  });
});
