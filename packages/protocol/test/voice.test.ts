import { describe, expect, it } from 'vitest';
import {
  BrainSayOrigin,
  ClientMessage,
  COMPATIBLE_PROTOCOL_VERSIONS,
  DEFAULT_VOICE_SETTINGS,
  MicState,
  PROTOCOL_VERSION,
  SETUP_CLIP_MAX,
  SETUP_HINTS,
  ServerMessage,
  SetupErrorCode,
  setupPrompt,
  VoiceDownloadErrorCode,
  VoiceEngineAction,
  VoiceErrorCode,
  VOICE_EVENT_DETAIL,
  VoiceEventMessage,
  VoiceItemState,
  VoiceTurnEndReason,
  VoiceTurnOutcome,
  VoiceNotice,
  VoiceRendererRequest,
  VoiceSettings,
  VoiceSetupRequest,
  VoiceSetupState,
  VoiceState,
  VoiceStatusFile,
} from '../src/index';

const state = {
  phase: 'listening',
  mic: 'listening',
  enabled: true,
  muted: false,
  heard: 'abre',
  partial: 'uma sessão',
  engines: { whisper: 'ready', piper: 'ready', wake: 'missing' },
  settings: DEFAULT_VOICE_SETTINGS,
  items: [{ id: 'ggml-small', engine: 'whisper', label: 'Whisper small', bytes: 487601967, state: 'ready', optional: false }],
  devices: { inputs: [{ id: 'default', label: 'Padrão' }], outputs: [] },
};

describe('protocol v8 (Plan 3B, 3R, 3S-1)', () => {
  it('is version 8 and still speaks to v5, v6 and v7 clients', () => {
    expect(PROTOCOL_VERSION).toBe(9);
    expect(COMPATIBLE_PROTOCOL_VERSIONS).toEqual([5, 6, 7, 8, 9]);
  });

  it('brain_say gains an optional origin (absent = typed)', () => {
    const ok = (m: unknown) => ClientMessage.safeParse(m).success;
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi' })).toBe(true);
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi', origin: 'voice' })).toBe(true);
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi', origin: 'typed' })).toBe(true);
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi', origin: 'telepatia' })).toBe(false);
    expect(ok({ type: 'brain_say', reqId: 'r', text: 'oi', origin: 'voice_followup' })).toBe(true);
    expect(BrainSayOrigin.options).toEqual(['typed', 'voice', 'voice_followup', 'routine', 'remote']);
  });

  it('brain_message gains an optional silent flag', () => {
    const ok = (m: unknown) => ServerMessage.safeParse(m).success;
    expect(ok({ type: 'brain_message', text: 'oi', final: true })).toBe(true);
    expect(ok({ type: 'brain_message', text: '', final: true, silent: true })).toBe(true);
    expect(ok({ type: 'brain_message', text: '', final: true, silent: 'sim' })).toBe(false);
  });

  it('brain_message gains optional streamed / spoken fields (voice streaming), both additive', () => {
    const ok = (m: unknown) => ServerMessage.safeParse(m).success;
    expect(ok({ type: 'brain_message', text: 'Uma frase.', final: false, streamed: true })).toBe(true);
    expect(ok({ type: 'brain_message', text: 'Uma frase. Outra.', final: true, spoken: 10 })).toBe(true);
    expect(ok({ type: 'brain_message', text: 'x', final: true, spoken: -1 })).toBe(false);
    expect(ok({ type: 'brain_message', text: 'x', final: true, spoken: 1.5 })).toBe(false);
    expect(ok({ type: 'brain_message', text: 'x', final: false, streamed: 'sim' })).toBe(false);
  });

  it('get/set_brain_model: the model is one of the CLI aliases', () => {
    const ok = (m: unknown) => ClientMessage.safeParse(m).success;
    for (const model of ['sonnet', 'haiku', 'opus', 'default']) expect(ok({ type: 'set_brain_model', reqId: 'r', model })).toBe(true);
    expect(ok({ type: 'set_brain_model', reqId: 'r', model: '--bare' })).toBe(false);
    expect(ok({ type: 'set_brain_model', reqId: 'r', model: 'opus', extra: 1 })).toBe(false);
    expect(ok({ type: 'get_brain_model', reqId: 'r' })).toBe(true);
  });

  it('voice_state is strict and bounded', () => {
    expect(VoiceState.safeParse(state).success).toBe(true);
    expect(VoiceState.safeParse({ ...state, heard: 'x'.repeat(20_001) }).success).toBe(false);
    expect(VoiceState.safeParse({ ...state, partial: 'x'.repeat(501) }).success).toBe(false);
    // voz-fluida: the optional live caption and orb level
    expect(VoiceState.safeParse({ ...state, partialText: 'abre a ses', level: 0.45 }).success).toBe(true);
    expect(VoiceState.safeParse({ ...state, partialText: 'x'.repeat(501) }).success).toBe(false);
    for (const level of [-0.1, 1.1, Number.NaN, '0.5']) expect(VoiceState.safeParse({ ...state, level }).success).toBe(false);
    expect(VoiceState.safeParse({ ...state, phase: 'dreaming' }).success).toBe(false);
    expect(VoiceState.safeParse({ ...state, extra: 1 }).success).toBe(false);
    expect(VoiceState.safeParse({ ...state, engines: { ...state.engines, gpu: 'ready' } }).success).toBe(false);
    expect(VoiceState.safeParse({ ...state, items: [{ ...state.items[0], id: '../x' }] }).success).toBe(false);
  });

  it('voice_state.lastError: only the controller codes', () => {
    expect(VoiceErrorCode.options).toEqual([
      'transcribe_failed',
      'transcribe_timeout',
      'send_failed',
      'speak_failed',
      'brain_stop_failed',
      'audio_stalled',
      'port_failed',
    ]);
    for (const code of VoiceErrorCode.options) expect(VoiceState.safeParse({ ...state, phase: 'error', lastError: code }).success).toBe(true);
    expect(VoiceState.safeParse({ ...state, lastError: 'não enviado' }).success).toBe(false);
  });

  it('voice_state.notice: codes only (the renderer maps them to fixed labels)', () => {
    expect(VoiceNotice.options).toEqual(['cpu_fallback', 'device_lost', 'mic_denied', 'audio_failed', 'engine_missing', 'device_gave_up', 'wake_user_invalid']);
    for (const notice of VoiceNotice.options) expect(VoiceState.safeParse({ ...state, notice }).success).toBe(true);
    expect(VoiceState.safeParse({ ...state, notice: 'transcrição em CPU' }).success).toBe(false);
    expect(VoiceState.safeParse({ ...state, notice: '' }).success).toBe(false);
  });

  it('voice_state.items[].error: only the downloader codes', () => {
    expect(VoiceDownloadErrorCode.options).toEqual(['scheme', 'host', 'redirects', 'status', 'size', 'hash', 'unverified', 'io']);
    const item = state.items[0]!;
    for (const error of VoiceDownloadErrorCode.options) expect(VoiceItemState.safeParse({ ...item, state: 'error', error }).success).toBe(true);
    expect(VoiceItemState.safeParse({ ...item, state: 'missing', error: 'status' }).success).toBe(true);
    expect(VoiceItemState.safeParse({ ...item, error: 'aborted' }).success).toBe(false);
    expect(VoiceItemState.safeParse({ ...item, error: 'o servidor recusou o download' }).success).toBe(false);
    expect(VoiceState.safeParse({ ...state, items: [{ ...item, error: 'hash' }] }).success).toBe(true);
  });

  it('settings: defaults per spec §2, tiny is never the configured model', () => {
    expect(DEFAULT_VOICE_SETTINGS).toEqual({
      wakeWord: true,
      claps: true,
      wakeSensitivity: 0.5,
      clapSensitivity: 0.5,
      inputDeviceId: null,
      outputDeviceId: null,
      whisperModel: 'small',
      voice: 'pt_BR-faber-medium',
      speakTyped: true,
    });
    expect(VoiceSettings.safeParse({ ...DEFAULT_VOICE_SETTINGS, whisperModel: 'tiny' }).success).toBe(false);
    expect(VoiceSettings.safeParse({ ...DEFAULT_VOICE_SETTINGS, wakeSensitivity: 1.5 }).success).toBe(false);
    expect(VoiceSettings.safeParse({ ...DEFAULT_VOICE_SETTINGS, autonomy: 'autonomo_total' }).success).toBe(false);
  });

  it('Kokoro settings: optional (older files stay valid), only the known engine and voices', () => {
    expect(VoiceSettings.safeParse(DEFAULT_VOICE_SETTINGS).success).toBe(true);
    expect(VoiceSettings.safeParse({ ...DEFAULT_VOICE_SETTINGS, speech: 'kokoro', kokoroVoice: 'jarbas' }).success).toBe(true);
    for (const v of ['jarbas', 'pm_alex', 'pm_santa', 'pf_dora']) expect(VoiceSettings.safeParse({ ...DEFAULT_VOICE_SETTINGS, speech: 'kokoro', kokoroVoice: v }).success).toBe(true);
    expect(VoiceSettings.safeParse({ ...DEFAULT_VOICE_SETTINGS, speech: 'elevenlabs' }).success).toBe(false);
    expect(VoiceSettings.safeParse({ ...DEFAULT_VOICE_SETTINGS, kokoroVoice: 'af_heart' }).success).toBe(false);
    expect(VoiceSettings.partial().strict().safeParse({ speech: 'piper' }).success).toBe(true);
    // the engines object may carry kokoro (optional) and nothing else new
    const s = { phase: 'off', mic: 'off', enabled: false, muted: false, settings: DEFAULT_VOICE_SETTINGS, items: [], devices: { inputs: [], outputs: [] } };
    expect(VoiceState.safeParse({ ...s, engines: { whisper: 'ready', piper: 'ready', kokoro: 'missing', wake: 'ready' } }).success).toBe(true);
    expect(VoiceState.safeParse({ ...s, engines: { whisper: 'ready', piper: 'ready', wake: 'ready' } }).success).toBe(true);
    expect(VoiceState.safeParse({ ...s, engines: { whisper: 'ready', piper: 'ready', elevenlabs: 'ready', wake: 'ready' } }).success).toBe(false);
  });

  it('the status file read by `pnpm console` carries no text', () => {
    const f = { pid: 1, updatedAt: 2, phase: 'sleeping', mic: 'watching', enabled: true, muted: false, engines: state.engines, cpuFallback: false };
    expect(VoiceStatusFile.safeParse(f).success).toBe(true);
    expect(VoiceStatusFile.safeParse({ ...f, heard: 'segredo' }).success).toBe(false);
  });

  it('renderer → main requests: only voice_set / voice_download / voice_stop_speaking, strict', () => {
    const ok = (m: unknown) => VoiceRendererRequest.safeParse(m).success;
    expect(ok({ type: 'voice_set', enabled: true })).toBe(true);
    expect(ok({ type: 'voice_set', muted: true })).toBe(true);
    expect(ok({ type: 'voice_set', settings: { whisperModel: 'medium' } })).toBe(true);
    expect(ok({ type: 'voice_set', restart: true })).toBe(true);
    expect(ok({ type: 'voice_set' })).toBe(false);
    expect(ok({ type: 'voice_set', settings: { whisperModel: 'tiny' } })).toBe(false);
    expect(ok({ type: 'voice_set', settings: { autonomy: 'autonomo_total' } })).toBe(false);
    expect(ok({ type: 'voice_set', enabled: true, path: 'C:\\x' })).toBe(false);
    expect(ok({ type: 'voice_download', item: 'ggml-small' })).toBe(true);
    expect(ok({ type: 'voice_download', item: '../../x' })).toBe(false);
    expect(ok({ type: 'voice_download', url: 'https://evil.example/x' })).toBe(false);
    expect(ok({ type: 'voice_stop_speaking' })).toBe(true);
    expect(ok({ type: 'voice_stop_speaking', now: true })).toBe(false);
    // never a daemon message
    expect(ClientMessage.safeParse({ type: 'voice_set', reqId: 'r', enabled: true }).success).toBe(false);
    expect(ClientMessage.safeParse({ type: 'voice_download', reqId: 'r', item: 'ggml-small' }).success).toBe(false);
    expect(ClientMessage.safeParse({ type: 'voice_stop_speaking', reqId: 'r' }).success).toBe(false);
  });

  describe('voice_event (control only, audited by the daemon: codes and counters, never text)', () => {
    const ok = (m: unknown) => ClientMessage.safeParse(m).success && VoiceEventMessage.safeParse(m).success;
    const ev = (event: string, detail: unknown) => ({ type: 'voice_event', reqId: 'r', event, detail });

    it('accepts exactly the six events with their detail', () => {
      expect(ok(ev('wake', { by: 'word' }))).toBe(true);
      expect(ok(ev('wake', { by: 'clap' }))).toBe(true);
      expect(ok(ev('turn', { chars: 12, ms: 3400, model: 'small' }))).toBe(true);
      expect(ok(ev('turn', { chars: 0, ms: 0, model: 'tiny' }))).toBe(true);
      expect(ok(ev('spoken', { chars: 80 }))).toBe(true);
      for (const action of ['download', 'verify_failed', 'start', 'crash', 'gave_up', 'fallback'])
        expect(ok(ev('engine', { engine: 'piper', action }))).toBe(true);
      expect(VoiceEngineAction.options).toEqual(['download', 'verify_failed', 'start', 'crash', 'gave_up', 'fallback']);
      expect(ok(ev('engine', { engine: 'whisper', action: 'cpu' }))).toBe(false);
      for (const command of ['parar', 'cancela', 'repete', 'confirm_refused', 'speech_dropped'])
        expect(ok(ev('local_command', { command }))).toBe(true);
      expect(ok(ev('setup', { step: 'record', action: 'keep', clips: 3 }))).toBe(true);
      expect(ok(ev('setup', { step: 'train', action: 'trained', clips: 24 }))).toBe(true);
    });

    it('lote B: wake_reject is the old single row or one aggregated row per minute (counts only, strict); turn may say fromPartial', () => {
      expect(ok(ev('wake_reject', { reason: 'no_match', verifyMs: 130, score: 31 }))).toBe(true);
      const agg = { windowMs: 60_000, no_match: 40, timeout: 1, error: 0, busy: 2, gated_weak: 900, gated_backoff: 12, verifyMs: 19_600, maxScore: 9 };
      expect(ok(ev('wake_reject', agg))).toBe(true);
      expect(VOICE_EVENT_DETAIL.wake_reject.safeParse(agg).data).toEqual(agg);
      expect(ok(ev('wake_reject', { ...agg, text: 'o que foi ouvido' }))).toBe(false);
      expect(ok(ev('wake_reject', { ...agg, maxScore: 101 }))).toBe(false);
      expect(ok(ev('wake_reject', { ...agg, no_match: -1 }))).toBe(false);
      const turn = { chars: 12, ms: 1000, model: 'medium', outcome: 'ok', fromPartial: true };
      expect(ok(ev('turn', turn))).toBe(true);
      expect(ok(ev('turn', { ...turn, fromPartial: false }))).toBe(false);
    });

    it('turn diagnostics (hotfix voz-turno): endReason, voiceMs, audioMs, outcome, whisperMs, partials — enums and counts only', () => {
      const full = { chars: 0, ms: 21_000, model: 'medium', endReason: 'silence', voiceMs: 640, audioMs: 1900, outcome: 'timeout', whisperMs: 20_000, partials: 1 };
      expect(ok(ev('turn', full))).toBe(true);
      expect(VOICE_EVENT_DETAIL.turn.safeParse(full).data).toEqual(full);
      for (const endReason of ['silence', 'max', 'idle']) expect(ok(ev('turn', { ...full, endReason }))).toBe(true);
      for (const outcome of ['ok', 'empty', 'hallucination', 'timeout', 'error']) expect(ok(ev('turn', { ...full, outcome }))).toBe(true);
      expect(VoiceTurnEndReason.options).toEqual(['silence', 'max', 'idle']);
      expect(VoiceTurnOutcome.options).toEqual(['ok', 'empty', 'hallucination', 'timeout', 'error']);
      expect(ok(ev('turn', { ...full, endReason: 'cut' }))).toBe(false);
      expect(ok(ev('turn', { ...full, outcome: 'não entendi' }))).toBe(false);
      for (const k of ['voiceMs', 'audioMs', 'whisperMs', 'partials']) {
        expect(ok(ev('turn', { ...full, [k]: -1 })), k).toBe(false);
        expect(ok(ev('turn', { ...full, [k]: 1.5 })), k).toBe(false);
        expect(ok(ev('turn', { ...full, [k]: '1' })), k).toBe(false);
      }
      expect(ok(ev('turn', { ...full, heard: 'abre o terminal' }))).toBe(false);
      expect(ok(ev('turn', { ...full, model: undefined }))).toBe(false);
    });

    it('rejects extra keys, free text, out-of-enum values and mismatched details', () => {
      expect(ok(ev('wake', { by: 'word', text: 'jarbas abre' }))).toBe(false);
      expect(ok(ev('wake', { by: 'grito' }))).toBe(false);
      expect(ok(ev('turn', { chars: 12, ms: 3400, model: 'small', heard: 'segredo' }))).toBe(false);
      expect(ok(ev('turn', { chars: -1, ms: 1, model: 'small' }))).toBe(false);
      expect(ok(ev('turn', { chars: 1.5, ms: 1, model: 'small' }))).toBe(false);
      expect(ok(ev('turn', { chars: 1, ms: 1, model: 'large' }))).toBe(false);
      expect(ok(ev('turn', { chars: 1, ms: 1 }))).toBe(false);
      expect(ok(ev('spoken', { chars: '80' }))).toBe(false);
      expect(ok(ev('engine', { engine: 'gpu', action: 'start' }))).toBe(false);
      expect(ok(ev('engine', { engine: 'whisper', action: 'rm -rf' }))).toBe(false);
      expect(ok(ev('local_command', { command: 'apaga tudo' }))).toBe(false);
      expect(ok(ev('local_command', { by: 'word' }))).toBe(false);
      expect(ok(ev('wake', { chars: 3 }))).toBe(false);
      expect(ok(ev('dream', {}))).toBe(false);
      expect(ok(ev('spoken', 'oi'))).toBe(false);
      expect(ok({ ...ev('spoken', { chars: 1 }), note: 'x' })).toBe(false);
      expect(ok({ type: 'voice_event', reqId: 'r', event: 'spoken' })).toBe(false);
      expect(ok(ev('setup', { step: 'record', action: 'keep', clips: 3, phrase: 'Jarbas' }))).toBe(false);
      expect(ok(ev('setup', { step: 'record', action: 'keep', clips: 3, dir: 'C:\\Users\\x\\jarbas-wakeword-recordings' }))).toBe(false);
      expect(ok(ev('setup', { step: 'record', action: 'play', clips: 3 }))).toBe(false);
      expect(ok(ev('setup', { step: 'record', action: 'keep' }))).toBe(false);
    });
  });
});

describe('Plan 3B.1: the voice onboarding', () => {
  const setup = {
    setupDone: false,
    step: 'record',
    phase: 'idle',
    clips: { count: 2, target: 24, min: 16, items: [{ n: 1, phrase: 'Jarbas' }, { n: 2, phrase: 'ei Jarbas' }] },
    pending: false,
    envReady: true,
    retrainAvailable: true,
    recordReady: true,
    modelKind: 'repo',
    savedUserModel: false,
    meterOn: false,
    checks: { clap: false, word: false },
  };

  it('the mic can read "recording" (the assistant capturing a clip)', () => {
    expect(MicState.options).toEqual(['off', 'watching', 'listening', 'recording']);
    expect(VoiceState.safeParse({ ...state, mic: 'recording' }).success).toBe(true);
  });

  it('voice_state.setup is optional, strict and carries no text nor path', () => {
    expect(VoiceState.safeParse(state).success).toBe(true);
    expect(VoiceState.safeParse({ ...state, setup }).success).toBe(true);
    expect(VoiceSetupState.safeParse({ ...setup, dir: 'C:\\Users\\x' }).success).toBe(false);
    expect(VoiceSetupState.safeParse({ ...setup, clips: { ...setup.clips, items: [{ n: 1, phrase: 'Jarvis' }] } }).success).toBe(false);
    expect(VoiceSetupState.safeParse({ ...setup, clips: { ...setup.clips, items: [{ n: 1, phrase: 'Jarbas', file: '01.wav' }] } }).success).toBe(false);
    expect(VoiceSetupState.safeParse({ ...setup, clips: { ...setup.clips, items: Array.from({ length: SETUP_CLIP_MAX + 1 }, (_, i) => ({ n: (i % 99) + 1, phrase: 'Jarbas' })) } }).success).toBe(false);
    expect(VoiceSetupState.safeParse({ ...setup, countdown: 4 }).success).toBe(false);
    expect(VoiceSetupState.safeParse({ ...setup, phase: 'training', progress: { step: 'train', pct: 42 } }).success).toBe(true);
    expect(VoiceSetupState.safeParse({ ...setup, progress: { step: 'train', pct: 101 } }).success).toBe(false);
    expect(VoiceSetupState.safeParse({ ...setup, meterOn: true, meter: { db: -31 } }).success).toBe(true);
    expect(VoiceSetupState.safeParse({ ...setup, result: { detection: 0.93, falsePerHour: 0.4, verified: true, trainedAt: 1, clips: 24 } }).success).toBe(true);
    expect(VoiceSetupState.safeParse({ ...setup, result: { detection: null, falsePerHour: null, verified: false, trainedAt: 1, clips: 24 } }).success).toBe(true);
    for (const code of SetupErrorCode.options) expect(VoiceSetupState.safeParse({ ...setup, phase: 'error', lastError: code }).success).toBe(true);
    expect(VoiceSetupState.safeParse({ ...setup, lastError: 'o treino falhou em C:\\x' }).success).toBe(false);
  });

  it('voice_setup is strict and carries no path', () => {
    const ok = (m: unknown) => VoiceRendererRequest.safeParse(m).success && VoiceSetupRequest.safeParse(m).success;
    const r = (action: string, extra: Record<string, unknown> = {}) => ({ type: 'voice_setup', action, ...extra });
    for (const a of ['close', 'record', 'keep', 'discard', 'delete_all', 'train', 'cancel', 'prepare_env', 'use_default_model', 'use_user_model', 'finish', 'play', 'preview_voice'])
      expect(ok(r(a)), a).toBe(true);
    expect(ok(r('preview_voice', { text: 'olá' }))).toBe(false);
    expect(ok(r('preview_voice', { clip: 1 }))).toBe(false);
    expect(ok(r('open', { step: 'mic' }))).toBe(true);
    expect(ok(r('open'))).toBe(false);
    expect(ok(r('record', { step: 'record' }))).toBe(false);
    expect(ok(r('meter', { on: true }))).toBe(true);
    expect(ok(r('meter'))).toBe(false);
    expect(ok(r('record', { on: true }))).toBe(false);
    expect(ok(r('delete', { clip: 3 }))).toBe(true);
    expect(ok(r('delete'))).toBe(false);
    expect(ok(r('play', { clip: 3 }))).toBe(true);
    expect(ok(r('keep', { clip: 3 }))).toBe(false);
    expect(ok(r('delete', { clip: 0 }))).toBe(false);
    expect(ok(r('delete', { clip: 100 }))).toBe(false);
    expect(ok(r('train', { userDir: 'C:\\Users\\x' }))).toBe(false);
    expect(ok(r('train', { out: '../../x' }))).toBe(false);
    expect(ok(r('record', { ms: 60_000 }))).toBe(false);
    expect(ok(r('rm -rf'))).toBe(false);
    expect(ClientMessage.safeParse({ type: 'voice_setup', reqId: 'r', action: 'train' }).success).toBe(false);
  });

  it('the prompts alternate "Jarbas" / "ei Jarbas" with the hints (24 clips, 12 combinations twice)', () => {
    expect(SETUP_HINTS.length).toBe(6);
    expect(setupPrompt(0)).toEqual({ phrase: 'Jarbas', hint: SETUP_HINTS[0] });
    expect(setupPrompt(1)).toEqual({ phrase: 'ei Jarbas', hint: SETUP_HINTS[0] });
    expect(setupPrompt(2)).toEqual({ phrase: 'Jarbas', hint: SETUP_HINTS[1] });
    expect(setupPrompt(13)).toEqual(setupPrompt(1));
    expect(new Set(Array.from({ length: 12 }, (_, i) => JSON.stringify(setupPrompt(i)))).size).toBe(12);
  });

  it('setupPrompt never yields an undefined hint (NaN / Infinity → the first prompt)', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3]) expect(setupPrompt(bad)).toEqual(setupPrompt(0));
  });

  it('clip counts are capped at 999 (state and audit detail)', () => {
    expect(VoiceSetupState.safeParse({ ...setup, clips: { ...setup.clips, count: 999, target: 999, min: 999 } }).success).toBe(true);
    for (const k of ['count', 'target', 'min']) expect(VoiceSetupState.safeParse({ ...setup, clips: { ...setup.clips, [k]: 1000 } }).success, k).toBe(false);
    const ev = (clips: number) => VoiceEventMessage.safeParse({ type: 'voice_event', reqId: 'r', event: 'setup', detail: { step: 'record', action: 'keep', clips } }).success;
    expect(ev(999)).toBe(true);
    expect(ev(1000)).toBe(false);
  });
});
