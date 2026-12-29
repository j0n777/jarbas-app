// @vitest-environment jsdom
import { DEFAULT_VOICE_SETTINGS, SetupErrorCode, SetupPhrase, SetupTrainStep, type VoiceSetupState, type VoiceState } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { itemsFor } from '@jarbas/voice';
import {
  CLAPS_OFF_HINT,
  ENGINES_INTRO,
  MIC_CHECKING_LABEL,
  MIC_MUTED_LABEL,
  MIC_OFF_ENGINES_LABEL,
  MIC_OFF_VOICE_LABEL,
  MIC_STARTING_LABEL,
  PREPARE_HINT,
  RECORDINGS_HINT,
  SAVED_HINT,
  TRAIN_DETAILS,
  TRAIN_HINT,
  VoiceSetupDialog,
  WAKE_WORD_OFF_HINT,
} from '../../src/renderer/dialogs/VoiceSetup';
import type { VoiceActions } from '../../src/renderer/voice/actions';
import { ITEM_CHECKING_LABEL } from '../../src/renderer/voice/model';
import { PHRASE_LABEL, SETUP_ERROR_LABEL, STEP_TITLE, TRAIN_STEP_LABEL, formatPercent, resultLines } from '../../src/renderer/voice/setup-model';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const setupState = (over: Partial<VoiceSetupState> = {}): VoiceSetupState => ({
  setupDone: false,
  step: 'engines',
  phase: 'idle',
  clips: { count: 0, target: 24, min: 12, items: [] },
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
const voice = (setup: Partial<VoiceSetupState> = {}, over: Partial<VoiceState> = {}): VoiceState => ({
  phase: 'sleeping',
  mic: 'watching',
  enabled: true,
  muted: false,
  engines: { whisper: 'ready', piper: 'ready', wake: 'ready' },
  settings: DEFAULT_VOICE_SETTINGS,
  items: [
    { id: 'whisper-cpu', engine: 'whisper', label: 'whisper-cli (CPU)', bytes: 8_194_445, state: 'ready', optional: false },
    { id: 'piper', engine: 'piper', label: 'Piper', bytes: 22_477_236, state: 'missing', optional: false },
  ],
  devices: { inputs: [{ id: 'mic-1', label: 'Microfone USB' }], outputs: [] },
  setup: setupState(setup),
  ...over,
});
const clips = (n: number) => ({
  count: n,
  target: 24,
  min: 12,
  items: Array.from({ length: n }, (_, i) => ({ n: i + 1, phrase: i % 2 ? ('ei Jarbas' as const) : ('Jarbas' as const) })),
});
function mount(...args: [VoiceState | undefined] | []) {
  // not a default parameter: mount(undefined) must render "before main reported anything"
  const v = args.length > 0 ? args[0] : voice();
  const actions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn(), setup: vi.fn() } satisfies VoiceActions;
  const onClose = vi.fn();
  const r = render(<VoiceSetupDialog voice={v} actions={actions} onClose={onClose} />);
  /** main answers with a fresh voice_state (the dialog is free again). */
  const push = (n: VoiceState) => r.rerender(<VoiceSetupDialog voice={n} actions={actions} onClose={onClose} />);
  return { actions, onClose, unmount: r.unmount, push };
}
const btn = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const setupCalls = (a: { setup: ReturnType<typeof vi.fn> }) => a.setup.mock.calls.map((c) => c[0] as unknown);
const escape = () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

describe('VoiceSetupDialog (spec 3B.1 §2)', () => {
  it('mount sends only open {engines} (marks the wizard active); unmount sends one close; nothing effectful without a click', () => {
    const t = mount();
    expect(screen.getByRole('dialog', { name: 'Configurar a voz' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Passo 1 de 5 — Motores' })).toBeTruthy();
    expect(setupCalls(t.actions)).toEqual([{ action: 'open', step: 'engines' }]);
    expect(t.actions.set).not.toHaveBeenCalled();
    expect(t.actions.download).not.toHaveBeenCalled();
    t.unmount();
    expect(setupCalls(t.actions)).toEqual([{ action: 'open', step: 'engines' }, { action: 'close' }]);
  });

  it('reopened while a retraining runs: it opens on step ④', () => {
    const t = mount(voice({ phase: 'training', progress: { step: 'train', pct: 40 }, clips: clips(16) }));
    expect(setupCalls(t.actions)).toEqual([{ action: 'open', step: 'train' }]);
    expect(screen.getByRole('heading', { name: 'Passo 4 de 5 — Retreinar a palavra' })).toBeTruthy();
  });

  it('reopened after a step-④ error (train_interrupted and the others): it opens on step ④; other errors on ①', () => {
    const t = mount(voice({ phase: 'error', lastError: 'train_interrupted', clips: clips(16) }));
    expect(setupCalls(t.actions)).toEqual([{ action: 'open', step: 'train' }]);
    expect(screen.getByRole('heading', { name: 'Passo 4 de 5 — Retreinar a palavra' })).toBeTruthy();
    t.unmount();
    for (const code of ['env_missing', 'env_failed', 'train_failed', 'train_timeout', 'train_cancelled', 'train_protocol', 'verify_failed', 'model_invalid'] as const) {
      const u = mount(voice({ phase: 'error', lastError: code }));
      expect(setupCalls(u.actions)).toEqual([{ action: 'open', step: 'train' }]);
      u.unmount();
    }
    // control: an error of step ③ opens on ①
    const r = mount(voice({ phase: 'error', lastError: 'record_failed' }));
    expect(setupCalls(r.actions)).toEqual([{ action: 'open', step: 'engines' }]);
  });

  it('a setup that arrives after mount with a retraining running: it opens on ④ and sends open {train} once', () => {
    const t = mount({ ...voice(), setup: undefined });
    expect(setupCalls(t.actions)).toEqual([]);
    t.push(voice({ phase: 'training', progress: { step: 'train', pct: 10 }, clips: clips(16) }));
    t.push(voice({ phase: 'training', progress: { step: 'train', pct: 20 }, clips: clips(16) }));
    expect(setupCalls(t.actions)).toEqual([{ action: 'open', step: 'train' }]);
    expect(screen.getByRole('heading', { name: 'Passo 4 de 5 — Retreinar a palavra' })).toBeTruthy();
  });

  it('② and ⑤: a hint when the claps / the word are turned off in Voz (the checks would never fire)', () => {
    const off = { ...DEFAULT_VOICE_SETTINGS, claps: false, wakeWord: false };
    mount(voice({}, { settings: off }));
    fireEvent.click(btn('2. Microfone'));
    expect(screen.getByText(CLAPS_OFF_HINT)).toBeTruthy();
    expect(screen.queryByText(WAKE_WORD_OFF_HINT)).toBeNull();
    fireEvent.click(btn('5. Testar'));
    expect(screen.getByText(WAKE_WORD_OFF_HINT)).toBeTruthy();
    cleanup();
    // control: both on (the default), no hint
    mount();
    fireEvent.click(btn('2. Microfone'));
    expect(screen.queryByText(CLAPS_OFF_HINT)).toBeNull();
    fireEvent.click(btn('5. Testar'));
    expect(screen.queryByText(WAKE_WORD_OFF_HINT)).toBeNull();
  });

  it('① engines: Baixar per missing item; Próximo only with whisper and piper ready; Pular configuração finishes', () => {
    const t = mount(voice({}, { engines: { whisper: 'ready', piper: 'missing', wake: 'ready' } }));
    fireEvent.click(btn('Baixar Piper (22,5 MB)'));
    expect(t.actions.download).toHaveBeenCalledWith('piper');
    expect(btn('Baixar Piper (22,5 MB)').disabled).toBe(true);
    expect(btn('Pular configuração').disabled).toBe(true);
    t.push(voice({}, { engines: { whisper: 'ready', piper: 'missing', wake: 'ready' } }));
    expect(btn('Próximo').disabled).toBe(true);
    fireEvent.click(btn('Pular configuração'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'finish' });
    expect(t.onClose).toHaveBeenCalled();
  });

  it('① while main still checks the files: items read "verificando…", no Baixar, the packs are disabled, no download is sent', () => {
    const t = mount(voice({}, { checking: true, engines: { whisper: 'missing', piper: 'missing', wake: 'missing' } }));
    expect(screen.queryByRole('button', { name: /^Baixar (?!pacote)/ })).toBeNull();
    for (const b of screen.getAllByRole('button', { name: /^Baixar pacote / })) {
      expect((b as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(b);
    }
    expect(screen.getAllByText(new RegExp(ITEM_CHECKING_LABEL)).length).toBeGreaterThan(0);
    expect(t.actions.download).not.toHaveBeenCalled();
    expect(t.actions.set).not.toHaveBeenCalled();
  });

  it('① packs (3B.2): one click sends the pack settings + voice on, then one download per missing item; the list of items is folded', () => {
    const table = itemsFor('win32', 'x64').map((s) => ({ id: s.id, engine: s.engine, label: s.label, bytes: s.bytes, state: 'missing' as const, optional: false }));
    const t = mount(voice({ recordReady: false }, { enabled: false, mic: 'off', phase: 'off', engines: { whisper: 'missing', piper: 'missing', wake: 'ready' }, items: table }));
    expect(screen.getByText(ENGINES_INTRO)).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Pacotes de motores' })).toBeTruthy();
    // the individual items are behind a <details> (one click per pack is the main path)
    const details = screen.getByText(`Itens individuais (${table.length})`).closest('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /^Baixar pacote Leve \(/ }));
    expect(t.actions.set).toHaveBeenCalledTimes(1);
    expect(t.actions.set).toHaveBeenCalledWith({ enabled: true, settings: { whisperModel: 'base' } });
    expect(t.actions.download.mock.calls.map((c) => c[0])).toEqual(['whisper-cpu', 'ggml-tiny', 'ggml-base', 'piper', 'voice-faber', 'voice-faber-config']);
    // held until main answers: a second pack click sends nothing
    fireEvent.click(screen.getByRole('button', { name: /^Baixar pacote Super Jarbas \(/ }));
    expect(t.actions.download).toHaveBeenCalledTimes(6);
  });

  it('① packs: with the voice on and the default settings, Padrão sends only the downloads; an installed pack is disabled; downloading folds the list open', () => {
    const table = itemsFor('win32', 'x64').map((s) => ({ id: s.id, engine: s.engine, label: s.label, bytes: s.bytes, state: 'missing' as const, optional: false }));
    const padrao = new Set(['whisper-cpu', 'ggml-tiny', 'ggml-small', 'piper', 'voice-faber', 'voice-faber-config']);
    const t = mount(voice({}, { items: table.map((i) => (i.id === 'ggml-small' ? i : { ...i, state: 'ready' as const })) }));
    fireEvent.click(screen.getByRole('button', { name: /^Baixar pacote Padrão \(/ }));
    expect(t.actions.set).not.toHaveBeenCalled();
    expect(t.actions.download.mock.calls.map((c) => c[0])).toEqual(['ggml-small']);
    t.push(voice({}, { items: table.map((i) => (padrao.has(i.id) ? { ...i, state: 'ready' as const } : i)) }));
    expect((screen.getByRole('button', { name: 'Baixar pacote Padrão (instalado)' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /^Baixar pacote Super Jarbas \(/ }) as HTMLButtonElement).disabled).toBe(false);
    t.push(voice({}, { items: table.map((i) => (i.id === 'voice-edresson' ? { ...i, state: 'downloading' as const, progress: 0.5 } : { ...i, state: 'ready' as const })) }));
    const details = () => screen.getByText(`Itens individuais (${table.length})`).closest('details') as HTMLDetailsElement;
    expect(details().open).toBe(true);
    expect(screen.getByText(/baixando 50%/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Baixar pacote Super Jarbas (baixando)' })).toBeTruthy();
    // the download ends: the list the user has open stays open (never closed by itself)
    t.push(voice({}, { items: table.map((i) => ({ ...i, state: 'ready' as const })) }));
    expect(details().open).toBe(true);
    expect((screen.getByRole('button', { name: 'Baixar pacote Super Jarbas (instalado)' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('① packs: a pack this platform cannot offer reads "indisponível" and is disabled', () => {
    const table = itemsFor('win32', 'x64').map((s) => ({ id: s.id, engine: s.engine, label: s.label, bytes: s.bytes, state: 'unavailable' as const, optional: false }));
    mount(voice({}, { items: table }));
    expect((screen.getByRole('button', { name: 'Baixar pacote Leve (indisponível)' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('② the microphone alert says what is missing: the engines, then the voice, then the mute (3B.2)', () => {
    const off = { enabled: false, mic: 'off' as const, phase: 'off' as const };
    mount(voice({ recordReady: false }, { ...off, engines: { whisper: 'missing', piper: 'missing', wake: 'ready' } }));
    fireEvent.click(btn('2. Microfone'));
    expect(screen.getByRole('alert').textContent).toBe(MIC_OFF_ENGINES_LABEL);
    cleanup();
    // while main still checks the files at start the engines only LOOK missing: the alert says it is checking
    mount(voice({ recordReady: false }, { ...off, checking: true, engines: { whisper: 'missing', piper: 'missing', wake: 'ready' } }));
    fireEvent.click(btn('2. Microfone'));
    expect(screen.getByRole('alert').textContent).toBe(MIC_CHECKING_LABEL);
    cleanup();
    mount(voice({ recordReady: false }, off));
    fireEvent.click(btn('2. Microfone'));
    expect(screen.getByRole('alert').textContent).toBe(MIC_OFF_VOICE_LABEL);
    cleanup();
    mount(voice({ recordReady: false }, { mic: 'off', muted: true }));
    fireEvent.click(btn('2. Microfone'));
    expect(screen.getByRole('alert').textContent).toBe(MIC_MUTED_LABEL);
    cleanup();
    // everything on, the capture simply not started yet: no advice to redo what is done
    mount(voice({ recordReady: false }, { mic: 'off' }));
    fireEvent.click(btn('2. Microfone'));
    expect(screen.getByRole('alert').textContent).toBe(MIC_STARTING_LABEL);
  });

  it('① the voice off: "Ligar a voz" turns it on (voice_set); step ③ unreachable without recordReady', () => {
    const t = mount(voice({ recordReady: false }, { enabled: false, mic: 'off', phase: 'off' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ligar a voz' }));
    expect(t.actions.set).toHaveBeenCalledWith({ enabled: true });
    expect(btn('3. Gravar a sua voz (opcional)').disabled).toBe(true);
  });

  it('② microphone: Próximo opens it; the meter only after "Testar microfone"; the claps check; the device', () => {
    const t = mount();
    fireEvent.click(btn('Próximo'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'open', step: 'mic' });
    expect(screen.getByRole('heading', { name: 'Passo 2 de 5 — Microfone' })).toBeTruthy();
    expect(screen.queryByLabelText('Nível do microfone')).toBeNull();
    fireEvent.click(btn('Testar microfone'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'meter', on: true });
    expect(btn('Testar microfone').disabled).toBe(true);
    t.push(voice({ step: 'mic', meterOn: true, meter: { db: -24.4 }, checks: { clap: true, word: false } }));
    expect(screen.getByLabelText('Nível do microfone').getAttribute('aria-valuenow')).toBe('-24');
    expect(screen.getByText('-24 dB')).toBeTruthy();
    expect(screen.getByText('Bata duas palmas perto do microfone: ✓ palmas ouvidas')).toBeTruthy();
    fireEvent.click(btn('Parar o teste'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'meter', on: false });
    t.push(voice({ step: 'mic' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Microfone' }), { target: { value: 'mic-1' } });
    expect(t.actions.set).toHaveBeenLastCalledWith({ settings: { inputDeviceId: 'mic-1' } });
    // pushed states on the same step never re-send open
    expect(setupCalls(t.actions)).toEqual([
      { action: 'open', step: 'engines' },
      { action: 'open', step: 'mic' },
      { action: 'meter', on: true },
      { action: 'meter', on: false },
    ]);
  });

  it('clicking the current step sends nothing (a pending clip and the checks survive)', () => {
    const t = mount(voice({ clips: clips(1) }));
    fireEvent.click(btn('3. Gravar a sua voz (opcional)'));
    t.push(voice({ step: 'record', pending: true, clips: clips(1) }));
    const before = setupCalls(t.actions);
    fireEvent.click(btn('3. Gravar a sua voz (opcional)'));
    expect(setupCalls(t.actions)).toEqual(before);
    expect(btn('Manter')).toBeTruthy();
  });

  it('open is sent only once a valid setup exists (then once)', () => {
    const t = mount({ ...voice(), setup: undefined });
    expect(setupCalls(t.actions)).toEqual([]);
    t.push(voice());
    t.push(voice({ checks: { clap: true, word: false } }));
    expect(setupCalls(t.actions)).toEqual([{ action: 'open', step: 'engines' }]);
    t.unmount();
    expect(setupCalls(t.actions)).toEqual([{ action: 'open', step: 'engines' }, { action: 'close' }]);
  });

  it('② no microphone: the alert, Próximo and step ③ disabled', () => {
    const t = mount(voice({ recordReady: false }, { mic: 'off' }));
    fireEvent.click(btn('2. Microfone'));
    expect(screen.getByRole('alert').textContent).toBe(MIC_STARTING_LABEL);
    expect(btn('Próximo').disabled).toBe(true);
    expect(btn('3. Gravar a sua voz (opcional)').disabled).toBe(true);
    expect(btn('Testar microfone').disabled).toBe(true);
    expect(setupCalls(t.actions)).toEqual([
      { action: 'open', step: 'engines' },
      { action: 'open', step: 'mic' },
    ]);
  });

  it('③ record: counter, the prompt, Gravar → countdown → gravando… → Ouvir/Manter/Regravar; Próximo from 12 clips', () => {
    const t = mount(voice({ clips: clips(1) }));
    fireEvent.click(btn('3. Gravar a sua voz (opcional)'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'open', step: 'record' });
    expect(screen.getByText('1 de 24 clipes (mínimo 12)')).toBeTruthy();
    expect(screen.getByText('Diga “ei Jarbas” — perto, voz normal')).toBeTruthy();
    expect(screen.getByText(RECORDINGS_HINT)).toBeTruthy();
    expect(btn('Próximo').disabled).toBe(true);
    fireEvent.click(btn('Gravar'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'record' });
    expect(btn('Gravar').disabled).toBe(true);
    t.push(voice({ phase: 'recording', countdown: 3, clips: clips(1) }));
    expect(btn('Gravando em 3…').disabled).toBe(true);
    t.push(voice({ phase: 'recording', countdown: 2, clips: clips(1) }));
    expect(btn('Gravando em 2…').disabled).toBe(true);
    expect(btn('2. Microfone').disabled).toBe(true);
    expect(btn('Fechar').disabled).toBe(true);
    t.push(voice({ phase: 'recording', clips: clips(1) }));
    expect(btn('gravando…').disabled).toBe(true);
    // Esc does nothing while a clip is captured
    escape();
    expect(t.onClose).not.toHaveBeenCalled();
    t.push(voice({ pending: true, clips: clips(1) }));
    fireEvent.click(btn('Ouvir'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'play' });
    t.push(voice({ pending: true, clips: clips(1) }));
    fireEvent.click(btn('Manter'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'keep' });
    t.push(voice({ pending: true, clips: clips(1) }));
    fireEvent.click(btn('Regravar'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'record' });
    t.push(voice({ clips: clips(11) }));
    expect(btn('Próximo').disabled).toBe(true);
    t.push(voice({ clips: clips(12) }));
    expect(btn('Próximo').disabled).toBe(false);
  });

  it('③ the clip list: Reproduzir / Apagar per clip; apagar todas needs a second click within 5 s', () => {
    vi.useFakeTimers();
    const t = mount(voice({ clips: clips(2) }));
    fireEvent.click(btn('3. Gravar a sua voz (opcional)'));
    expect(screen.getByText(`01 · ${PHRASE_LABEL.Jarbas}`)).toBeTruthy();
    expect(screen.getByText(`02 · ${PHRASE_LABEL['ei Jarbas']}`)).toBeTruthy();
    fireEvent.click(btn('Reproduzir o clipe 1'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'play', clip: 1 });
    expect(btn('Apagar o clipe 2').disabled).toBe(true);
    t.push(voice({ clips: clips(2) }));
    fireEvent.click(btn('Apagar o clipe 2'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'delete', clip: 2 });
    t.push(voice({ clips: clips(1) }));
    const before = t.actions.setup.mock.calls.length;
    fireEvent.click(btn('Apagar todas as gravações'));
    expect(t.actions.setup.mock.calls.length).toBe(before);
    // the confirmation expires after 5 s
    act(() => {
      vi.advanceTimersByTime(5_001);
    });
    expect(screen.queryByRole('button', { name: 'Confirmar: apagar todas as gravações' })).toBeNull();
    fireEvent.click(btn('Apagar todas as gravações'));
    fireEvent.click(btn('Confirmar: apagar todas as gravações'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'delete_all' });
    expect(t.actions.setup.mock.calls.length).toBe(before + 1);
  });

  it('a click main never answers frees the dialog after 4 s; Esc is blocked while a click is in flight', () => {
    vi.useFakeTimers();
    const t = mount(voice({ clips: clips(1) }));
    fireEvent.click(btn('3. Gravar a sua voz (opcional)'));
    fireEvent.click(btn('Reproduzir o clipe 1'));
    expect(btn('Reproduzir o clipe 1').disabled).toBe(true);
    // a second click while busy sends nothing
    fireEvent.click(btn('Gravar'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'play', clip: 1 });
    escape();
    expect(t.onClose).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(btn('Reproduzir o clipe 1').disabled).toBe(false);
    escape();
    expect(t.onClose).toHaveBeenCalledTimes(1);
  });

  it('④ retrain: Retreinar, progress per step, Cancelar retreino, the numbers and the verification; errors with the step', () => {
    const t = mount(voice({ clips: clips(16) }));
    fireEvent.click(btn('4. Retreinar a palavra'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'open', step: 'train' });
    expect(screen.getByText(TRAIN_HINT)).toBeTruthy();
    expect(TRAIN_HINT).toMatch(/20 a 60 minutos neste computador/);
    expect(screen.getByText(TRAIN_DETAILS)).toBeTruthy();
    expect(TRAIN_DETAILS).toMatch(/só a CPU/);
    // nothing to redo after a reinstall: the backup takes the model (always) and the recordings (with the option)
    expect(screen.getByText(SAVED_HINT)).toBeTruthy();
    expect(SAVED_HINT).toMatch(/~\/jarbas-wakeword-recordings/);
    expect(SAVED_HINT).toMatch(/Também guardar gravações da minha voz/);
    expect(screen.getByText('Modelo da palavra: padrão (vozes sintéticas)')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Preparar ambiente' })).toBeNull();
    fireEvent.click(btn('Retreinar'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'train' });
    t.push(voice({ clips: clips(16), phase: 'training', progress: { step: 'generate', pct: 22.5 } }));
    expect(screen.getByText('gerando amostras · 23%')).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: 'Progresso do retreino' }).getAttribute('value')).toBe('23');
    expect(screen.queryByRole('button', { name: 'Retreinar' })).toBeNull();
    fireEvent.click(btn('Cancelar retreino'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'cancel' });
    t.push(voice({ clips: clips(16), phase: 'done', modelKind: 'user', result: { detection: 0.93, falsePerHour: 0.4, verified: true, trainedAt: 1, clips: 16 } }));
    expect(screen.getByText('Detecção (amostras sintéticas): 93,0 %')).toBeTruthy();
    expect(screen.getByText('Disparos falsos (sintéticos): 0,4 por hora')).toBeTruthy();
    expect(screen.getByText('Verificação: passou; o modelo da sua voz está ativo')).toBeTruthy();
    expect(screen.getByText('Modelo da palavra: treinado com a sua voz')).toBeTruthy();
    t.push(voice({ clips: clips(16), phase: 'error', lastError: 'train_failed', failedStep: 'train' }));
    expect(screen.getByRole('alert').textContent).toBe('o retreino falhou; o modelo anterior continua (etapa: treinando)');
  });

  it('④ verifying: the navigation and Esc are locked; no Cancelar', () => {
    const t = mount(voice({ clips: clips(16), phase: 'verifying', progress: { step: 'verify', pct: 95 } }));
    expect(screen.getByText('verificando o modelo novo…')).toBeTruthy();
    expect(btn('1. Motores').disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Cancelar retreino' })).toBeNull();
    escape();
    expect(t.onClose).not.toHaveBeenCalled();
  });

  it('④ too few clips, no venv (Preparar ambiente with the Python warning), retraining unavailable', () => {
    mount(voice({ clips: clips(3) }));
    fireEvent.click(btn('4. Retreinar a palavra'));
    expect(btn('Retreinar').disabled).toBe(true);
    expect(screen.getByText(SETUP_ERROR_LABEL.too_few_clips)).toBeTruthy();
    cleanup();
    const env = mount(voice({ envReady: false, clips: clips(16) }));
    fireEvent.click(btn('4. Retreinar a palavra'));
    expect(screen.getByText(PREPARE_HINT)).toBeTruthy();
    expect(PREPARE_HINT).toMatch(/Python 3\.11/);
    expect(btn('Retreinar').disabled).toBe(true);
    fireEvent.click(btn('Preparar ambiente'));
    expect(env.actions.setup).toHaveBeenLastCalledWith({ action: 'prepare_env' });
    env.push(voice({ envReady: false, clips: clips(16), phase: 'training', progress: { step: 'prepare', pct: 10 } }));
    expect(screen.getByText('preparando o ambiente · 10%')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Preparar ambiente' })).toBeNull();
    cleanup();
    mount(voice({ retrainAvailable: false }));
    fireEvent.click(btn('4. Retreinar a palavra'));
    expect(screen.getByText('retreino indisponível nesta instalação')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retreinar' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Preparar ambiente' })).toBeNull();
  });

  it('⑤ test: the word and the claps checks; Concluir finishes and closes', () => {
    const t = mount();
    fireEvent.click(btn('5. Testar'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'open', step: 'test' });
    expect(screen.getByText('Diga “Jarbas”: aguardando…')).toBeTruthy();
    expect(screen.getByText(SAVED_HINT)).toBeTruthy();
    t.push(voice({ step: 'test', checks: { clap: true, word: true } }));
    expect(screen.getByText('Diga “Jarbas”: ✓ palavra ouvida')).toBeTruthy();
    expect(screen.getByText('Bata duas palmas: ✓ palmas ouvidas')).toBeTruthy();
    fireEvent.click(btn('Concluir'));
    expect(t.actions.setup).toHaveBeenLastCalledWith({ action: 'finish' });
    expect(t.onClose).toHaveBeenCalled();
  });

  it('no state yet / no setup / a malformed setup: the unavailable view', () => {
    mount(undefined);
    expect(screen.getByText('Assistente de voz indisponível: o estado da voz ainda não chegou.')).toBeTruthy();
    cleanup();
    mount({ ...voice(), setup: undefined });
    expect(screen.getByText('Assistente de voz indisponível nesta versão.')).toBeTruthy();
    cleanup();
    const bad = { ...voice(), setup: { ...setupState(), step: 'hack', lastError: 'rm -rf' } } as unknown as VoiceState;
    mount(bad);
    expect(screen.getByText('Assistente de voz indisponível nesta versão.')).toBeTruthy();
    expect(screen.queryByText(/rm -rf/)).toBeNull();
    fireEvent.click(btn('Fechar'));
  });

  it('every code, step and phrase has a fixed PT-BR label', () => {
    for (const code of SetupErrorCode.options) expect(SETUP_ERROR_LABEL[code]).toMatch(/\S/);
    for (const step of SetupTrainStep.options) expect(TRAIN_STEP_LABEL[step]).toMatch(/\S/);
    for (const p of SetupPhrase.options) expect(PHRASE_LABEL[p]).toMatch(/\S/);
    expect(Object.keys(STEP_TITLE)).toEqual(['engines', 'mic', 'record', 'train', 'test']);
    expect(formatPercent(0.93)).toBe('93,0 %');
    expect(resultLines({ detection: null, falsePerHour: null, verified: false, trainedAt: 0, clips: 20 })).toEqual([
      'Detecção (amostras sintéticas): não medida',
      'Disparos falsos (sintéticos): não medido',
      'Verificação: não passou; o modelo anterior continua',
      '20 gravações',
    ]);
  });
});

describe('VoiceSetupDialog — recording is optional', () => {
  it('can open straight at the record step (the tutorial improve-recognition link)', () => {
    const actions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn(), setup: vi.fn() } satisfies VoiceActions;
    render(<VoiceSetupDialog voice={voice()} actions={actions} onClose={vi.fn()} initialStep="record" />);
    expect(screen.getByRole('heading', { name: 'Passo 3 de 5 — Gravar a sua voz (opcional)' })).toBeTruthy();
    expect(setupCalls(actions)).toEqual([{ action: 'open', step: 'record' }]);
  });

  it('with fewer than the minimum clips, "Pular gravação" goes straight to the test (no training); Retreinar still needs the clips', () => {
    const t = mount(voice({ clips: clips(3) }));
    fireEvent.click(btn('3. Gravar a sua voz (opcional)'));
    expect(btn('Próximo').disabled).toBe(true);
    fireEvent.click(btn('Pular gravação'));
    expect(screen.getByRole('heading', { name: 'Passo 5 de 5 — Testar' })).toBeTruthy();
    expect(setupCalls(t.actions).at(-1)).toEqual({ action: 'open', step: 'test' });
    fireEvent.click(btn('4. Retreinar a palavra'));
    expect((btn('Retreinar') as HTMLButtonElement).disabled).toBe(true);
  });

  it('with the minimum reached "Pular gravação" is gone and Próximo leads to the training', () => {
    mount(voice({ clips: clips(12) }));
    fireEvent.click(btn('3. Gravar a sua voz (opcional)'));
    expect(screen.queryByRole('button', { name: 'Pular gravação' })).toBeNull();
    expect(btn('Próximo').disabled).toBe(false);
  });
});

describe('VoiceSetupDialog — layout', () => {
  it('③ numbered dots, the "Avançado (opcional)" tag, a progress bar and the clips folded away', () => {
    mount(voice({ clips: clips(3) }));
    fireEvent.click(btn('3. Gravar a sua voz (opcional)'));
    expect(btn('3. Gravar a sua voz (opcional)').textContent).toBe('3');
    expect(screen.getByText('Avançado (opcional)')).toBeTruthy();
    expect((screen.getByRole('progressbar', { name: 'Clipes gravados até agora' }) as HTMLProgressElement).value).toBe(3);
    const folded = screen.getByText('Ver gravações (3)').closest('details') as HTMLDetailsElement;
    expect(folded.open).toBe(false);
    expect(folded.contains(btn('Apagar o clipe 1'))).toBe(true);
    expect(folded.contains(btn('Apagar todas as gravações'))).toBe(false);
  });
});
