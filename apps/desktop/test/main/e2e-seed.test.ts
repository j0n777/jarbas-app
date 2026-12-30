import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_VOICE_SETTINGS } from '@jarbas/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { AppearanceStore } from '../../src/main/appearance';
import { FirstRunStore } from '../../src/main/first-run';
import { VoicePrefs } from '../../src/main/voice/settings';

type SeedModule = { DEFAULT_VOICE_SETTINGS: unknown; seedVoiceSetupDone(dataDir: string): void; seedVoiceOnly(dataDir: string): void; seedFirstRunDone(dataDir: string): void; seedEffects3d(dataDir: string, mode: string): void };
const load = async () => (await import(/* @vite-ignore */ pathToFileURL(path.resolve(__dirname, '../e2e/seed-voice.mjs')).href)) as SeedModule;

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('the e2e seed (Plan 3B.1: every e2e but setup-check starts with setupDone)', () => {
  it('matches the protocol defaults and is a valid voice-settings.json', async () => {
    const mod = await load();
    expect(mod.DEFAULT_VOICE_SETTINGS).toEqual(DEFAULT_VOICE_SETTINGS);
    expect(VoicePrefs.safeParse({ enabled: false, muted: false, settings: mod.DEFAULT_VOICE_SETTINGS, setupDone: true }).success).toBe(true);
  });

  it('writes <dataDir>/desktop/voice-settings.json that the app reads as: voice off, defaults, setupDone', async () => {
    const mod = await load();
    const dataDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-seed-')), 'data');
    tmps.push(path.dirname(dataDir));
    mod.seedVoiceSetupDone(dataDir);
    const parsed = VoicePrefs.safeParse(JSON.parse(fs.readFileSync(path.join(dataDir, 'desktop', 'voice-settings.json'), 'utf8')));
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ enabled: false, muted: false, settings: DEFAULT_VOICE_SETTINGS, setupDone: true });
  });

  it('also writes <dataDir>/desktop/first-run.json that the FirstRunStore reads as done (Item 0); seedVoiceOnly does not', async () => {
    const mod = await load();
    const dataDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-seed-')), 'data');
    tmps.push(path.dirname(dataDir));
    mod.seedVoiceOnly(dataDir);
    expect(fs.existsSync(path.join(dataDir, 'desktop', 'first-run.json'))).toBe(false);
    mod.seedVoiceSetupDone(dataDir);
    expect(await new FirstRunStore(path.join(dataDir, 'desktop', 'first-run.json'), () => {}).load()).toEqual({ status: 'done' });
    const only = path.join(path.dirname(dataDir), 'only');
    mod.seedFirstRunDone(only);
    expect(await new FirstRunStore(path.join(only, 'desktop', 'first-run.json'), () => {}).load()).toEqual({ status: 'done' });
    expect(fs.existsSync(path.join(only, 'desktop', 'voice-settings.json'))).toBe(false);
  });

  it('seedEffects3d writes an appearance.json the app reads with that "Efeitos 3D" (the suites that look at the CSS orb seed desligado); seedVoiceSetupDone leaves appearance alone', async () => {
    const mod = await load();
    const dataDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-seed-')), 'data');
    tmps.push(path.dirname(dataDir));
    mod.seedVoiceSetupDone(dataDir);
    const file = path.join(dataDir, 'desktop', 'appearance.json');
    expect(fs.existsSync(file)).toBe(false);
    mod.seedEffects3d(dataDir, 'desligado');
    expect((await new AppearanceStore(file, () => {}).load()).effects3d).toBe('desligado');
    mod.seedEffects3d(dataDir, 'ligado');
    expect(await new AppearanceStore(file, () => {}).load()).toEqual({ mode: 'canvas', closeToTray: true, trayNoticed: false, effects3d: 'ligado', islandOnMinimize: true });
  });
});
