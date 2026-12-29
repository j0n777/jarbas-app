// @vitest-environment jsdom
import { DEFAULT_VOICE_SETTINGS, type VoiceSetupState, type VoiceState } from '@jarbas/protocol';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FirstRunDialog } from '../../src/renderer/dialogs/FirstRun';
import { FirstRunVoice, WORD_NOT_HEARD_LINE, WORD_PATIENCE_MS } from '../../src/renderer/dialogs/FirstRunVoice';
import type { ExternalActions } from '../../src/renderer/external/actions';
import type { OnboardingActions } from '../../src/renderer/first-run/actions';
import { DONE_VOICE_PROMPT, doneLines } from '../../src/renderer/first-run/model';
import { initialState } from '../../src/renderer/state/reducers';
import type { VoiceActions } from '../../src/renderer/voice/actions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const setupState = (over: Partial<VoiceSetupState> = {}): VoiceSetupState => ({
  setupDone: true,
  step: 'mic',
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
const item = (id: string, state: 'ready' | 'missing' | 'downloading', bytes = 1_000_000, progress?: number) => ({
  id,
  engine: id.startsWith('voice') ? ('piper' as const) : ('whisper' as const),
  label: id,
  bytes,
  state,
  optional: false,
  ...(progress !== undefined ? { progress } : {}),
});
const PACK_IDS = ['whisper-cpu', 'ggml-tiny', 'ggml-small', 'piper', 'voice-faber', 'voice-faber-config'];
const allItems = (state: 'ready' | 'missing') => [...PACK_IDS.map((id) => item(id, state)), item('voice-edresson', 'missing'), item('voice-edresson-config', 'missing')];
const readyVoice = (over: Partial<VoiceState> = {}, setup: Partial<VoiceSetupState> = {}): VoiceState => ({
  phase: 'sleeping',
  mic: 'watching',
  enabled: true,
  muted: false,
  engines: { whisper: 'ready', piper: 'ready', wake: 'ready' },
  settings: DEFAULT_VOICE_SETTINGS,
  items: allItems('ready'),
  devices: { inputs: [{ id: 'mic-1', label: 'Microfone USB' }], outputs: [] },
  setup: setupState(setup),
  ...over,
});
const absentVoice = (over: Partial<VoiceState> = {}): VoiceState => ({
  ...readyVoice(),
  enabled: false,
  mic: 'off',
  engines: { whisper: 'missing', piper: 'missing', wake: 'ready' },
  items: allItems('missing'),
  ...over,
});
const actionsOf = () => ({ set: vi.fn(), download: vi.fn(), stopSpeaking: vi.fn(), setup: vi.fn() }) satisfies VoiceActions;
const setupCalls = (a: ReturnType<typeof actionsOf>) => a.setup.mock.calls.map((c) => c[0] as { action: string });
const click = (el: HTMLElement) => fireEvent.click(el, { detail: 1 });
const btn = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
function mount(v: VoiceState | undefined, a = actionsOf(), onImprove = vi.fn()) {
  const r = render(<FirstRunVoice voiceState={v} actions={a} onImprove={onImprove} trustedOnly={false} />);
  return { a, onImprove, r, push: (n: VoiceState) => r.rerender(<FirstRunVoice voiceState={n} actions={a} onImprove={onImprove} trustedOnly={false} />) };
}

describe('FirstRunVoice (tutorial step 5)', () => {
  it('engines absent: one recommended pack button with its size; nothing is downloaded or turned on without the click', () => {
    const t = mount(absentVoice());
    expect(setupCalls(t.a)).toEqual([{ action: 'open', step: 'mic' }]);
    expect(t.a.download).not.toHaveBeenCalled();
    expect(t.a.set).not.toHaveBeenCalled();
    expect(screen.getAllByRole('button', { name: /Baixar/ })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Testar microfone' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ouvir' })).toBeNull();
    click(btn('Baixar o pacote recomendado (Padrão, 6,0 MB)'));
    expect(t.a.set).toHaveBeenCalledWith({ enabled: true });
    expect(t.a.download.mock.calls.map((c) => c[0])).toEqual(PACK_IDS);
  });

  it('a download in progress shows its progress instead of the button', () => {
    const items = PACK_IDS.map((id) => (id === 'piper' ? item(id, 'downloading', 1_000_000, 0.5) : item(id, 'missing')));
    mount(absentVoice({ items }));
    expect(screen.queryByRole('button', { name: /Baixar/ })).toBeNull();
    expect((screen.getByLabelText('Progresso do download') as HTMLProgressElement).value).toBe(8);
  });

  it('engines ready but the voice off: only "Ligar a voz" (a click turns it on)', () => {
    const t = mount(readyVoice({ enabled: false, mic: 'off' }));
    expect(screen.queryByRole('button', { name: 'Testar microfone' })).toBeNull();
    expect(t.a.set).not.toHaveBeenCalled();
    click(btn('Ligar a voz'));
    expect(t.a.set).toHaveBeenCalledWith({ enabled: true });
  });

  it('voice on: microphone test, "Ouvir" (a fixed code, never a text) and the word check', () => {
    const t = mount(readyVoice());
    click(btn('Testar microfone'));
    expect(setupCalls(t.a)).toEqual([{ action: 'open', step: 'mic' }, { action: 'meter', on: true }]);
    t.push(readyVoice({}, { meterOn: true, meter: { db: -30 } }));
    expect(screen.getByRole('meter')).toBeTruthy();
    click(btn('Ouvir'));
    expect(setupCalls(t.a).at(-1)).toEqual({ action: 'preview_voice' });
    expect(screen.getByText('Diga “Jarbas”: aguardando…')).toBeTruthy();
    t.push(readyVoice({}, { meterOn: true, checks: { clap: false, word: true } }));
    expect(screen.getByText('Diga “Jarbas”: ✓ palavra ouvida')).toBeTruthy();
    // open was sent exactly once while states kept arriving
    expect(setupCalls(t.a).filter((c) => c.action === 'open')).toHaveLength(1);
  });

  it('exactly one close when the step goes away; none if it never opened', () => {
    const t = mount(readyVoice());
    t.r.unmount();
    expect(setupCalls(t.a)).toEqual([{ action: 'open', step: 'mic' }, { action: 'close' }]);
    const u = mount({ ...readyVoice(), setup: undefined });
    u.r.unmount();
    expect(setupCalls(u.a)).toEqual([]);
  });

  it('how he sounds: a preset is one voice_set; the Kokoro ones wait for their files, downloaded only on the click', () => {
    const kokoro = (state: 'ready' | 'missing') => ({ ...item('kokoro-model', state, 325_000_000), engine: 'kokoro' as const });
    const t = mount(readyVoice({ items: [...allItems('ready'), kokoro('missing')] }));
    expect(btn(/^Jarvis/).disabled).toBe(true);
    click(btn(/^Grave leve/));
    expect(t.a.set).toHaveBeenCalledWith({ settings: { speech: 'piper', speechRate: 1, speechPitch: -4, speechRobot: 0.5 } });
    expect(t.a.download).not.toHaveBeenCalled();
    t.push(readyVoice({ items: [...allItems('ready'), kokoro('missing')] }));
    click(btn('Baixar a voz natural (325,0 MB)'));
    expect(t.a.download.mock.calls).toEqual([['kokoro-model']]);
    t.push(readyVoice({ engines: { whisper: 'ready', piper: 'ready', kokoro: 'ready', wake: 'ready' }, items: [...allItems('ready'), kokoro('ready')] }));
    click(btn(/^Jarvis/));
    expect(t.a.set).toHaveBeenLastCalledWith({ settings: { speech: 'kokoro', kokoroVoice: 'jarbas_grave', speechRate: 1, speechPitch: 0, speechRobot: 0.5 } });
  });

  it('"Melhorar o reconhecimento…" is always there; after 20 s without the word it is emphasised, with the palmas line', () => {
    vi.useFakeTimers();
    const t = mount(readyVoice());
    expect(screen.queryByText(WORD_NOT_HEARD_LINE)).toBeNull();
    expect(screen.getByText(/pode não pegar algumas vozes/)).toBeTruthy();
    act(() => void vi.advanceTimersByTime(WORD_PATIENCE_MS - 1));
    expect(screen.queryByText(WORD_NOT_HEARD_LINE)).toBeNull();
    act(() => void vi.advanceTimersByTime(2));
    expect(screen.getByText(WORD_NOT_HEARD_LINE)).toBeTruthy();
    expect(btn('Melhorar o reconhecimento da minha voz (opcional)').className).toContain('primary');
    click(btn('Melhorar o reconhecimento da minha voz (opcional)'));
    expect(t.onImprove).toHaveBeenCalledTimes(1);
  });

  it('the emphasis never shows once the word was heard (and not while the check is impossible)', () => {
    vi.useFakeTimers();
    mount(readyVoice({}, { checks: { clap: false, word: true } }));
    act(() => void vi.advanceTimersByTime(WORD_PATIENCE_MS * 2));
    expect(screen.queryByText(WORD_NOT_HEARD_LINE)).toBeNull();
    cleanup();
    mount(readyVoice({ muted: true }));
    act(() => void vi.advanceTimersByTime(WORD_PATIENCE_MS * 2));
    expect(screen.queryByText(WORD_NOT_HEARD_LINE)).toBeNull();
    expect(screen.getByRole('button', { name: 'Melhorar o reconhecimento da minha voz (opcional)' })).toBeTruthy();
  });

  it('no voice state or no actions: a fixed "indisponível" line and nothing is sent', () => {
    const a = actionsOf();
    render(<FirstRunVoice voiceState={undefined} actions={a} onImprove={vi.fn()} trustedOnly={false} />);
    expect(document.body.textContent).toContain('indisponível');
    expect(setupCalls(a)).toEqual([]);
    cleanup();
    render(<FirstRunVoice voiceState={readyVoice()} actions={undefined} onImprove={vi.fn()} trustedOnly={false} />);
    expect(document.body.textContent).toContain('indisponível');
  });
});

describe('FirstRunDialog with the Voz step', () => {
  function mountDialog(v: VoiceState | undefined, a = actionsOf()) {
    const onboarding: OnboardingActions = {
      accounts: vi.fn(async () => ({ accounts: [], checkedAt: 1 })),
      openLogin: vi.fn(async () => {}),
      firstRun: vi.fn(),
      getName: vi.fn(async () => ''),
      setName: vi.fn(async () => {}),
      getStyle: vi.fn(async () => 'balanced' as const),
      setStyle: vi.fn(async () => {}),
      autonomyLevel: vi.fn(async () => 'perguntar' as const),
      setLevel: vi.fn(async () => {}),
    };
    const external = {
      indexStatus: vi.fn(async () => ({ mode: 'off', scanning: false, persisted: false, total: 0, byProvider: { claude: 0, codex: 0, opencode: 0 }, folders: [], scopeFolders: [] })),
      setIndex: vi.fn(),
    } as unknown as ExternalActions;
    const onClose = vi.fn();
    const state = { ...initialState, conn: 'open' as const, firstRun: 'pending' as const, ...(v ? { voice: v } : {}) };
    render(<FirstRunDialog state={state} onboarding={onboarding} external={external} onClose={onClose} voice={a} trustedOnly={false} />);
    return { a, onClose, onboarding };
  }
  const toVoiceStep = async () => {
    for (let i = 0; i < 7 && !document.querySelector('[data-step="voice"]'); i++) {
      click(screen.queryByRole('button', { name: 'Avançar' }) ?? btn('Seguir'));
      await act(async () => {});
    }
  };

  it('entering opens `mic`; Avançar closes (once); Voltar opens again; the closing step reads the prompt when the voice is ready', async () => {
    const t = mountDialog(readyVoice());
    await toVoiceStep();
    expect(setupCalls(t.a)).toEqual([{ action: 'open', step: 'mic' }]);
    click(btn('Avançar'));
    expect(setupCalls(t.a)).toEqual([{ action: 'open', step: 'mic' }, { action: 'close' }]);
    expect(document.querySelector('[data-step="jarvis"]')).toBeTruthy(); // the Modo Jarvis step sits between Voz and Pronto
    click(btn('Avançar'));
    expect(screen.getByText(DONE_VOICE_PROMPT)).toBeTruthy();
    expect(doneLines(true).at(-1)).toBe('Diga “Jarbas, o que tem rodando?”');
    click(btn('Voltar'));
    click(btn('Voltar'));
    expect(setupCalls(t.a)).toEqual([{ action: 'open', step: 'mic' }, { action: 'close' }, { action: 'open', step: 'mic' }]);
  });

  it('Pular from the Voz step sends one close', async () => {
    const t = mountDialog(readyVoice());
    await toVoiceStep();
    click(btn('Pular'));
    expect(t.onClose).toHaveBeenCalledTimes(1);
    cleanup(); // the host closes the dialog: the step unmounts
    expect(setupCalls(t.a).filter((c) => c.action === 'close')).toHaveLength(1);
  });

  it('with the engines absent Avançar works and nothing is downloaded', async () => {
    const t = mountDialog(absentVoice());
    await toVoiceStep();
    click(btn('Avançar'));
    click(btn('Avançar')); // Modo Jarvis (no routines wired: unavailable, still skippable)
    expect(t.a.download).not.toHaveBeenCalled();
    expect(t.a.set).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Concluir' })).toBeTruthy();
  });

  it('"Melhorar o reconhecimento…" opens the assistant at its recording step; closing it brings the tutorial back', async () => {
    const t = mountDialog(readyVoice());
    await toVoiceStep();
    click(btn('Melhorar o reconhecimento da minha voz (opcional)'));
    expect(screen.getByRole('heading', { name: 'Passo 3 de 5 — Gravar a sua voz (opcional)' })).toBeTruthy();
    expect(setupCalls(t.a)).toEqual([{ action: 'open', step: 'mic' }, { action: 'close' }, { action: 'open', step: 'record' }]);
    click(btn('Fechar'));
    const calls = setupCalls(t.a);
    expect(calls.at(-2)).toEqual({ action: 'close' });
    expect(calls.at(-1)).toEqual({ action: 'open', step: 'mic' });
    expect(document.querySelector('[data-step="voice"]')).toBeTruthy();
  });
});

describe('VoiceShape inside the tutorial', () => {
  it('the sliders are folded under "Ajustar voz"; with the voice on there is no "turn it on" hint', () => {
    mount(readyVoice());
    expect((screen.getByText('Ajustar voz').closest('details') as HTMLDetailsElement).open).toBe(false);
    expect(screen.queryByText('Ligue a voz para ouvir.')).toBeNull();
  });
});
