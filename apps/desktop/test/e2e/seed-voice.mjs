// Shared by the e2e scripts (Plan 3B.1, Item 0). A fresh data dir is a first run, and the guided first run ("Primeiros
// passos") would open by itself on the first connection: its modal would get in the way of every other check. So every
// e2e except first-run-check.mjs writes first-run.json (status done) first. The voice assistant no longer opens by itself
// (the tutorial offers it at its end), but the voice-settings.json seed stays: it keeps the voice off with the
// protocol's defaults (kept equal to packages/protocol DEFAULT_VOICE_SETTINGS — apps/desktop/test/main/e2e-seed.test.ts
// checks it) and setupDone, exactly as before. setup-check.mjs seeds only the first run.
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_VOICE_SETTINGS = Object.freeze({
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

/** `<dataDir>/desktop/` — `--data-dir` puts Electron's userData in `<dataDir>/desktop`. */
function desktopDir(dataDir) {
  const dir = path.join(dataDir, 'desktop');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** `<dataDir>/desktop/first-run.json`: the guided first run already done (what FirstRunStore reads as `done`). */
export function seedFirstRunDone(dataDir) {
  fs.writeFileSync(path.join(desktopDir(dataDir), 'first-run.json'), `${JSON.stringify({ version: 1, status: 'done' }, null, 2)}\n`);
}

/** `<dataDir>/desktop/voice-settings.json` only (voice off, defaults, setupDone) — first-run-check.mjs uses this one. */
export function seedVoiceOnly(dataDir) {
  fs.writeFileSync(path.join(desktopDir(dataDir), 'voice-settings.json'), `${JSON.stringify({ enabled: false, muted: false, settings: DEFAULT_VOICE_SETTINGS, setupDone: true }, null, 2)}\n`);
}

/**
 * `<dataDir>/desktop/appearance.json` with "Efeitos 3D" set (canvas mode, the file's other defaults). The e2e suites that look at the CSS
 * orb (dock, voice, memory) call it with `desligado`; core3d-check.mjs seeds `ligado`.
 */
export function seedEffects3d(dataDir, mode) {
  fs.writeFileSync(path.join(desktopDir(dataDir), 'appearance.json'), `${JSON.stringify({ mode: 'canvas', closeToTray: true, trayNoticed: false, effects3d: mode }, null, 2)}\n`);
}

/** Both seeds: every e2e but first-run-check.mjs and setup-check.mjs starts with the voice set up and the first run done. */
export function seedVoiceSetupDone(dataDir) {
  seedVoiceOnly(dataDir);
  seedFirstRunDone(dataDir);
}
