import { describe, expect, it } from 'vitest';
import { createAudioApi } from '../../src/audio/api';
import { AudioToMain, IPC_AUDIO_TO_MAIN, IPC_MAIN_TO_AUDIO, MainToAudio, RECORD_ID_MAX, RECORD_MAX_MS, RECORD_MIN_MS } from '../../src/shared/audio-ipc';

describe('Plan 3B.1: record/meter from main; recorded/record_failed/level from the window, bounded', () => {
  it('strict both ways', () => {
    expect([RECORD_MIN_MS, RECORD_MAX_MS]).toEqual([500, 4000]);
    expect(RECORD_ID_MAX).toBe(1_000_000_000);
    expect(MainToAudio.safeParse({ type: 'record', id: 1, ms: 2000 }).success).toBe(true);
    expect(MainToAudio.safeParse({ type: 'record', id: RECORD_ID_MAX, ms: 2000 }).success).toBe(true);
    expect(MainToAudio.safeParse({ type: 'record', ms: 2000 }).success).toBe(false);
    for (const id of [0, -1, 1.5, RECORD_ID_MAX + 1, '1']) expect(MainToAudio.safeParse({ type: 'record', id, ms: 2000 }).success).toBe(false);
    expect(MainToAudio.safeParse({ type: 'record', id: 1, ms: 4001 }).success).toBe(false);
    expect(MainToAudio.safeParse({ type: 'record', id: 1, ms: 499 }).success).toBe(false);
    expect(MainToAudio.safeParse({ type: 'record', id: 1, ms: 1000.5 }).success).toBe(false);
    expect(MainToAudio.safeParse({ type: 'record', id: 1, ms: 2000, path: 'C:\\x.wav' }).success).toBe(false);
    expect(MainToAudio.safeParse({ type: 'meter', on: true }).success).toBe(true);
    expect(MainToAudio.safeParse({ type: 'meter', on: 1 }).success).toBe(false);
    expect(MainToAudio.safeParse({ type: 'meter', on: true, rate: 60 }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'recorded', id: 1, pcm: new Int16Array(32_000) }).success).toBe(true);
    expect(AudioToMain.safeParse({ type: 'recorded', id: 1, pcm: new Int16Array(64_000) }).success).toBe(true);
    // review M3: at least RECORD_MIN_MS of audio
    expect(AudioToMain.safeParse({ type: 'recorded', id: 1, pcm: new Int16Array(8000) }).success).toBe(true);
    expect(AudioToMain.safeParse({ type: 'recorded', id: 1, pcm: new Int16Array(7999) }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'recorded', id: 1, pcm: new Int16Array(0) }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'recorded', id: 1, pcm: new Int16Array(64_001) }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'recorded', pcm: new Int16Array(32_000) }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'recorded', id: 0, pcm: new Int16Array(32_000) }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'recorded', id: 1, pcm: new Float32Array(32_000) }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'recorded', id: 1, pcm: new Int16Array(32_000), name: 'x' }).success).toBe(false);
    for (const reason of ['turn', 'muted', 'busy', 'length', 'not_ready', 'interrupted'])
      expect(AudioToMain.safeParse({ type: 'record_failed', id: 2, reason }).success).toBe(true);
    expect(AudioToMain.safeParse({ type: 'record_failed', reason: 'turn' }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'record_failed', id: 2 }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'record_failed', id: 2, reason: 'C:\\x' }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'level', db: -31.5 }).success).toBe(true);
    expect(AudioToMain.safeParse({ type: 'level', db: 99 }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'level', db: Number.NaN }).success).toBe(false);
    expect(AudioToMain.safeParse({ type: 'level', db: -10, pcm: new Int16Array(1) }).success).toBe(false);
    // the window never asks main to record, and main never sends a clip or a level to the window
    expect(AudioToMain.safeParse({ type: 'record', id: 1, ms: 2000 }).success).toBe(false);
    expect(MainToAudio.safeParse({ type: 'recorded', id: 1, pcm: new Int16Array(8000) }).success).toBe(false);
    expect(MainToAudio.safeParse({ type: 'level', db: -10 }).success).toBe(false);
  });
});

const config = {
  type: 'config',
  capture: false,
  muted: false,
  wakeWord: true,
  claps: true,
  wakeSensitivity: 0.5,
  clapSensitivity: 0.5,
  inputDeviceId: null,
  outputDeviceId: null,
  source: 'mic',
  epoch: 0,
};

describe('hidden window channels (strict, typed arrays only)', () => {
  it('audio → main', () => {
    const ok = (m: unknown) => AudioToMain.safeParse(m).success;
    // one 512-sample frame per message, always with its VAD probability (Task 4 frame contract)
    expect(ok({ type: 'pcm', samples: new Int16Array(512), prob: 0.7 })).toBe(true);
    expect(ok({ type: 'pcm', samples: new Int16Array(512), prob: 0 })).toBe(true);
    // fix voz-real: a word wake's pre-roll frame is flagged `pre: true` (only that literal)
    expect(ok({ type: 'pcm', samples: new Int16Array(512), prob: 0.7, pre: true })).toBe(true);
    expect(ok({ type: 'pcm', samples: new Int16Array(512), prob: 0.7, pre: false })).toBe(false);
    expect(ok({ type: 'pcm', samples: new Int16Array(512), prob: 0.7, pre: 'yes' })).toBe(false);
    expect(ok({ type: 'pcm', samples: new Int16Array(512) })).toBe(false);
    expect(ok({ type: 'pcm', samples: new Int16Array(512), prob: 1.5 })).toBe(false);
    expect(ok({ type: 'pcm', samples: new Int16Array(512), prob: Number.NaN })).toBe(false);
    expect(ok({ type: 'pcm', samples: new Int16Array(511), prob: 0.5 })).toBe(false);
    expect(ok({ type: 'pcm', samples: new Int16Array(513), prob: 0.5 })).toBe(false);
    expect(ok({ type: 'pcm', samples: new Int16Array(16_001), prob: 0.5 })).toBe(false);
    expect(ok({ type: 'pcm', samples: Array.from({ length: 512 }, () => 0), prob: 0.5 })).toBe(false);
    expect(ok({ type: 'pcm', samples: new Float32Array(512), prob: 0.5 })).toBe(false);
    expect(ok({ type: 'wake', by: 'word', peakDb: -20, outputDb: -120 })).toBe(true);
    expect(ok({ type: 'wake', by: 'voice', peakDb: -20, outputDb: -120 })).toBe(false);
    expect(ok({ type: 'wake', by: 'clap', peakDb: Number.NaN, outputDb: -120 })).toBe(false);
    expect(ok({ type: 'wake', by: 'clap', peakDb: -20, outputDb: -120, samples: new Int16Array(4) })).toBe(false);
    // Plan 3R: three claps as a wake (never two: the absence means two), nothing else
    expect(ok({ type: 'wake', by: 'clap', peakDb: -20, outputDb: -120, claps: 3 })).toBe(true);
    expect(ok({ type: 'wake', by: 'clap', peakDb: -20, outputDb: -120, claps: 2 })).toBe(false);
    expect(ok({ type: 'wake', by: 'word', peakDb: -20, outputDb: -120, claps: 3 })).toBe(true);
    // no mic-level message any more (final fix wave M4), and `ready` carries only the wake flag
    expect(ok({ type: 'levels', db: -42 })).toBe(false);
    expect(ok({ type: 'playback', idle: true })).toBe(true);
    expect(ok({ type: 'hello' })).toBe(true);
    expect(ok({ type: 'ready', wake: false })).toBe(true);
    expect(ok({ type: 'ready', vad: true, wake: false })).toBe(false);
    expect(ok({ type: 'error', code: 'mic_denied' })).toBe(true);
    expect(ok({ type: 'error', code: 'mic_denied', detail: 'x' })).toBe(false);
    expect(ok({ type: 'devices', inputs: [{ id: 'a', label: 'Mic' }], outputs: [] })).toBe(true);
    expect(ok({ type: 'transcript', text: 'oi' })).toBe(false);
  });

  it('main → audio', () => {
    const ok = (m: unknown) => MainToAudio.safeParse(m).success;
    expect(ok(config)).toBe(true);
    expect(ok({ ...config, source: 'inject' })).toBe(true);
    expect(ok({ ...config, source: 'file' })).toBe(false);
    expect(ok({ ...config, extra: 1 })).toBe(false);
    expect(ok({ type: 'play', pcm: new Int16Array(100), sampleRate: 22_050 })).toBe(true);
    expect(ok({ type: 'play', pcm: new Int16Array(100), sampleRate: 1 })).toBe(false);
    expect(ok({ type: 'models', ortWasm: new Uint8Array(4), vad: new Uint8Array(4) })).toBe(true);
    expect(ok({ type: 'models', ortWasm: new Uint8Array(4), vad: 'file:///x' })).toBe(false);
    expect(ok({ type: 'inject', samples: new Float32Array(16_000) })).toBe(true);
    expect(ok({ type: 'inject', samples: new Int16Array(16_000) })).toBe(false);
    expect(ok({ type: 'stop_playback' })).toBe(true);
    expect(ok({ type: 'chime' })).toBe(true);
    // Plan 3R: the detector's triple mode (optional: older windows and tests never send it)
    const validConfig = { type: 'config', capture: false, muted: false, wakeWord: true, claps: true, wakeSensitivity: 0.5, clapSensitivity: 0.5, inputDeviceId: null, outputDeviceId: null, source: 'mic', epoch: 0 };
    expect(ok(validConfig)).toBe(true);
    expect(ok({ ...validConfig, claps3: true })).toBe(true);
    expect(ok({ ...validConfig, claps3: false })).toBe(true);
    expect(ok({ ...validConfig, claps3: 'yes' })).toBe(false);
  });

  it('the audio preload validates both ways and never exposes the raw ipc', () => {
    const sent: unknown[] = [];
    const listeners = new Set<(e: unknown, m: unknown) => void>();
    const api = createAudioApi(
      {
        send: (ch, m) => void sent.push([ch, m]),
        on: (_ch, l) => void listeners.add(l),
        removeListener: (_ch, l) => void listeners.delete(l),
      },
      () => {},
    );
    api.send({ type: 'playback', idle: true });
    api.send({ type: 'transcript', text: 'x' } as never);
    expect(sent).toEqual([[IPC_AUDIO_TO_MAIN, { type: 'playback', idle: true }]]);
    const got: unknown[] = [];
    const off = api.on((m) => got.push(m));
    for (const l of listeners) {
      l({}, { type: 'chime' });
      l({}, { type: 'eval', code: 'x' });
    }
    off();
    expect(got).toEqual([{ type: 'chime' }]);
    expect(listeners.size).toBe(0);
    expect(IPC_MAIN_TO_AUDIO).toBe('jarbas:audio:m2a');
  });
});
