import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fakeEngineSet, fakeEnginesIfAllowed, fakeTrainCommands, isFakeVoiceAllowed, realLocation, testHomeIfAllowed } from '../../src/main/voice/fake-gate';
import { runDirOf, runOnce } from '../../src/main/voice/runner';
import { encodeWav } from '@jarbas/voice';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-gate-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const fixtures = path.resolve(__dirname, '../fixtures/voice');

describe('JARBAS_TEST_VOICE=fake gate', () => {
  it('only with the switch and a data dir inside the temp dir (never the real one)', () => {
    const real = path.join(tmp, 'real-appdata', 'Jarbas');
    const data = path.join(tmp, 'data');
    const dirs = { defaultDataDir: real };
    expect(isFakeVoiceAllowed({ JARBAS_TEST_VOICE: 'fake' }, data, dirs)).toBe(true);
    expect(isFakeVoiceAllowed({}, data, dirs)).toBe(false);
    expect(isFakeVoiceAllowed({ JARBAS_TEST_VOICE: 'real' }, data, dirs)).toBe(false);
    expect(isFakeVoiceAllowed({ JARBAS_TEST_VOICE: 'FAKE' }, data, dirs)).toBe(false);
    expect(isFakeVoiceAllowed({ JARBAS_TEST_VOICE: 'fake' }, os.homedir(), dirs)).toBe(false);
    expect(isFakeVoiceAllowed({ JARBAS_TEST_VOICE: 'fake' }, os.tmpdir(), dirs)).toBe(false);
    expect(isFakeVoiceAllowed({ JARBAS_TEST_VOICE: 'fake' }, real, dirs)).toBe(false);
    expect(isFakeVoiceAllowed({ JARBAS_TEST_VOICE: 'fake' }, path.join(real, 'sub'), dirs)).toBe(false);
    // a temp dir that holds the home dir makes nothing "temporary"
    expect(isFakeVoiceAllowed({ JARBAS_TEST_VOICE: 'fake' }, data, { ...dirs, tmpDir: tmp, homeDir: path.join(tmp, 'home') })).toBe(false);
  });

  it('a link inside the temp dir pointing outside it is judged by its real location', () => {
    // the gate's temp dir is overridden to <tmp>/t; <tmp>/outside plays a directory outside it
    const fakeTmp = fs.mkdtempSync(path.join(tmp, 't-'));
    const outside = fs.mkdtempSync(path.join(tmp, 'outside-'));
    const link = path.join(fakeTmp, 'link');
    const dirs = { tmpDir: fakeTmp, homeDir: path.join(tmp, 'home'), defaultDataDir: path.join(tmp, 'real') };
    expect(isFakeVoiceAllowed({ JARBAS_TEST_VOICE: 'fake' }, path.join(fakeTmp, 'data'), dirs)).toBe(true);
    try {
      fs.symlinkSync(outside, link, 'junction');
    } catch {
      return; // no privilege to create links here: nothing to check
    }
    expect(isFakeVoiceAllowed({ JARBAS_TEST_VOICE: 'fake' }, path.join(link, 'data'), dirs)).toBe(false);
  });

  it('the fake engine set runs the fixture scripts through the current Node/Electron binary', () => {
    const set = fakeEngineSet(fixtures);
    expect(set.whisper.map((w) => w.variant)).toEqual(['cuda', 'cpu']);
    expect(set.whisper[0]!.command).toBe(process.execPath);
    expect(set.whisper[0]!.argsPrefix).toEqual([path.join(fixtures, 'fake-whisper.mjs'), '--fake-variant=cuda']);
    expect(set.whisper[0]!.extraEnv).toEqual({ ELECTRON_RUN_AS_NODE: '1' });
    expect(set.models.small).toBe(path.join(fixtures, 'models', 'ggml-small.bin'));
    expect(set.piper?.argsPrefix).toEqual([path.join(fixtures, 'fake-piper.mjs')]);
    expect(set.voices['pt_BR-faber-medium']).toEqual({ model: path.join(fixtures, 'models', 'fake-voice.onnx'), sampleRate: 22_050 });
  });

  it('the fake engines are handed out only inside the gate', () => {
    const real = path.join(tmp, 'real-appdata', 'Jarbas');
    expect(fakeEnginesIfAllowed({ JARBAS_TEST_VOICE: 'fake' }, path.join(tmp, 'data'), fixtures, { defaultDataDir: real })).toEqual(fakeEngineSet(fixtures));
    expect(fakeEnginesIfAllowed({}, path.join(tmp, 'data'), fixtures, { defaultDataDir: real })).toBeUndefined();
    expect(fakeEnginesIfAllowed({ JARBAS_TEST_VOICE: 'fake' }, os.homedir(), fixtures, { defaultDataDir: real })).toBeUndefined();
  });

  it('the fake whisper really runs: the tiny model gets half the words, the CUDA variant fails while marked broken', async () => {
    const voiceDir = fs.mkdtempSync(path.join(tmp, 'voice-'));
    const cwd = runDirOf(voiceDir, 'whisper');
    // the fakes read their markers from <voiceDir>/run/ (two levels above their fresh per-spawn cwd)
    const markers = path.join(voiceDir, 'run');
    fs.mkdirSync(markers, { recursive: true });
    fs.writeFileSync(path.join(markers, 'fake-transcript.txt'), 'um dois três quatro');
    const set = fakeEngineSet(fixtures);
    const run = (variant: 0 | 1, model: string) =>
      runOnce(
        { command: set.whisper[variant]!.command, args: [...set.whisper[variant]!.argsPrefix, '-m', model, '-f', '-', '-of', 'out', '-l', 'pt', '-nt'], cwd, extraEnv: set.whisper[variant]!.extraEnv },
        { stdin: encodeWav(new Int16Array(160)), timeoutMs: 15_000 },
      );
    expect((await run(1, set.models.tiny!)).stdout.trim()).toBe('um dois');
    const cuda = await run(0, set.models.small!);
    expect(cuda.stdout.trim()).toBe('um dois três quatro');
    expect(cuda.stderr).toContain('CUDA0');
    fs.writeFileSync(path.join(markers, 'fake-cuda-broken'), '');
    expect((await run(0, set.models.small!)).code).toBe(1);
  });
});

describe('Plan 3B.1: the fake trainer and the test home', () => {
  it('fakeTrainCommands runs fake-pipeline.mjs through this binary, in its own folder', () => {
    const ww = path.join(tmp, 'fake-wakeword');
    const model = path.join(tmp, 'jarbas.onnx');
    const c = fakeTrainCommands(fixtures, model, ww);
    expect(c.pipeline).toEqual({ command: process.execPath, argsPrefix: [path.join(fixtures, 'fake-pipeline.mjs'), '--fake-model', model], extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
    expect(c.prepare?.argsPrefix).toEqual([path.join(fixtures, 'fake-pipeline.mjs'), '--prepare-env']);
    expect(c.cwd).toBe(ww);
    expect(fs.existsSync(ww)).toBe(true);
    expect(c.envReady() && c.available()).toBe(true);
  });

  it('JARBAS_TEST_HOME only inside the fake gate, inside the temp dir, outside the data dir', () => {
    const dirs = { defaultDataDir: path.join(tmp, 'real-appdata', 'Jarbas') };
    const data = path.join(tmp, 'h-data');
    const home = path.join(tmp, 'h-home');
    const env = { JARBAS_TEST_VOICE: 'fake', JARBAS_TEST_HOME: home };
    expect(testHomeIfAllowed(env, data, dirs)).toBe(realLocation(home));
    expect(testHomeIfAllowed({ JARBAS_TEST_HOME: home }, data, dirs)).toBeUndefined();
    expect(testHomeIfAllowed({ JARBAS_TEST_VOICE: 'fake' }, data, dirs)).toBeUndefined();
    expect(testHomeIfAllowed({ ...env, JARBAS_TEST_HOME: os.homedir() }, data, dirs)).toBeUndefined();
    expect(testHomeIfAllowed({ ...env, JARBAS_TEST_HOME: os.tmpdir() }, data, dirs)).toBeUndefined();
    expect(testHomeIfAllowed({ ...env, JARBAS_TEST_HOME: path.join(data, 'home') }, data, dirs)).toBeUndefined();
    expect(testHomeIfAllowed({ ...env, JARBAS_TEST_HOME: 'relativo' }, data, dirs)).toBeUndefined();
    // a data dir inside the test home is refused too (the recordings would sit next to it)
    expect(testHomeIfAllowed({ ...env, JARBAS_TEST_HOME: tmp }, data, dirs)).toBeUndefined();
  });
});
