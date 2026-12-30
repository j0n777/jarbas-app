// @vitest-environment jsdom
import { DEFAULT_VOICE_SETTINGS, VoiceDownloadErrorCode, type VoiceSetupState, type VoiceState } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWindowGeometry } from '../../src/renderer/canvas/geometry';
import { Dialogs } from '../../src/renderer/dialogs/Dialogs';
import { PRIVACY_TEXT, UNAVAILABLE_LABEL, VoiceDialog, WAKE_SENSITIVITY_HINT, formatBytes } from '../../src/renderer/dialogs/Voice';
import type { Appearance } from '../../src/renderer/appearance/appearance';
import type { Rpc } from '../../src/renderer/rpc';
import { Store } from '../../src/renderer/state/store';
import type { VoiceActions } from '../../src/renderer/voice/actions';
import { ITEM_CHECKING_LABEL, VOICE_CHECKING_LABEL } from '../../src/renderer/voice/model';
import { requestCameraTab } from '../../src/renderer/voice/VisionSection';
import type { AppearanceMode, Effects3D } from '../../src/shared/ipc';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const voice = (over: Partial<VoiceState> = {}): VoiceState => ({
  phase: 'sleeping',
  mic: 'watching',
  enabled: true,
  muted: false,
  engines: { whisper: 'ready', piper: 'ready', wake: 'ready' },
  settings: DEFAULT_VOICE_SETTINGS,
  items: [
    { id: 'whisper-cpu', engine: 'whisper', label: 'whisper-cli (CPU)', bytes: 8_194_445, state: 'ready', optional: false },
    { id: 'ggml-small', engine: 'whisper', label: 'Whisper small (padrão)', bytes: 487_601_967, state: 'missing', optional: false },
    { id: 'ggml-medium', engine: 'whisper', label: 'Whisper medium', bytes: 1_533_763_059, state: 'downloading', progress: 0.42, optional: true },
    { id: 'piper', engine: 'piper', label: 'Piper (voz do Jarbas)', bytes: 22_477_236, state: 'error', optional: false },
    { id: 'whisper-cuda', engine: 'whisper', label: 'whisper-cli (CUDA)', bytes: 512_000_000, state: 'unavailable', optional: true },
  ],
  devices: { inputs: [{ id: 'mic-1', label: 'Microfone USB' }], outputs: [{ id: 'out-1', label: 'Fones' }] },
  ...over,
});

function setup(...args: [VoiceState | undefined] | []) {
  // not a default parameter: setup(undefined) must render "before main reported anything"
  const v = args.length > 0 ? args[0] : voice();
  const actions: VoiceActions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn() };
  const onClose = vi.fn();
  const r = render(<VoiceDialog voice={v} actions={actions} onClose={onClose} />);
  /** main answers with a fresh voice_state (the dialog leaves its busy state). */
  const push = (next: VoiceState | undefined) => r.rerender(<VoiceDialog voice={next} actions={actions} onClose={onClose} />);
  return { actions, onClose, push };
}

const tab = (name: 'Geral' | 'Chamar' | 'Som' | 'Câmera' | 'Tela e app') => fireEvent.click(screen.getByRole('tab', { name }));
const checkbox = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const table = () => screen.getByRole('table', { name: 'Motores de voz' });
const row = (label: string) => within(table()).getByText(label).closest('tr')!;

describe('formatBytes', () => {
  it('formats sizes in PT-BR', () => {
    expect(formatBytes(8_194_445)).toBe('8,2 MB');
    expect(formatBytes(487_601_967)).toBe('487,6 MB');
    expect(formatBytes(1_533_763_059)).toBe('1,53 GB');
    expect(formatBytes(4_855)).toBe('4,9 kB');
    expect(formatBytes(0)).toBe('0,0 kB');
  });
});

describe('VoiceDialog (spec §2/§6)', () => {
  it('Som with the voice off: "Ouvir" is disabled and says why', () => {
    setup(voice({ enabled: false }));
    tab('Som');
    expect(screen.getByText('Ligue a voz para ouvir.')).toBeTruthy();
  });

  it('five tabs under the title; the state stays above them and each tab has its own scrolling panel', () => {
    setup();
    const dialog = screen.getByRole('dialog');
    expect(within(screen.getByRole('tablist')).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Geral', 'Chamar', 'Som']);
    const panel = screen.getByRole('tabpanel');
    expect(panel.classList.contains('jvt-panel')).toBe(true);
    expect(panel.contains(dialog.querySelector('.jdlg-title'))).toBe(false);
    expect(panel.contains(screen.getByText(/aguardando “Jarbas”/))).toBe(false);
    expect(panel.contains(checkbox('Voz ligada'))).toBe(true);
  });

  it('keyboard: the arrows, Home and End move between the tabs, and hidden tabs offer no control', () => {
    setup();
    const list = screen.getByRole('tablist');
    const selected = () => within(list).getByRole('tab', { selected: true }).textContent;
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(selected()).toBe('Chamar');
    expect(document.activeElement?.textContent).toBe('Chamar');
    expect(screen.queryByRole('checkbox', { name: 'Voz ligada' })).toBeNull();
    fireEvent.keyDown(list, { key: 'End' });
    expect(selected()).toBe('Som');
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(selected()).toBe('Geral');
    fireEvent.keyDown(list, { key: 'ArrowLeft' });
    fireEvent.keyDown(list, { key: 'Home' });
    expect(selected()).toBe('Geral');
  });

  it('the state line is grey when the voice is off or unusable, green only when it is on', () => {
    const { push } = setup();
    const status = () => screen.getByText(/^Estado:/);
    expect(status().classList.contains('is-off')).toBe(false);
    push(voice({ enabled: false, phase: 'off', mic: 'off' }));
    expect(status().classList.contains('is-off')).toBe(true);
    push(voice({ engines: { whisper: 'missing', piper: 'missing', wake: 'missing' } }));
    expect(status().classList.contains('is-off')).toBe(true);
  });

  it('missing engines: one "Baixar os motores" beside the warning, which opens the assistant; ready engines: no button', () => {
    const onOpenSetup = vi.fn();
    const actions: VoiceActions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn() };
    const r = render(<VoiceDialog voice={voice({ engines: { whisper: 'missing', piper: 'missing', wake: 'missing' } })} actions={actions} onClose={vi.fn()} onOpenSetup={onOpenSetup} />);
    expect(screen.getByText('Faltam motores')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Baixar os motores' }));
    expect(onOpenSetup).toHaveBeenCalledTimes(1);
    expect(actions.download).not.toHaveBeenCalled();
    r.rerender(<VoiceDialog voice={voice()} actions={actions} onClose={vi.fn()} onOpenSetup={onOpenSetup} />);
    expect(screen.getByText('Motores: prontos')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Baixar os motores' })).toBeNull();
  });

  it('"Avançado" with the engine table is closed, and opens by itself during a download or an error', () => {
    const idle = voice({ items: voice().items.filter((i) => i.state === 'ready' || i.state === 'missing') });
    const { push } = setup(idle);
    const details = () => table().closest('details')!;
    expect(details().open).toBe(false);
    push(voice());
    expect(details().open).toBe(true);
  });

  it('opens on the Câmera tab when the camera indicator asked for it, once', () => {
    const actions: VoiceActions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn(), setVision: vi.fn() };
    requestCameraTab();
    render(<VoiceDialog voice={voice()} actions={actions} onClose={() => {}} />);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('Câmera');
    expect(screen.getByRole('checkbox', { name: 'Ligar câmera' })).toBeTruthy();
    cleanup();
    render(<VoiceDialog voice={voice()} actions={actions} onClose={() => {}} />);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('Geral');
  });

  it('renders every control from the state', () => {
    setup();
    expect(checkbox('Voz ligada').checked).toBe(true);
    expect(checkbox('Mudo (corta o microfone)').checked).toBe(false);
    tab('Chamar');
    expect(checkbox('Palavra “Jarbas”').checked).toBe(true);
    expect(checkbox('Duas palmas').checked).toBe(true);
    tab('Som');
    expect(checkbox('Falar respostas do teclado').checked).toBe(true);
    tab('Chamar');
    expect((screen.getByRole('slider', { name: 'Sensibilidade da palavra' }) as HTMLInputElement).value).toBe('0.5');
    expect((screen.getByRole('slider', { name: 'Sensibilidade das palmas' }) as HTMLInputElement).value).toBe('0.5');
    tab('Geral');
    expect((screen.getByRole('combobox', { name: 'Microfone' }) as HTMLSelectElement).value).toBe('');
    expect((screen.getByRole('combobox', { name: 'Saída de áudio' }) as HTMLSelectElement).value).toBe('');
    expect(screen.getByRole('option', { name: 'Microfone USB' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Fones' })).toBeTruthy();
    expect((screen.getByRole('combobox', { name: 'Modelo do Whisper' }) as HTMLSelectElement).value).toBe('small');
    expect(screen.getByText('small: padrão; medium: melhor, mais lento')).toBeTruthy();
    tab('Som');
    expect((screen.getByRole('combobox', { name: 'Voz do Jarbas' }) as HTMLSelectElement).value).toBe('pt_BR-faber-medium');
    tab('Geral');
    expect(screen.getByRole('button', { name: 'Reiniciar motores' })).toBeTruthy();
    expect(screen.getByText(/aguardando “Jarbas” ou duas palmas/)).toBeTruthy();
  });

  it('the controls show what voice_state says, never an optimistic value', () => {
    const { actions } = setup();
    fireEvent.click(checkbox('Voz ligada'));
    expect(actions.set).toHaveBeenLastCalledWith({ enabled: false });
    expect(checkbox('Voz ligada').checked).toBe(true);
  });

  it('on/off and mute: one voice_set each, only the changed key', () => {
    const { actions, push } = setup();
    fireEvent.click(checkbox('Voz ligada'));
    expect(actions.set).toHaveBeenLastCalledWith({ enabled: false });
    push(voice({ enabled: false }));
    fireEvent.click(checkbox('Mudo (corta o microfone)'));
    expect(actions.set).toHaveBeenLastCalledWith({ muted: true });
    expect(actions.set).toHaveBeenCalledTimes(2);
  });

  it('word and claps, with their sensitivities', () => {
    const { actions, push } = setup();
    tab('Chamar');
    fireEvent.click(checkbox('Palavra “Jarbas”'));
    expect(actions.set).toHaveBeenLastCalledWith({ settings: { wakeWord: false } });
    push(voice());
    fireEvent.click(checkbox('Duas palmas'));
    expect(actions.set).toHaveBeenLastCalledWith({ settings: { claps: false } });
    push(voice());
    const wake = screen.getByRole('slider', { name: 'Sensibilidade da palavra' });
    fireEvent.change(wake, { target: { value: '0.8' } });
    fireEvent.pointerUp(wake);
    expect(actions.set).toHaveBeenLastCalledWith({ settings: { wakeSensitivity: 0.8 } });
    push(voice());
    const claps = screen.getByRole('slider', { name: 'Sensibilidade das palmas' });
    fireEvent.change(claps, { target: { value: '0.3' } });
    fireEvent.blur(claps);
    expect(actions.set).toHaveBeenLastCalledWith({ settings: { clapSensitivity: 0.3 } });
    expect(actions.set).toHaveBeenCalledTimes(4);
  });

  it('a slider drag sends once, on release, with the last value (not on every input)', () => {
    const { actions, push } = setup();
    tab('Chamar');
    const claps = screen.getByRole('slider', { name: 'Sensibilidade das palmas' }) as HTMLInputElement;
    fireEvent.pointerDown(claps);
    fireEvent.change(claps, { target: { value: '0.6' } });
    fireEvent.change(claps, { target: { value: '0.7' } });
    fireEvent.change(claps, { target: { value: '0.85' } });
    expect(actions.set).not.toHaveBeenCalled();
    expect(claps.disabled).toBe(false);
    expect(claps.value).toBe('0.85');
    fireEvent.pointerUp(claps);
    expect(actions.set).toHaveBeenCalledTimes(1);
    expect(actions.set).toHaveBeenCalledWith({ settings: { clapSensitivity: 0.85 } });
    // not optimistic: until main answers, the state's value
    expect(claps.value).toBe('0.5');
    push(voice({ settings: { ...DEFAULT_VOICE_SETTINGS, clapSensitivity: 0.85 } }));
    expect(claps.value).toBe('0.85');
    // releasing without a change sends nothing
    fireEvent.pointerUp(claps);
    expect(actions.set).toHaveBeenCalledTimes(1);
  });

  it('an unrelated voice_state mid-drag keeps the draft; the release still sends it once', () => {
    const { actions, push } = setup();
    tab('Chamar');
    const claps = screen.getByRole('slider', { name: 'Sensibilidade das palmas' }) as HTMLInputElement;
    fireEvent.pointerDown(claps);
    fireEvent.change(claps, { target: { value: '0.8' } });
    // download progress / phase change while dragging
    push(voice({ phase: 'listening', mic: 'listening' }));
    expect(claps.value).toBe('0.8');
    fireEvent.pointerUp(claps);
    expect(actions.set).toHaveBeenCalledTimes(1);
    expect(actions.set).toHaveBeenCalledWith({ settings: { clapSensitivity: 0.8 } });
  });

  it('a cancelled pointer (or lost capture) also releases the slider', () => {
    const { actions, push } = setup();
    tab('Chamar');
    const claps = screen.getByRole('slider', { name: 'Sensibilidade das palmas' }) as HTMLInputElement;
    fireEvent.change(claps, { target: { value: '0.3' } });
    fireEvent.pointerCancel(claps);
    expect(actions.set).toHaveBeenLastCalledWith({ settings: { clapSensitivity: 0.3 } });
    push(voice());
    fireEvent.change(claps, { target: { value: '0.9' } });
    fireEvent.lostPointerCapture(claps);
    expect(actions.set).toHaveBeenLastCalledWith({ settings: { clapSensitivity: 0.9 } });
    expect(actions.set).toHaveBeenCalledTimes(2);
  });

  it('keyboard: three ArrowRight steps and the key release send one voice_set', () => {
    const { actions } = setup();
    tab('Chamar');
    const wake = screen.getByRole('slider', { name: 'Sensibilidade da palavra' }) as HTMLInputElement;
    wake.focus();
    for (const value of ['0.55', '0.6', '0.65']) {
      fireEvent.keyDown(wake, { key: 'ArrowRight' });
      fireEvent.change(wake, { target: { value } });
    }
    expect(actions.set).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(wake);
    fireEvent.keyUp(wake, { key: 'ArrowRight' });
    expect(actions.set).toHaveBeenCalledTimes(1);
    expect(actions.set).toHaveBeenCalledWith({ settings: { wakeSensitivity: 0.65 } });
  });

  it('the word slider starts at 0,5 (its lower half did nothing) with a label of the two ends; the claps keep 0…1', () => {
    const { actions } = setup(voice({ settings: { ...DEFAULT_VOICE_SETTINGS, wakeSensitivity: 0.2 } }));
    tab('Chamar');
    const wake = screen.getByRole('slider', { name: 'Sensibilidade da palavra' }) as HTMLInputElement;
    expect(wake.min).toBe('0.5');
    expect(wake.max).toBe('1');
    // an older stored value below 0,5 (same threshold as 0,5) shows at the start of the slider
    expect(wake.value).toBe('0.5');
    expect(WAKE_SENSITIVITY_HINT).toBe('Mais sensível ouve melhor, mas pode disparar sozinho.');
    expect(screen.getAllByText('menos sensível')).toHaveLength(2);
    expect(wake.parentElement!.querySelector('output')!.textContent).toBe('0,50');
    expect(document.getElementById(wake.getAttribute('aria-describedby')!)!.textContent).toBe(WAKE_SENSITIVITY_HINT);
    // releasing without a change sends nothing; a value under the minimum is never sent
    fireEvent.pointerUp(wake);
    fireEvent.change(wake, { target: { value: '0.3' } });
    fireEvent.pointerUp(wake);
    expect(actions.set).not.toHaveBeenCalled();
    const claps = screen.getByRole('slider', { name: 'Sensibilidade das palmas' }) as HTMLInputElement;
    expect(claps.min).toBe('0');
  });

  it('the focus goes back to the control that sent the change when the dialog is free again', () => {
    const { push } = setup();
    tab('Chamar');
    const claps = checkbox('Duas palmas');
    claps.focus();
    fireEvent.click(claps);
    // the disabled control lost the focus to the dialog panel
    screen.getByRole('dialog').focus();
    push(voice({ settings: { ...DEFAULT_VOICE_SETTINGS, claps: false } }));
    expect(document.activeElement).toBe(claps);
  });

  it('Esc is blocked while busy and closes after main answers', () => {
    const { onClose, push } = setup();
    tab('Chamar');
    fireEvent.click(checkbox('Duas palmas'));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    push(voice());
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('phase error with nothing to name: the generic "falha na voz"', () => {
    setup(voice({ phase: 'error' }));
    expect(screen.getByRole('alert').textContent).toBe('falha na voz');
  });

  it('while main still checks the files: "verificando…" on every item, no Baixar, not "indisponível"; after it the real states return', () => {
    const missing = voice({ checking: true, engines: { whisper: 'missing', piper: 'missing', wake: 'missing' }, items: voice().items.map((i) => ({ ...i, state: 'missing' as const })) });
    const t = setup(missing);
    expect(within(table()).getAllByText(ITEM_CHECKING_LABEL)).toHaveLength(5);
    expect(screen.queryByText('faltando')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Baixar / })).toBeNull();
    expect(screen.queryByText(UNAVAILABLE_LABEL)).toBeNull();
    expect(screen.getByText(VOICE_CHECKING_LABEL)).toBeTruthy();
    t.push(voice({ engines: { whisper: 'missing', piper: 'missing', wake: 'missing' } }));
    expect(screen.getAllByRole('button', { name: /^Baixar / }).length).toBeGreaterThan(0);
    expect(screen.queryByText(ITEM_CHECKING_LABEL)).toBeNull();
  });

  it('the word is disabled until its model is installed', () => {
    setup(voice({ engines: { whisper: 'ready', piper: 'ready', wake: 'missing' } }));
    tab('Chamar');
    expect(checkbox('Palavra “Jarbas”').disabled).toBe(true);
    expect((screen.getByRole('slider', { name: 'Sensibilidade da palavra' }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText('modelo da palavra ainda não instalado')).toBeTruthy();
  });

  it('devices, model, voice and "falar respostas do teclado"', () => {
    const { actions, push } = setup();
    const step = (fn: () => void, expected: unknown) => {
      fn();
      expect(actions.set).toHaveBeenLastCalledWith(expected);
      push(voice());
    };
    step(() => fireEvent.change(screen.getByRole('combobox', { name: 'Microfone' }), { target: { value: 'mic-1' } }), { settings: { inputDeviceId: 'mic-1' } });
    push(voice({ settings: { ...DEFAULT_VOICE_SETTINGS, inputDeviceId: 'mic-1' } }));
    step(() => fireEvent.change(screen.getByRole('combobox', { name: 'Microfone' }), { target: { value: '' } }), { settings: { inputDeviceId: null } });
    step(() => fireEvent.change(screen.getByRole('combobox', { name: 'Saída de áudio' }), { target: { value: 'out-1' } }), { settings: { outputDeviceId: 'out-1' } });
    step(() => fireEvent.change(screen.getByRole('combobox', { name: 'Modelo do Whisper' }), { target: { value: 'medium' } }), { settings: { whisperModel: 'medium' } });
    tab('Som');
    step(() => fireEvent.change(screen.getByRole('combobox', { name: 'Voz do Jarbas' }), { target: { value: 'pt_BR-edresson-low' } }), { settings: { voice: 'pt_BR-edresson-low' } });
    step(() => fireEvent.click(checkbox('Falar respostas do teclado')), { settings: { speakTyped: false } });
    // tiny is the provisional pass only: never a choice
    expect(screen.queryByRole('option', { name: /tiny/ })).toBeNull();
  });

  it('speech engine: Piper by default (no Kokoro controls); choosing Kokoro sends only that key', () => {
    const { actions } = setup();
    tab('Som');
    expect((screen.getByRole('combobox', { name: 'Motor de fala' }) as HTMLSelectElement).value).toBe('piper');
    expect(screen.queryByRole('combobox', { name: 'Voz do Kokoro' })).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Motor de fala' }), { target: { value: 'kokoro' } });
    expect(actions.set).toHaveBeenLastCalledWith({ settings: { speech: 'kokoro' } });
  });

  it('Kokoro selected: its voices (Jarbas first), the Piper voice becomes the reserve, a hint to download until it is ready', () => {
    const { actions, push } = setup(voice({ settings: { ...DEFAULT_VOICE_SETTINGS, speech: 'kokoro' }, engines: { whisper: 'ready', piper: 'ready', kokoro: 'missing', wake: 'ready' } }));
    tab('Som');
    const k = screen.getByRole('combobox', { name: 'Voz do Kokoro' }) as HTMLSelectElement;
    expect(k.value).toBe('jarbas');
    expect([...k.options].map((o) => o.value)).toEqual(['jarbas', 'jarbas_grave', 'jarbas_britanico', 'pm_alex', 'pm_santa', 'pf_dora']);
    expect(screen.getByRole('option', { name: 'Jarbas (voz própria, mistura)' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Voz do Piper (reserva)' })).toBeTruthy();
    expect(screen.getByText(/Baixe a voz natural acima/)).toBeTruthy();
    fireEvent.change(k, { target: { value: 'pm_santa' } });
    expect(actions.set).toHaveBeenLastCalledWith({ settings: { kokoroVoice: 'pm_santa' } });
    push(voice({ settings: { ...DEFAULT_VOICE_SETTINGS, speech: 'kokoro', kokoroVoice: 'pm_santa' }, engines: { whisper: 'ready', piper: 'ready', kokoro: 'ready', wake: 'ready' } }));
    expect((screen.getByRole('combobox', { name: 'Voz do Kokoro' }) as HTMLSelectElement).value).toBe('pm_santa');
    expect(screen.getByText(/Kokoro pronto/)).toBeTruthy();
  });

  it('"Ouvir" asks main to preview the current voice (a fixed action, never a text)', () => {
    const actions: VoiceActions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn(), setup: vi.fn() };
    render(<VoiceDialog voice={voice()} actions={actions} onClose={() => {}} />);
    tab('Som');
    fireEvent.click(screen.getByRole('button', { name: 'Ouvir' }));
    expect(actions.setup).toHaveBeenCalledWith({ action: 'preview_voice' });
  });

  it('voice style: a slider sends one voice_set on release, and the preset in use is marked', () => {
    const { actions, push } = setup(voice());
    tab('Som');
    expect(screen.getByRole('button', { name: /^Original/ }).getAttribute('aria-pressed')).toBe('true');
    const pitch = screen.getByRole('slider', { name: 'Tom' });
    fireEvent.change(pitch, { target: { value: '-2' } });
    fireEvent.change(pitch, { target: { value: '-3' } });
    expect(actions.set).not.toHaveBeenCalled();
    fireEvent.pointerUp(pitch);
    expect(actions.set).toHaveBeenCalledTimes(1);
    expect(actions.set).toHaveBeenCalledWith({ settings: { speechPitch: -3 } });
    push(voice({ settings: { ...DEFAULT_VOICE_SETTINGS, speechPitch: -3 } }));
    expect(screen.getByText('Estilo: personalizado')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Original/ }).getAttribute('aria-pressed')).toBe('false');
  });

  it('a Kokoro engine error is shown, in fixed text', () => {
    setup(voice({ phase: 'error', settings: { ...DEFAULT_VOICE_SETTINGS, speech: 'kokoro' }, engines: { whisper: 'ready', piper: 'ready', kokoro: 'error', wake: 'ready' } }));
    expect(screen.getByRole('alert').textContent).toMatch(/o Kokoro falhou; o Piper está falando no lugar/);
  });

  it('a device id that is not in the list is never sent', () => {
    const { actions } = setup();
    const select = screen.getByRole('combobox', { name: 'Microfone' }) as HTMLSelectElement;
    // jsdom keeps the value only if the option exists; force the event with a forged value
    Object.defineProperty(select, 'value', { configurable: true, get: () => 'forged' });
    fireEvent.change(select);
    expect(actions.set).not.toHaveBeenCalled();
  });

  it('busy while a voice_set is in flight: everything disabled until main answers', () => {
    const { actions, push } = setup();
    tab('Chamar');
    fireEvent.click(checkbox('Duas palmas'));
    expect(screen.getByRole('dialog').getAttribute('aria-busy')).toBe('true');
    const disabled = (role: 'checkbox' | 'slider' | 'combobox') => {
      for (const el of screen.getAllByRole(role)) expect((el as HTMLInputElement).disabled).toBe(true);
    };
    disabled('checkbox');
    tab('Som');
    disabled('slider');
    disabled('combobox');
    tab('Geral');
    disabled('checkbox');
    disabled('combobox');
    tab('Chamar');
    disabled('slider');
    tab('Geral');
    for (const el of within(table()).getAllByRole('button')) expect((el as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Reiniciar motores' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(checkbox('Voz ligada'));
    fireEvent.click(within(row('Whisper small (padrão)')).getByRole('button'));
    expect(actions.set).toHaveBeenCalledTimes(1);
    expect(actions.download).not.toHaveBeenCalled();
    push(voice({ settings: { ...DEFAULT_VOICE_SETTINGS, claps: false } }));
    tab('Chamar');
    expect(checkbox('Duas palmas').checked).toBe(false);
    expect(checkbox('Duas palmas').disabled).toBe(false);
    expect(screen.getByRole('dialog').getAttribute('aria-busy')).toBeNull();
  });

  it('busy ends by itself when main never answers (identical states are not re-sent)', () => {
    vi.useFakeTimers();
    setup();
    tab('Chamar');
    fireEvent.click(checkbox('Duas palmas'));
    expect(checkbox('Duas palmas').disabled).toBe(true);
    act(() => vi.advanceTimersByTime(3_999));
    expect(checkbox('Duas palmas').disabled).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(checkbox('Duas palmas').disabled).toBe(false);
  });

  it('a Baixar click main ignored does not keep the button disabled', () => {
    vi.useFakeTimers();
    const { actions } = setup();
    const baixar = () => within(row('Whisper small (padrão)')).getByRole('button') as HTMLButtonElement;
    fireEvent.click(baixar());
    expect(baixar().disabled).toBe(true);
    act(() => vi.advanceTimersByTime(3_999));
    expect(baixar().disabled).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(baixar().disabled).toBe(false);
    expect(actions.download).toHaveBeenCalledTimes(1);
  });

  it('a rejected voice_set shows the sanitized error, capped at 300', () => {
    const actions: VoiceActions = {
      set: vi.fn(() => {
        throw new Error(`recusado\u0007 ${'x'.repeat(500)}`);
      }),
      download: vi.fn(),
      stopSpeaking: vi.fn(),
    };
    render(<VoiceDialog voice={voice()} actions={actions} onClose={() => {}} />);
    tab('Chamar');
    fireEvent.click(checkbox('Duas palmas'));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('recusado');
    expect(alert.textContent).not.toContain('\u0007');
    expect(alert.textContent!.length).toBeLessThanOrEqual(300);
    expect(checkbox('Duas palmas').disabled).toBe(false);
  });

  it('engines: size, state, "Baixar" only for missing or failed items, never automatic', () => {
    const { actions } = setup();
    expect(actions.download).not.toHaveBeenCalled();
    expect(row('whisper-cli (CPU)').textContent).toContain('pronto');
    expect(row('whisper-cli (CPU)').textContent).toContain('8,2 MB');
    expect(within(row('whisper-cli (CPU)')).queryByRole('button')).toBeNull();
    expect(row('Whisper small (padrão)').textContent).toContain('487,6 MB');
    const baixar = within(row('Whisper small (padrão)')).getByRole('button', { name: 'Baixar Whisper small (padrão) (487,6 MB)' });
    expect(baixar.textContent).toBe('Baixar (487,6 MB)');
    fireEvent.click(baixar);
    expect(actions.download).toHaveBeenCalledWith('ggml-small');
    expect(actions.download).toHaveBeenCalledTimes(1);
    expect(row('Whisper medium').textContent).toContain('baixando 42%');
    expect(row('Whisper medium').textContent).toContain('opcional');
    expect(within(row('Whisper medium')).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('42');
    expect(within(row('Whisper medium')).queryByRole('button')).toBeNull();
    fireEvent.click(within(row('Piper (voz do Jarbas)')).getByRole('button', { name: 'Baixar Piper (voz do Jarbas) (22,5 MB)' }));
    expect(actions.download).toHaveBeenLastCalledWith('piper');
    expect(actions.set).not.toHaveBeenCalled();
  });

  it('a second click on Baixar is ignored until main reports the item', () => {
    const { actions, push } = setup();
    const baixar = () => within(row('Whisper small (padrão)')).getByRole('button') as HTMLButtonElement;
    fireEvent.click(baixar());
    expect(baixar().disabled).toBe(true);
    fireEvent.click(baixar());
    expect(actions.download).toHaveBeenCalledTimes(1);
    const items = voice().items.map((i) => (i.id === 'ggml-small' ? { ...i, state: 'downloading' as const, progress: 0.1 } : i));
    push(voice({ items }));
    expect(within(row('Whisper small (padrão)')).queryByRole('button')).toBeNull();
    expect(row('Whisper small (padrão)').textContent).toContain('baixando 10%');
    // it failed: the button is back
    push(voice({ items: items.map((i) => (i.id === 'ggml-small' ? { ...i, state: 'error' as const, progress: undefined } : i)) }));
    expect(baixar().disabled).toBe(false);
  });

  it('unavailable items are greyed and never offered', () => {
    setup();
    const r = row('whisper-cli (CUDA)');
    expect(r.textContent).toContain('indisponível nesta plataforma');
    expect(r.className).toContain('is-unavailable');
    expect(within(r).queryByRole('button')).toBeNull();
  });

  it('download errors: the item code (items[].error) becomes a fixed PT-BR label; main text is never read', () => {
    const withError = (error: VoiceDownloadErrorCode) => voice({ items: voice().items.map((i) => (i.id === 'piper' ? { ...i, error } : i)) });
    setup(withError('hash'));
    expect(screen.getByRole('alert').textContent).toBe('Piper (voz do Jarbas): o arquivo baixado não conferiu com o SHA-256 fixado; baixe de novo');
    cleanup();
    setup(withError('host'));
    expect(screen.getByRole('alert').textContent).toBe('Piper (voz do Jarbas): servidor fora da tabela de motores (recusado)');
    cleanup();
    setup(withError('size'));
    expect(screen.getByRole('alert').textContent).toBe('Piper (voz do Jarbas): tamanho diferente do esperado; baixe de novo');
    cleanup();
    for (const code of VoiceDownloadErrorCode.options) {
      setup(withError(code));
      expect(screen.getByRole('alert').textContent).toMatch(/^Piper \(voz do Jarbas\): \S/);
      cleanup();
    }
    // the old text shape in `detail` is no longer read; free text never shown
    setup(voice({ detail: 'download de Piper (voz do Jarbas) falhou: servidor fora da tabela de motores' }));
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    setup(voice({ detail: 'texto livre qualquer' }));
    expect(screen.queryByText(/texto livre/)).toBeNull();
  });

  it('notices (spec §7): codes as fixed labels — CPU as a hint, a problem in the alert; never `detail`', () => {
    setup(voice({ notice: 'cpu_fallback', detail: 'qualquer' }));
    expect(screen.getByText('transcrição em CPU')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    // the old free-text hint is no longer read
    setup(voice({ detail: 'transcrição em CPU' }));
    expect(screen.queryByText('transcrição em CPU')).toBeNull();
    cleanup();
    setup(voice({ phase: 'error', notice: 'device_lost', detail: 'texto livre' }));
    expect(screen.getByRole('alert').textContent).toBe('dispositivo de áudio removido');
    cleanup();
    setup(voice({ phase: 'error', notice: 'mic_denied' }));
    expect(screen.getByRole('alert').textContent).toBe('microfone negado');
    cleanup();
    setup(voice({ phase: 'error', notice: 'device_gave_up' }));
    expect(screen.getByRole('alert').textContent).toBe('nenhum dispositivo de áudio funcionou; use reiniciar');
  });

  it('controller and engine errors are fixed labels; the restart button sends restart', () => {
    const { actions } = setup(voice({ phase: 'error', lastError: 'transcribe_timeout', engines: { whisper: 'ready', piper: 'error', wake: 'ready' }, detail: 'motor piper parou' }));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('a transcrição demorou demais');
    expect(alert.textContent).toContain('o motor de fala parou');
    expect(alert.textContent).not.toContain('motor piper parou');
    fireEvent.click(screen.getByRole('button', { name: 'Reiniciar motores' }));
    expect(actions.set).toHaveBeenLastCalledWith({ restart: true });
  });

  it('enabling without engines is allowed: the state reads "voz indisponível: baixe os motores"', () => {
    const { actions } = setup(voice({ enabled: true, engines: { whisper: 'missing', piper: 'missing', wake: 'missing' } }));
    expect(screen.getByText('voz indisponível: baixe os motores')).toBeTruthy();
    expect(checkbox('Voz ligada').disabled).toBe(false);
    fireEvent.click(checkbox('Mudo (corta o microfone)'));
    expect(actions.set).toHaveBeenCalledWith({ muted: true });
  });

  it('the first enable shows the privacy note (informational, no extra gate)', () => {
    const { actions } = setup(voice({ enabled: false, phase: 'off', mic: 'off' }));
    expect(screen.queryByText(PRIVACY_TEXT)).toBeNull();
    fireEvent.click(checkbox('Voz ligada'));
    expect(actions.set).toHaveBeenCalledWith({ enabled: true });
    expect(screen.getByRole('note').textContent).toBe(PRIVACY_TEXT);
    expect(PRIVACY_TEXT).toMatch(/memória/);
    expect(PRIVACY_TEXT).toMatch(/nada é gravado/);
    expect(PRIVACY_TEXT).toMatch(/nada sai/);
  });

  it('the Dialogs host renders it from state.voice and closes it on Fechar', () => {
    const store = new Store(() => {});
    const rpc: Rpc = { request: vi.fn(async () => null), pickFolder: vi.fn(async () => undefined), dispose: () => {} };
    const actions: VoiceActions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn() };
    render(<Dialogs store={store} rpc={rpc} geometry={createWindowGeometry()} voice={actions} />);
    act(() => store.dispatch({ type: 'conn', state: 'open' }));
    act(() => store.dispatch({ type: 'voice_state', state: voice() }));
    act(() => store.dispatch({ type: 'ui:open_dialog', kind: 'voice' }));
    expect(screen.getByRole('dialog', { name: 'Voz' })).toBeTruthy();
    tab('Chamar');
    fireEvent.click(checkbox('Duas palmas'));
    expect(actions.set).toHaveBeenCalledWith({ settings: { claps: false } });
    act(() => store.dispatch({ type: 'voice_state', state: voice({ settings: { ...DEFAULT_VOICE_SETTINGS, claps: false } }) }));
    expect(checkbox('Duas palmas').checked).toBe(false);
    expect(checkbox('Duas palmas').disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(store.getState().dialog).toBeUndefined();
  });

  it('Plan 3B.1: "Configurar…" opens the assistant; the wake model line; default/user model (busy until the answer); the wake_user_invalid notice', () => {
    const base: VoiceSetupState = {
      setupDone: true,
      step: 'engines',
      phase: 'idle',
      clips: { count: 0, target: 24, min: 12, items: [] },
      pending: false,
      envReady: true,
      retrainAvailable: true,
      recordReady: true,
      modelKind: 'user',
      savedUserModel: false,
      meterOn: false,
      checks: { clap: false, word: false },
    };
    const actions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn(), setup: vi.fn() };
    const onOpenSetup = vi.fn();
    const r = render(<VoiceDialog voice={voice({ setup: base })} actions={actions} onClose={vi.fn()} onOpenSetup={onOpenSetup} />);
    // the assistant itself tells main it is open when it mounts: Configurar… only switches the dialog
    fireEvent.click(screen.getByRole('button', { name: 'Configurar…' }));
    expect(onOpenSetup).toHaveBeenCalledTimes(1);
    expect(actions.setup).not.toHaveBeenCalled();
    tab('Chamar');
    expect(screen.getByText('Modelo da palavra: treinado com a sua voz')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Usar o modelo da minha voz' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Voltar ao modelo padrão' }));
    expect(actions.setup).toHaveBeenLastCalledWith({ action: 'use_default_model' });
    expect((screen.getByRole('button', { name: 'Voltar ao modelo padrão' }) as HTMLButtonElement).disabled).toBe(true);
    expect(actions.setup).toHaveBeenCalledTimes(1);
    r.rerender(
      <VoiceDialog voice={voice({ setup: { ...base, modelKind: 'repo', savedUserModel: true } })} actions={actions} onClose={vi.fn()} onOpenSetup={onOpenSetup} />,
    );
    expect(screen.getByText('Modelo da palavra: padrão (vozes sintéticas)')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Voltar ao modelo padrão' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Usar o modelo da minha voz' }));
    expect(actions.setup).toHaveBeenLastCalledWith({ action: 'use_user_model' });
    cleanup();
    render(<VoiceDialog voice={voice({ setup: { ...base, modelKind: 'repo' } })} actions={actions} onClose={vi.fn()} onOpenSetup={onOpenSetup} />);
    expect(screen.queryByRole('button', { name: 'Usar o modelo da minha voz' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Voltar ao modelo padrão' })).toBeNull();
    cleanup();
    render(<VoiceDialog voice={voice({ notice: 'wake_user_invalid', setup: { ...base, modelKind: 'repo' } })} actions={actions} onClose={vi.fn()} />);
    expect(screen.getByRole('alert').textContent).toContain('o modelo da sua voz não conferiu: usando o modelo padrão');
    expect((screen.getByRole('button', { name: 'Configurar…' }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    // a host without the assistant: no model line
    render(<VoiceDialog voice={voice()} actions={actions} onClose={vi.fn()} onOpenSetup={onOpenSetup} />);
    expect(screen.queryByText(/Modelo da palavra:/)).toBeNull();
  });

  it('Plan 3B.1: through Dialogs, "Configurar…" swaps the Voz dialog for the assistant, which sends open on mount and close on unmount', () => {
    const store = new Store(() => {});
    const rpc: Rpc = { request: vi.fn(async () => null), pickFolder: vi.fn(async () => undefined), dispose: () => {} };
    const actions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn(), setup: vi.fn() };
    render(<Dialogs store={store} rpc={rpc} geometry={createWindowGeometry()} voice={actions} />);
    act(() => store.dispatch({ type: 'conn', state: 'open' }));
    act(() => store.dispatch({ type: 'ui:open_dialog', kind: 'voice' }));
    const setupDone: VoiceSetupState = {
      setupDone: true,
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
    };
    act(() => store.dispatch({ type: 'voice_state', state: voice({ setup: setupDone }) }));
    fireEvent.click(screen.getByRole('button', { name: 'Configurar…' }));
    expect(screen.getByRole('dialog', { name: 'Configurar a voz' })).toBeTruthy();
    expect(actions.setup.mock.calls).toEqual([[{ action: 'open', step: 'engines' }]]);
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(store.getState().dialog).toBeUndefined();
    expect(actions.setup.mock.calls).toEqual([[{ action: 'open', step: 'engines' }], [{ action: 'close' }]]);
  });

  it('PRIVACY_TEXT names the only clips written to disk (the assistant’s, in ~/jarbas-wakeword-recordings)', () => {
    expect(PRIVACY_TEXT).toMatch(/jarbas-wakeword-recordings/);
  });

  it('before main reports anything, or with a malformed state: the "indisponível" view, no controls', () => {
    const { onClose } = setup(undefined);
    expect(screen.getByText(/Voz indisponível/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Fechar' }));
    expect(onClose).toHaveBeenCalled();
    cleanup();
    for (const bad of [{}, { ...voice(), items: 'x' }, { ...voice(), settings: null }, { ...voice(), engines: { whisper: 'nope' } }, null, 42]) {
      setup(bad as unknown as VoiceState);
      expect(screen.getByText(/Voz indisponível/)).toBeTruthy();
      expect(screen.queryByRole('checkbox')).toBeNull();
      cleanup();
    }
  });
});

describe('VoiceDialog "Modo de uso" (Plan 3E)', () => {
  /** A fake Appearance store: `push` is main's `appearance` message. */
  function fakeAppearance(mode: AppearanceMode) {
    let state: { mode: AppearanceMode; closeToTray: boolean; pcEngine: 'jarbas' | 'windows-mcp'; effects3d: Effects3D; islandOnMinimize: boolean } = { mode, closeToTray: true, pcEngine: 'jarbas', effects3d: 'ligado', islandOnMinimize: true };
    const subs = new Set<() => void>();
    const appearance: Appearance = {
      getState: () => state,
      subscribe: (cb) => {
        subs.add(cb);
        return () => subs.delete(cb);
      },
      setMode: vi.fn(),
      setCloseToTray: vi.fn(),
      setPcEngine: vi.fn(),
      setEffects3d: vi.fn(),
      setIslandOnMinimize: vi.fn(),
    };
    const push = (next: AppearanceMode) =>
      act(() => {
        state = { mode: next, closeToTray: true, pcEngine: state.pcEngine, effects3d: state.effects3d, islandOnMinimize: state.islandOnMinimize };
        for (const cb of subs) cb();
      });
    return { appearance, push };
  }

  function setupMode(mode: AppearanceMode) {
    const { appearance, push: pushMode } = fakeAppearance(mode);
    const actions: VoiceActions = { set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn() };
    const r = render(<VoiceDialog voice={voice()} actions={actions} onClose={vi.fn()} appearance={appearance} />);
    const pushVoice = (next: VoiceState) => r.rerender(<VoiceDialog voice={next} actions={actions} onClose={vi.fn()} appearance={appearance} />);
    tab('Tela e app');
    return { appearance, pushMode, pushVoice };
  }

  const radio = (name: RegExp) => screen.getByRole('radio', { name }) as HTMLInputElement;

  it('"Minimizar recolhe para a ilha" is on by default and asks main (island_on_minimize_set) on a click', () => {
    const { appearance } = setupMode('canvas');
    const box = screen.getByRole('checkbox', { name: 'Minimizar recolhe para a ilha' }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    expect(appearance.setIslandOnMinimize).toHaveBeenCalledWith(false);
  });

  it('"Motor experimental (Windows-MCP)" is off by default, says what it needs, and asks main (pc_engine_set) on a click', () => {
    const { appearance } = setupMode('canvas');
    const box = screen.getByRole('checkbox', { name: 'Motor experimental (Windows-MCP)' }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByText(/precisa de uv e Python 3\.14 e baixa o pacote no primeiro uso/i)).toBeTruthy();
    fireEvent.click(box);
    expect(appearance.setPcEngine).toHaveBeenCalledWith('windows-mcp');
    expect(box.checked).toBe(false); // never optimistic: only main's message moves it
  });

  it('"Efeitos 3D" shows the saved value (ligado by default), asks main (effects3d_set) on a change and never moves by itself', () => {
    const { appearance } = setupMode('canvas');
    const sel = screen.getByLabelText('Efeitos 3D') as HTMLSelectElement;
    expect(sel.value).toBe('ligado');
    expect([...sel.options].map((o) => o.value)).toEqual(['ligado', 'leve', 'desligado']);
    fireEvent.change(sel, { target: { value: 'desligado' } });
    expect(appearance.setEffects3d).toHaveBeenCalledWith('desligado');
    expect(sel.value).toBe('ligado'); // never optimistic: only main's message moves it
  });

  it("createAppearance keeps effects3d from main's message (an older message without it keeps the last value) and sends effects3d_set", async () => {
    const { createAppearance } = await import('../../src/renderer/appearance/appearance');
    let cb: (m: unknown) => void = () => {};
    const send = vi.fn();
    const a = createAppearance({ send, on: (c: (m: unknown) => void) => ((cb = c), () => {}) } as never);
    expect(a.getState().effects3d).toBe('ligado');
    cb({ type: 'appearance', mode: 'canvas', effects3d: 'leve' });
    expect(a.getState().effects3d).toBe('leve');
    cb({ type: 'appearance', mode: 'canvas' });
    expect(a.getState().effects3d).toBe('leve');
    a.setEffects3d('desligado');
    expect(send).toHaveBeenCalledWith({ type: 'effects3d_set', mode: 'desligado' });
  });

  it('"Fechar a janela mantém o Jarbas rodando" is checked by default and asks main (close_to_tray_set) on a click; main\'s message moves it', () => {
    const { appearance } = setupMode('canvas');
    const box = screen.getByRole('checkbox', { name: 'Fechar a janela mantém o Jarbas rodando' }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    expect(appearance.setCloseToTray).toHaveBeenCalledWith(false);
  });

  it('createAppearance follows main: closeToTray stays on until an appearance message says otherwise, and the setter sends close_to_tray_set', async () => {
    const { createAppearance } = await import('../../src/renderer/appearance/appearance');
    let cb: (m: unknown) => void = () => {};
    const send = vi.fn();
    const a = createAppearance({ send, on: (c: (m: unknown) => void) => ((cb = c), () => {}) } as never);
    expect(a.getState()).toEqual({ mode: 'canvas', closeToTray: true, pcEngine: 'jarbas', effects3d: 'ligado', islandOnMinimize: true });
    cb({ type: 'appearance', mode: 'system', closeToTray: false });
    expect(a.getState()).toEqual({ mode: 'system', closeToTray: false, pcEngine: 'jarbas', effects3d: 'ligado', islandOnMinimize: true });
    // an older message without the field keeps the last known value
    cb({ type: 'appearance', mode: 'canvas' });
    expect(a.getState()).toEqual({ mode: 'canvas', closeToTray: false, pcEngine: 'jarbas', effects3d: 'ligado', islandOnMinimize: true });
    cb({ type: 'appearance', mode: 'canvas', pcEngine: 'windows-mcp' });
    expect(a.getState().pcEngine).toBe('windows-mcp');
    a.setPcEngine('jarbas');
    expect(send).toHaveBeenCalledWith({ type: 'pc_engine_set', engine: 'jarbas' });
    a.setCloseToTray(true);
    expect(send).toHaveBeenCalledWith({ type: 'close_to_tray_set', on: true });
  });

  it('the saved mode is checked; main’s appearance message moves the check', () => {
    const { pushMode } = setupMode('canvas');
    expect(screen.getByRole('group', { name: 'Modo de uso' })).toBeTruthy();
    expect(radio(/^Modo canvas/).checked).toBe(true);
    expect(radio(/^Modo sistema/).checked).toBe(false);
    pushMode('system');
    expect(radio(/^Modo canvas/).checked).toBe(false);
    expect(radio(/^Modo sistema/).checked).toBe(true);
  });

  it('clicking "Modo sistema" sends setMode("system") and shows the saved value until main answers', () => {
    const { appearance, pushMode } = setupMode('canvas');
    fireEvent.click(radio(/^Modo sistema/));
    expect(appearance.setMode).toHaveBeenCalledTimes(1);
    expect(appearance.setMode).toHaveBeenLastCalledWith('system');
    expect(radio(/^Modo canvas/).checked).toBe(true);
    pushMode('system');
    expect(radio(/^Modo sistema/).checked).toBe(true);
  });

  it('both radios are disabled while a voice_set is in flight and free again after main answers', () => {
    const { appearance, pushVoice } = setupMode('canvas');
    // the radios are disabled through their <fieldset disabled> (the input's own `disabled` property stays false)
    const disabled = (name: RegExp) => radio(name).matches(':disabled');
    expect(disabled(/^Modo canvas/)).toBe(false);
    tab('Chamar');
    fireEvent.click(checkbox('Duas palmas'));
    tab('Tela e app');
    expect(screen.getByRole('group', { name: 'Modo de uso' }).hasAttribute('disabled')).toBe(true);
    expect(disabled(/^Modo canvas/)).toBe(true);
    expect(disabled(/^Modo sistema/)).toBe(true);
    pushVoice(voice({ settings: { ...DEFAULT_VOICE_SETTINGS, claps: false } }));
    expect(screen.getByRole('group', { name: 'Modo de uso' }).hasAttribute('disabled')).toBe(false);
    expect(disabled(/^Modo canvas/)).toBe(false);
    expect(disabled(/^Modo sistema/)).toBe(false);
    fireEvent.click(radio(/^Modo sistema/));
    expect(appearance.setMode).toHaveBeenLastCalledWith('system');
  });

  it('without an appearance store there are no radios', () => {
    setup();
    expect(screen.queryByRole('radio')).toBeNull();
  });
});

describe('VoiceDialog: "Reconhecimento de fala"', () => {
  const fastItems = (state: 'missing' | 'ready') => [
    { id: 'tinyasr-model', engine: 'tinyasr' as const, label: 'TinyASR (modelo)', bytes: 32_201_841, state, optional: true },
    { id: 'tinyasr-vad', engine: 'tinyasr' as const, label: 'TinyASR (detector de fala)', bytes: 1_936_861, state, optional: true },
  ];
  const withFast = (state: 'missing' | 'ready', over: Partial<VoiceState> = {}) => voice({ items: [...voice().items, ...fastItems(state)], ...over });
  const radio = (name: RegExp) => screen.getByRole('radio', { name }) as HTMLInputElement;

  it('settings without the choice read as "Preciso"; downloaded, "Rápido" is one click', () => {
    const { actions } = setup(withFast('ready'));
    expect(radio(/Preciso \(Whisper\)/).checked).toBe(true);
    expect(screen.queryByRole('button', { name: /Baixar o Rápido/ })).toBeNull();
    fireEvent.click(radio(/Rápido \(TinyASR\)/));
    expect(actions.set).toHaveBeenCalledWith({ settings: { sttEngine: 'tinyasr' } });
  });

  it('not downloaded: "Rápido" is off until the click downloads its files', () => {
    const { actions } = setup(withFast('missing'));
    expect(radio(/Rápido \(TinyASR\)/).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Baixar o Rápido (34,1 MB)' }));
    expect(actions.download).toHaveBeenCalledTimes(2);
    expect(actions.download).toHaveBeenCalledWith('tinyasr-model');
    expect(actions.download).toHaveBeenCalledWith('tinyasr-vad');
    expect(actions.set).not.toHaveBeenCalled();
  });

  it('with "Rápido" selected the radio stays usable to go back', () => {
    const { actions } = setup(withFast('ready', { settings: { ...DEFAULT_VOICE_SETTINGS, sttEngine: 'tinyasr' } }));
    expect(radio(/Rápido \(TinyASR\)/).checked).toBe(true);
    fireEvent.click(radio(/Preciso \(Whisper\)/));
    expect(actions.set).toHaveBeenCalledWith({ settings: { sttEngine: 'whisper' } });
  });

  it('a platform without the fast engine shows no choice', () => {
    setup();
    expect(screen.queryByRole('radio', { name: /TinyASR/ })).toBeNull();
  });
});
