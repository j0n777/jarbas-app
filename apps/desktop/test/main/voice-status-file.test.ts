import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_VOICE_SETTINGS, type VoiceState, VoiceStatusFile } from '@jarbas/protocol';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { VoiceStatusWriter } from '../../src/main/voice/status-file';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-status-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const state = (phase: VoiceState['phase']): VoiceState => ({
  phase,
  mic: 'watching',
  enabled: true,
  muted: false,
  heard: 'segredo falado',
  partial: 'outro segredo',
  detail: 'texto livre',
  notice: 'cpu_fallback',
  engines: { whisper: 'ready', piper: 'ready', wake: 'missing' },
  settings: DEFAULT_VOICE_SETTINGS,
  items: [],
  devices: { inputs: [{ id: 'mic-1', label: 'Microfone do Fulano' }], outputs: [] },
});

describe('VoiceStatusWriter', () => {
  it('writes codes only, throttled, the last state wins', async () => {
    const file = path.join(dir, 'a', 'status.json');
    const w = new VoiceStatusWriter(file, { minIntervalMs: 100, now: () => 7 });
    w.write(state('sleeping'), false);
    w.write(state('listening'), true);
    expect(fs.existsSync(file)).toBe(false);
    await w.flush();
    const got = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(VoiceStatusFile.parse(got)).toEqual({
      pid: process.pid,
      updatedAt: 7,
      phase: 'listening',
      mic: 'watching',
      enabled: true,
      muted: false,
      engines: { whisper: 'ready', piper: 'ready', wake: 'missing' },
      cpuFallback: true,
    });
    const raw = fs.readFileSync(file, 'utf8');
    for (const secret of ['segredo', 'texto livre', 'Fulano']) expect(raw).not.toContain(secret);
  });

  it('the throttle writes on its own after the interval; the temporary file goes where it is told', async () => {
    const file = path.join(dir, 'b', 'status.json');
    const tmpFile = path.join(dir, 'b', 'run', 'status.json.tmp');
    const w = new VoiceStatusWriter(file, { minIntervalMs: 20, tmpFile });
    w.write(state('speaking'), false);
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(file, 'utf8')).phase).toBe('speaking'));
    expect(fs.existsSync(tmpFile)).toBe(false);
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(['run', 'status.json']);
  });

  it('a write failure is logged, never thrown; the state is kept and written by the next flush that works', async () => {
    const blocker = path.join(dir, 'c');
    fs.writeFileSync(blocker, 'not a directory');
    const logs: string[] = [];
    const file = path.join(blocker, 'status.json');
    const w = new VoiceStatusWriter(file, { log: (m) => logs.push(m), tmpFile: path.join(dir, 'c-tmp', 'status.json.tmp') });
    w.write(state('thinking'), false);
    await w.flush();
    expect(logs).toEqual(['voice: status write failed']);
    // the obstacle goes away: the kept state is written
    fs.rmSync(blocker);
    fs.mkdirSync(blocker);
    await w.flush();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).phase).toBe('thinking');
    // nothing pending: a no-op
    await w.flush();
    expect(logs).toHaveLength(1);
  });

  it('a newer state written while a failed one waits wins', async () => {
    const file = path.join(dir, 'd', 'status.json');
    let fail = true;
    const w = new VoiceStatusWriter(file, {
      rename: async (a, b) => {
        if (fail) throw Object.assign(new Error('locked'), { code: 'EACCES' });
        await fs.promises.rename(a, b);
      },
    });
    w.write(state('thinking'), false);
    await w.flush();
    w.write(state('speaking'), false);
    fail = false;
    await w.flush();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).phase).toBe('speaking');
  });

  it('a rename refused with EPERM/EBUSY (a reader has the file open on Windows) is retried once', async () => {
    const file = path.join(dir, 'e', 'status.json');
    const codes: string[] = [];
    let calls = 0;
    const w = new VoiceStatusWriter(file, {
      retryDelayMs: 5,
      rename: async (a, b) => {
        calls++;
        if (calls === 1) {
          codes.push('EPERM');
          throw Object.assign(new Error('busy'), { code: 'EPERM' });
        }
        await fs.promises.rename(a, b);
      },
    });
    w.write(state('listening'), false);
    await w.flush();
    expect(calls).toBe(2);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).phase).toBe('listening');
  });

  it('a state the schema refuses is logged and dropped, never thrown', () => {
    const logs: string[] = [];
    const w = new VoiceStatusWriter(path.join(dir, 'f', 'status.json'), { log: (m) => logs.push(m) });
    expect(() => w.write({ ...state('sleeping'), phase: 'dreaming' } as unknown as VoiceState, false)).not.toThrow();
    expect(logs).toEqual(['voice: status refused']);
  });
});
