import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_VOICE_SETTINGS } from '@jarbas/protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { VOICE_AUDIT_QUEUE_MAX, VOICE_AUDIT_SEND_MAX, VOICE_AUDIT_SEND_WINDOW_MS, VoiceAuditSink, voiceEventOf } from '../../src/main/voice/audit';
import { DEFAULT_VOICE_PREFS, VoicePrefsStore } from '../../src/main/voice/settings';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-prefs-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('VoicePrefsStore', () => {
  it('defaults (voice off), round-trip, corrupt file → defaults', async () => {
    const file = path.join(dir, 'voice-settings.json');
    const s = new VoicePrefsStore(file, () => {});
    expect(await s.load()).toEqual(DEFAULT_VOICE_PREFS);
    expect(DEFAULT_VOICE_PREFS).toEqual({ enabled: false, muted: false, settings: DEFAULT_VOICE_SETTINGS });
    const p = { enabled: true, muted: false, settings: { ...DEFAULT_VOICE_SETTINGS, whisperModel: 'medium' as const } };
    await s.save(p);
    expect(await s.load()).toEqual(p);
    fs.writeFileSync(file, '{"enabled":true,"muted":false,"settings":{"autonomy":"autonomo_total"}}');
    expect(await s.load()).toEqual(DEFAULT_VOICE_PREFS);
    fs.writeFileSync(file, 'not json');
    expect(await s.load()).toEqual(DEFAULT_VOICE_PREFS);
  });

  it('saves are serialized: the last change wins, no tmp file is left behind', async () => {
    const sub = path.join(dir, 'serial');
    const file = path.join(sub, 'voice-settings.json');
    const s = new VoicePrefsStore(file, () => {});
    const models = ['base', 'medium', 'small', 'medium', 'base'] as const;
    await Promise.all(models.map((m) => s.save({ enabled: true, muted: false, settings: { ...DEFAULT_VOICE_SETTINGS, whisperModel: m } })));
    expect((await s.load()).settings.whisperModel).toBe('base');
    expect(fs.readdirSync(sub)).toEqual(['voice-settings.json']);
  });

  it('save refuses an invalid shape (nothing written)', async () => {
    const file = path.join(dir, 'bad.json');
    const s = new VoicePrefsStore(file, () => {});
    await expect(s.save({ enabled: true, muted: false, settings: { ...DEFAULT_VOICE_SETTINGS, whisperModel: 'tiny' } } as never)).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('voiceEventOf: controller audit names → voice_event (codes only)', () => {
  it('maps the five names with strict details and drops anything else', () => {
    expect(voiceEventOf('voice_wake', { by: 'clap' })).toEqual({ event: 'wake', detail: { by: 'clap' } });
    expect(voiceEventOf('voice_turn', { chars: 12, ms: 900, model: 'small' })).toEqual({ event: 'turn', detail: { chars: 12, ms: 900, model: 'small' } });
    expect(voiceEventOf('voice_spoken', { chars: 30 })).toEqual({ event: 'spoken', detail: { chars: 30 } });
    expect(voiceEventOf('voice_engine', { engine: 'piper', action: 'crash' })).toEqual({ event: 'engine', detail: { engine: 'piper', action: 'crash' } });
    expect(voiceEventOf('voice_local_command', { command: 'confirm_refused' })).toEqual({ event: 'local_command', detail: { command: 'confirm_refused' } });
    // never text, paths or unknown names
    expect(voiceEventOf('voice_turn', { chars: 12, ms: 900 })).toBeUndefined(); // model is required
    expect(voiceEventOf('voice_turn', { chars: 12, ms: 900, model: 'small', text: 'abre o terminal' })).toBeUndefined();
    // hotfix voz-turno: the controller's turn diagnostics pass as they are (enums and counts)
    const diag = { chars: 0, ms: 9000, model: 'medium', endReason: 'idle', voiceMs: 0, audioMs: 8000, outcome: 'empty', whisperMs: 0, partials: 0 };
    expect(voiceEventOf('voice_turn', diag)).toEqual({ event: 'turn', detail: diag });
    expect(voiceEventOf('voice_turn', { ...diag, outcome: 'abre o terminal' })).toBeUndefined();
    expect(voiceEventOf('voice_engine', { engine: 'piper', action: 'crash', detail: 'C:\\Users\\x' })).toBeUndefined();
    expect(voiceEventOf('voice_local_command', { command: 'abre o terminal' })).toBeUndefined();
    expect(voiceEventOf('brain_say', { text: 'x' })).toBeUndefined();
    expect(voiceEventOf('voice_wake', { by: 'clap', chars: -1 })).toBeUndefined();
  });
});

describe('VoiceAuditSink (ledger R1: the daemon audits; no local file)', () => {
  const NO = 'sem conexão com o Jarbas';

  it('sends valid events through the bridge and refuses text', async () => {
    const sent: unknown[] = [];
    const sink = new VoiceAuditSink({ send: async (event, detail) => void sent.push({ event, detail }) });
    expect(sink.record('voice_wake', { by: 'clap' })).toBe(true);
    expect(sink.record('voice_turn', { chars: 3, ms: 10, model: 'medium' })).toBe(true);
    expect(sink.record('voice_turn', { chars: 3, ms: 10, model: 'medium', text: 'segredo' })).toBe(false);
    await flush();
    expect(sent).toEqual([
      { event: 'wake', detail: { by: 'clap' } },
      { event: 'turn', detail: { chars: 3, ms: 10, model: 'medium' } },
    ]);
    expect(JSON.stringify(sent)).not.toContain('segredo');
    expect(fs.readdirSync(dir).some((f) => f.endsWith('.jsonl'))).toBe(false);
  });

  it('while disconnected: queued (bounded, oldest dropped), flushed in order once connected', async () => {
    let connected = false;
    let t = 0;
    const sent: number[] = [];
    const sink = new VoiceAuditSink({
      now: () => t,
      schedule: () => {},
      send: async (_event, detail) => {
        if (!connected) throw new Error(NO);
        sent.push((detail as { chars: number }).chars);
      },
      retryable: (e) => e instanceof Error && e.message === NO,
    });
    for (let i = 0; i < VOICE_AUDIT_QUEUE_MAX + 5; i++) sink.record('voice_spoken', { chars: i });
    await flush();
    await flush();
    expect(sent).toEqual([]);
    expect(sink.queued).toBe(VOICE_AUDIT_QUEUE_MAX);
    expect(VOICE_AUDIT_QUEUE_MAX).toBe(100);
    connected = true;
    await sink.flush();
    // one window of the daemon's budget, then the rest
    expect(sent).toHaveLength(VOICE_AUDIT_SEND_MAX);
    t += VOICE_AUDIT_SEND_WINDOW_MS;
    await sink.flush();
    expect(sent).toEqual(Array.from({ length: VOICE_AUDIT_QUEUE_MAX }, (_, i) => i + 5));
    expect(sink.queued).toBe(0);
  });

  it("a burst is paced to the daemon's 60 per minute (shared by the sinks of one connection): nothing is dropped there", async () => {
    let t = 1_000;
    const timers: { fn: () => void; ms: number }[] = [];
    const sent: number[] = [];
    const channel = {};
    const make = () =>
      new VoiceAuditSink({
        channel,
        now: () => t,
        schedule: (fn, ms) => void timers.push({ fn, ms }),
        send: async (_event, detail) => void sent.push((detail as { chars: number }).chars),
      });
    const voice = make();
    const routines = make();
    for (let i = 0; i < VOICE_AUDIT_SEND_MAX; i++) voice.record('voice_spoken', { chars: i });
    await flush();
    for (let i = VOICE_AUDIT_SEND_MAX; i < VOICE_AUDIT_SEND_MAX + 5; i++) routines.record('voice_spoken', { chars: i });
    await flush();
    expect(VOICE_AUDIT_SEND_MAX).toBe(60);
    expect(sent).toHaveLength(60);
    expect(routines.queued).toBe(5);
    expect(timers).toHaveLength(1); // one timer, however many records wait
    expect(timers[0]!.ms).toBe(VOICE_AUDIT_SEND_WINDOW_MS);
    t += VOICE_AUDIT_SEND_WINDOW_MS;
    timers[0]!.fn();
    await flush();
    expect(sent).toEqual(Array.from({ length: 65 }, (_, i) => i));
    expect(routines.queued).toBe(0);
  });

  it('a refusal by the daemon (not a lost connection) is dropped, not retried', async () => {
    const logs: string[] = [];
    let calls = 0;
    const sink = new VoiceAuditSink({
      send: async () => {
        calls++;
        throw new Error('invalid message');
      },
      retryable: (e) => e instanceof Error && e.message === NO,
      log: (m) => logs.push(m),
    });
    sink.record('voice_wake', { by: 'word' });
    await flush();
    await flush();
    expect(sink.queued).toBe(0);
    await sink.flush();
    expect(calls).toBe(1);
    expect(logs.some((l) => l.includes('voice'))).toBe(true);
  });
});

describe('Plan 3B.1: setupDone and the wake model pin in voice-settings.json', () => {
  it('an old file (without them) still loads; the new fields round-trip; a bad pin falls back to the defaults', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-prefs-3b1-'));
    try {
      const file = path.join(d, 'voice-settings.json');
      const store = new VoicePrefsStore(file, () => {});
      fs.writeFileSync(file, JSON.stringify({ enabled: true, muted: false, settings: DEFAULT_VOICE_SETTINGS }));
      expect(await store.load()).toEqual({ enabled: true, muted: false, settings: DEFAULT_VOICE_SETTINGS });
      const pin = { kind: 'user' as const, sha256: 'c'.repeat(64), trainedAt: 7, clips: 18 };
      await store.save({ enabled: true, muted: false, settings: DEFAULT_VOICE_SETTINGS, setupDone: true, wakeModel: pin, savedUserModel: pin });
      expect(await store.load()).toMatchObject({ setupDone: true, wakeModel: pin, savedUserModel: pin });
      fs.writeFileSync(file, JSON.stringify({ enabled: true, muted: false, settings: DEFAULT_VOICE_SETTINGS, wakeModel: { ...pin, sha256: 'xyz' } }));
      expect((await store.load()).wakeModel).toBeUndefined();
      fs.writeFileSync(file, JSON.stringify({ enabled: true, muted: false, settings: DEFAULT_VOICE_SETTINGS, wakeModel: { ...pin, file: 'C:\\x.onnx' } }));
      expect((await store.load()).wakeModel).toBeUndefined();
      await expect(store.save({ enabled: true, muted: false, settings: DEFAULT_VOICE_SETTINGS, setupDone: false } as never)).rejects.toThrow();
      await expect(store.save({ enabled: true, muted: false, settings: DEFAULT_VOICE_SETTINGS, wakeModel: { ...pin, clips: 100 } })).rejects.toThrow();
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
