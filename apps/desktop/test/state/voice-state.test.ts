import { DEFAULT_VOICE_SETTINGS, VoiceNotice, type VoiceState } from '@jarbas/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createApi } from '../../src/preload/api';
import { IPC_MAIN_TO_RENDERER } from '../../src/shared/ipc';
import { initialState, reduce } from '../../src/renderer/state/reducers';
import type { UiAction, UiState } from '../../src/renderer/state/types';
import { MIC_LABEL, VOICE_CHECKING_LABEL, VOICE_ERROR_LABEL, VOICE_NOTICE_LABEL, liveVoice, micView } from '../../src/renderer/voice/model';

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

describe('voice in the renderer state', () => {
  it('voice_state is kept, its texts sanitized', () => {
    const s = run([
      {
        type: 'voice_state',
        state: voice({
          heard: 'abre‮ o\u0007 terminal',
          partial: 'no​ infra',
          detail: 'x\u001b[31my',
          items: [{ id: 'piper', engine: 'piper', label: 'Pi​per', bytes: 1, state: 'missing', optional: false }],
          devices: { inputs: [{ id: 'a', label: 'Mic\u0000 USB' }], outputs: [] },
        }),
      },
    ]);
    expect(s.voice?.heard).toBe('abre o terminal');
    expect(s.voice?.partial).toBe('no infra');
    expect(s.voice?.detail).toBe('xy');
    expect(s.voice?.items[0]!.label).toBe('Piper');
    expect(s.voice?.devices.inputs[0]!.label).toBe('Mic USB');
  });

  it('heard and partial are capped at 500 for display', () => {
    const s = run([{ type: 'voice_state', state: voice({ heard: 'a'.repeat(5000), partial: 'b'.repeat(500) }) }]);
    expect(s.voice!.heard!.length).toBe(500);
    expect(s.voice!.partial!.length).toBe(500);
  });

  it('a spoken utterance is recorded like a typed line (origin voice); the daemon notice marks it local', () => {
    let s = run([{ type: 'voice_utterance', ref: 'voice:3', text: 'confirmo 3' }]);
    expect(s.conversation.at(-1)).toMatchObject({ kind: 'user', text: 'confirmo 3', ref: 'voice:3', origin: 'voice' });
    expect(s.caption).toMatchObject({ user: 'confirmo 3', last: 'user' });
    s = reduce(s, { type: 'voice_utterance_result', ref: 'voice:3', ok: true, notice: 'o pedido #3 precisa do clique ou do texto digitado' });
    expect(s.conversation.find((i) => i.kind === 'user')).toMatchObject({ local: true });
    expect(s.conversation.at(-1)).toMatchObject({ kind: 'system', text: 'o pedido #3 precisa do clique ou do texto digitado' });
  });

  it('the utterance text is sanitized like the typed path', () => {
    const s = run([{ type: 'voice_utterance', ref: 'voice:1', text: 'abre‮\u001b[2J o terminal' }]);
    expect(s.conversation.at(-1)).toMatchObject({ kind: 'user', text: 'abre o terminal' });
  });

  it('a failed send marks the line "não enviado"; a plain ok changes nothing', () => {
    let s = run([{ type: 'voice_utterance', ref: 'voice:4', text: 'abre o terminal' }]);
    const same = reduce(s, { type: 'voice_utterance_result', ref: 'voice:4', ok: true });
    expect(same.conversation).toEqual(s.conversation);
    s = reduce(s, { type: 'voice_utterance_result', ref: 'voice:4', ok: false, error: 'sem conexão com o Jarbas' });
    expect(s.conversation.find((i) => i.kind === 'user')).toMatchObject({ failed: true });
    // the raw error is never put in the history
    expect(s.conversation.some((i) => i.text.includes('sem conexão'))).toBe(false);
  });

  it('a result for an unknown ref, or for a typed line, changes nothing', () => {
    const s = run([{ type: 'ui:user_say', text: 'oi', at: 1, ref: 'say:1' }]);
    expect(reduce(s, { type: 'voice_utterance_result', ref: 'say:1', ok: false })).toBe(s);
    expect(reduce(s, { type: 'voice_utterance_result', ref: 'voice:9', ok: true, notice: 'x' })).toBe(s);
  });

  it('mic view: off / watching / listening, muted, and "voz indisponível" without engines', () => {
    expect(micView(undefined)).toBeUndefined();
    // main is still checking the files: not "baixe os motores", and the badge (unavailable) stays off
    expect(micView(voice({ checking: true, mic: 'off', engines: { whisper: 'missing', piper: 'missing', wake: 'missing' } }))).toEqual({ mode: 'off', label: VOICE_CHECKING_LABEL, muted: false });
    expect(micView(voice({ enabled: false, mic: 'off', phase: 'off' }))).toEqual({ mode: 'off', label: MIC_LABEL.off, muted: false });
    expect(micView(voice())).toEqual({ mode: 'watching', label: MIC_LABEL.watching, muted: false });
    expect(micView(voice({ mic: 'listening', phase: 'listening' }))?.mode).toBe('listening');
    expect(micView(voice({ muted: true, mic: 'off' }))).toEqual({ mode: 'off', label: MIC_LABEL.off, muted: true });
    expect(micView(voice({ mic: 'off', engines: { whisper: 'missing', piper: 'missing', wake: 'missing' } }))).toEqual({
      mode: 'off',
      // one copy everywhere (final fix wave M5): indicator, notice and dialog
      label: 'voz indisponível: baixe os motores',
      muted: false,
      unavailable: true,
    });
    expect(MIC_LABEL).toEqual({
      off: 'microfone desligado',
      watching: 'vigiando (nada é transcrito)',
      listening: 'ouvindo (transcrevendo)',
      recording: 'gravando (clipe do assistente de voz)',
    });
  });

  it('live voice for the dock: the transcript only while listening/thinking/error, never after the answer', () => {
    expect(liveVoice(voice({ phase: 'listening', mic: 'listening', heard: 'a', partial: 'b' }))).toEqual({ listening: true, speaking: false, heard: 'a', partial: 'b' });
    expect(liveVoice(voice({ phase: 'speaking', heard: 'a' }))).toEqual({ listening: false, speaking: true });
    // spec §7: the daemon down keeps the final text in the caption as "não enviado: <heard>"
    expect(liveVoice(voice({ phase: 'error', heard: 'a', lastError: 'send_failed', detail: 'não enviado' }))).toEqual({
      listening: false,
      speaking: false,
      heard: 'a',
      error: 'não enviado: a',
    });
    expect(liveVoice(voice({ phase: 'error', lastError: 'send_failed' })).error).toBe('não enviado');
    expect(liveVoice(undefined)).toEqual({ listening: false, speaking: false });
  });

  it('notices (spec §7): codes mapped to fixed labels; outside the error phase they are a notice, never `detail`', () => {
    expect(VOICE_NOTICE_LABEL).toEqual({
      cpu_fallback: 'transcrição em CPU',
      device_lost: 'dispositivo de áudio removido',
      mic_denied: 'microfone negado',
      audio_failed: 'falha no áudio',
      engine_missing: 'voz indisponível: baixe os motores',
      device_gave_up: 'nenhum dispositivo de áudio funcionou; use reiniciar',
      wake_user_invalid: 'o modelo da sua voz não conferiu: usando o modelo padrão',
    });
    for (const code of VoiceNotice.options) {
      const live = liveVoice(voice({ notice: code, detail: '<b>texto livre</b>' }));
      expect(live.notice).toBe(VOICE_NOTICE_LABEL[code]);
      expect(live.error).toBeUndefined();
      expect(JSON.stringify(live)).not.toContain('texto livre');
    }
    expect(liveVoice(voice()).notice).toBeUndefined();
    // in the error phase the notice is the error, not repeated as a notice
    expect(liveVoice(voice({ phase: 'error', notice: 'audio_failed' }))).toEqual({ listening: false, speaking: false, error: 'falha no áudio' });
    // the reducer keeps the code as is
    expect(run([{ type: 'voice_state', state: voice({ notice: 'cpu_fallback' }) }]).voice?.notice).toBe('cpu_fallback');
  });

  it('a voice result updates the voice line it found (by index), not another line with the same ref', () => {
    let s = run([
      { type: 'ui:user_say', text: 'digitado', at: 1, ref: 'voice:5' },
      { type: 'voice_utterance', ref: 'voice:5', text: 'falado' },
    ]);
    s = reduce(s, { type: 'voice_utterance_result', ref: 'voice:5', ok: false });
    expect(s.conversation.find((i) => i.text === 'falado')).toMatchObject({ failed: true });
    expect(s.conversation.find((i) => i.text === 'digitado')).not.toHaveProperty('failed');
    s = run([
      { type: 'ui:user_say', text: 'digitado', at: 1, ref: 'voice:6' },
      { type: 'voice_utterance', ref: 'voice:6', text: 'confirmo 2' },
      { type: 'voice_utterance_result', ref: 'voice:6', ok: true, notice: 'aviso do daemon' },
    ]);
    expect(s.conversation.find((i) => i.text === 'confirmo 2')).toMatchObject({ local: true });
    expect(s.conversation.find((i) => i.text === 'digitado')).not.toHaveProperty('local');
    expect(s.conversation.at(-1)).toMatchObject({ kind: 'system', text: 'aviso do daemon' });
  });

  it('mic watching does not make the reactor listen', () => {
    expect(liveVoice(voice({ phase: 'sleeping', mic: 'watching' })).listening).toBe(false);
  });

  it('the error is a fixed PT-BR label of the code, never the raw detail', () => {
    expect(liveVoice(voice({ phase: 'error', lastError: 'transcribe_timeout', detail: '<b>qualquer coisa</b>' })).error).toBe(VOICE_ERROR_LABEL.transcribe_timeout);
    // an engine error has no code: a label from the engine states
    expect(liveVoice(voice({ phase: 'error', detail: 'o motor de fala parou; reiniciando', engines: { whisper: 'ready', piper: 'error', wake: 'ready' } })).error).toBe(
      'o motor de fala parou',
    );
    expect(liveVoice(voice({ phase: 'error', detail: 'algo livre' })).error).toBe('falha na voz');
    // a notice code in the error phase: its fixed label (a lastError still wins)
    expect(liveVoice(voice({ phase: 'error', notice: 'device_lost', detail: 'livre' })).error).toBe('dispositivo de áudio removido');
    expect(liveVoice(voice({ phase: 'error', notice: 'mic_denied', lastError: 'audio_stalled' })).error).toBe(VOICE_ERROR_LABEL.audio_stalled);
    expect(Object.keys(VOICE_ERROR_LABEL).sort()).toEqual(
      ['audio_stalled', 'brain_stop_failed', 'port_failed', 'send_failed', 'speak_failed', 'transcribe_failed', 'transcribe_timeout'].sort(),
    );
  });
});

describe('voice pushes at the preload boundary', () => {
  function bridge() {
    let listener: ((e: unknown, m: unknown) => void) | undefined;
    const ipc = { send: vi.fn(), on: (_c: string, l: (e: unknown, m: unknown) => void) => (listener = l), removeListener: vi.fn() };
    const warn = vi.fn();
    const api = createApi(ipc, warn);
    const got: unknown[] = [];
    api.on((m) => got.push(m));
    return { emit: (m: unknown) => listener!(undefined, m), got, warn, channel: IPC_MAIN_TO_RENDERER };
  }

  it('a malformed voice push is ignored', () => {
    const b = bridge();
    b.emit({ type: 'voice_state', state: { ...voice(), phase: 'shouting' } });
    b.emit({ type: 'voice_state', state: { ...voice(), extra: 1 } });
    b.emit({ type: 'voice_state', state: voice({ partial: 'x'.repeat(501) }) });
    b.emit({ type: 'voice_utterance', ref: 'voice:1', text: '' });
    b.emit({ type: 'voice_utterance_result', ref: 'voice:1', ok: 'yes' });
    expect(b.got).toEqual([]);
    expect(b.warn).toHaveBeenCalledTimes(5);
    b.emit({ type: 'voice_state', state: voice() });
    expect(b.got).toHaveLength(1);
  });

  it('the renderer can only send the allowed voice requests', () => {
    const sent: unknown[] = [];
    const api = createApi({ send: (_c, m) => sent.push(m), on: () => {}, removeListener: () => {} }, () => {});
    api.send({ type: 'voice_set', muted: true });
    api.send({ type: 'voice_set' } as never);
    api.send({ type: 'voice_set', muted: true, autonomy: 'x' } as never);
    expect(sent).toEqual([{ type: 'voice_set', muted: true }]);
  });
});
