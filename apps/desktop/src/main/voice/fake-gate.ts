import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPlatform } from '@jarbas/platform';
import type { EngineSet } from './engines';
import type { TrainCommands } from './setup/train-runner';

/** Where the gate's directories come from (the real OS values by default; overridable in tests). */
export interface FakeGateDirs {
  tmpDir?: string;
  homeDir?: string;
  /** The platform's default Jarbas data dir (the user's real data). */
  defaultDataDir?: string;
}

/**
 * The real location of `p` with every symlink/junction resolved, also for a path not created yet (nearest existing
 * ancestor resolved, missing tail appended). Undefined when a component exists but cannot be resolved.
 */
export function realLocation(p: string): string | undefined {
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail);
    } catch {
      try {
        fs.lstatSync(cur);
        return undefined;
      } catch {
        // does not exist yet: try the parent
      }
      const parent = path.dirname(cur);
      if (parent === cur) return undefined;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}
const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
export function insideOrSame(parent: string, child: string): boolean {
  const rel = path.relative(fold(parent), fold(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * TEST ONLY switch (same rules as JARBAS_TEST_BRAIN=scripted): fake engines only with JARBAS_TEST_VOICE=fake AND a data
 * dir strictly inside the OS temp dir (real locations), never the real data dir, and never when the temp dir holds the
 * home dir.
 */
export function isFakeVoiceAllowed(env: NodeJS.ProcessEnv, dataDir: string, dirs: FakeGateDirs = {}): boolean {
  if (env.JARBAS_TEST_VOICE !== 'fake') return false;
  const tmp = realLocation(dirs.tmpDir ?? os.tmpdir());
  const home = realLocation(dirs.homeDir ?? os.homedir());
  const real = realLocation(dirs.defaultDataDir ?? getPlatform(process.platform, env).dataDir());
  const data = realLocation(dataDir);
  if (!tmp || !home || !real || !data) return false;
  if (insideOrSame(tmp, home)) return false;
  if (insideOrSame(real, data) || insideOrSame(data, real)) return false;
  return insideOrSame(tmp, data) && path.relative(fold(tmp), fold(data)) !== '';
}

/** The fake engines: the fixture scripts run by this very binary as Node (Electron with ELECTRON_RUN_AS_NODE). */
export function fakeEngineSet(fixturesDir: string): EngineSet {
  const node = { ELECTRON_RUN_AS_NODE: '1' };
  const script = (name: string) => path.join(fixturesDir, name);
  const model = (name: string) => path.join(fixturesDir, 'models', name);
  return {
    whisper: [
      { command: process.execPath, argsPrefix: [script('fake-whisper.mjs'), '--fake-variant=cuda'], variant: 'cuda', extraEnv: node },
      { command: process.execPath, argsPrefix: [script('fake-whisper.mjs')], variant: 'cpu', extraEnv: node },
    ],
    models: { tiny: model('ggml-tiny.bin'), base: model('ggml-base.bin'), small: model('ggml-small.bin'), medium: model('ggml-medium.bin') },
    piper: { command: process.execPath, argsPrefix: [script('fake-piper.mjs')], extraEnv: { ...node } },
    voices: {
      'pt_BR-faber-medium': { model: model('fake-voice.onnx'), sampleRate: 22_050 },
      'pt_BR-edresson-low': { model: model('fake-voice.onnx'), sampleRate: 22_050 },
    },
  };
}

/**
 * TEST ONLY: a fake Kokoro worker (fake-kokoro.mjs, same protocol as the fake Piper but 24 kHz), to add to a fake engine
 * set as `kokoro`. Not part of fakeEngineSet: Kokoro is optional, a plain fake run has none.
 */
export function fakeKokoroCommand(fixturesDir: string): NonNullable<EngineSet['kokoro']> {
  return { command: process.execPath, argsPrefix: [path.join(fixturesDir, 'fake-kokoro.mjs'), '--fake'], extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
}

/** The fake engine set, only inside the gate; undefined otherwise (then only the verified real engines may run). */
export function fakeEnginesIfAllowed(env: NodeJS.ProcessEnv, dataDir: string, fixturesDir: string, dirs: FakeGateDirs = {}): EngineSet | undefined {
  return isFakeVoiceAllowed(env, dataDir, dirs) ? fakeEngineSet(fixturesDir) : undefined;
}

/**
 * The fake trainer (Plan 3B.1): fake-pipeline.mjs run by this very binary as Node, in its own temporary folder
 * (never tools/wakeword: "apagar todos" must never touch the real training data from a test), with the repository's
 * jarbas.onnx as the "trained" model (a real ONNX the audio window can load). Callers use it only inside the gate.
 */
export function fakeTrainCommands(fixturesDir: string, model: string, wakewordDir: string): TrainCommands {
  fs.mkdirSync(wakewordDir, { recursive: true });
  const node = { ELECTRON_RUN_AS_NODE: '1' };
  const script = path.join(fixturesDir, 'fake-pipeline.mjs');
  return {
    pipeline: { command: process.execPath, argsPrefix: [script, '--fake-model', model], extraEnv: node },
    prepare: { command: process.execPath, argsPrefix: [script, '--prepare-env'], extraEnv: { ...node } },
    cwd: wakewordDir,
    envReady: () => true,
    available: () => true,
  };
}

/**
 * TEST ONLY: the e2e's stand-in for `~` (where the recordings folder goes): JARBAS_TEST_HOME, only inside the fake gate,
 * absolute, strictly inside the temp dir, and neither inside nor holding the data dir (real locations). Undefined
 * otherwise — then a fake run has no recordings folder at all (recording unavailable) instead of writing into the real
 * home.
 */
export function testHomeIfAllowed(env: NodeJS.ProcessEnv, dataDir: string, dirs: FakeGateDirs = {}): string | undefined {
  if (!isFakeVoiceAllowed(env, dataDir, dirs)) return undefined;
  const raw = env.JARBAS_TEST_HOME;
  if (!raw || !path.isAbsolute(raw)) return undefined;
  const tmp = realLocation(dirs.tmpDir ?? os.tmpdir());
  const home = realLocation(raw);
  const data = realLocation(dataDir);
  if (!tmp || !home || !data) return undefined;
  if (!insideOrSame(tmp, home) || path.relative(fold(tmp), fold(home)) === '') return undefined;
  if (insideOrSame(data, home) || insideOrSame(home, data)) return undefined;
  return home;
}
