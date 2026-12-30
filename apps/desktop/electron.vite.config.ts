import path from 'node:path';
import react from '@vitejs/plugin-react';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { defineConfig } from 'electron-vite';
import { dropOrtWasm } from './drop-ort-wasm';

/** "0.7.0 · d8d7882" (a `+` after the hash when the tree has uncommitted changes); just the version outside git. */
function buildLabel(): string {
  const { version } = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as { version: string };
  try {
    const git = (args: string[]) => execFileSync('git', args, { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const hash = git(['rev-parse', '--short=7', 'HEAD']);
    const dirty = git(['status', '--porcelain', '--untracked-files=no']) !== '';
    return `${version} · ${hash}${dirty ? '+' : ''}`;
  } catch {
    return version;
  }
}
const define = { __JARBAS_BUILD__: JSON.stringify(buildLabel()) };

// Workspace packages ship TypeScript sources: bundle them into main (Electron cannot load .ts at runtime).
const workspace = ['@jarbas/client', '@jarbas/platform', '@jarbas/protocol', '@jarbas/voice'];

// electron-vite 5's `isolatedEntries` (needed by the two sandboxed preloads below) prints its progress with TTY-only
// cursor calls; a piped stdout (pnpm, CI, the e2e scripts) lacks them and the build crashes. Without a TTY they become
// no-ops (only the progress line is lost).
const stdout = process.stdout as unknown as Partial<Record<'clearLine' | 'cursorTo' | 'moveCursor', () => boolean>>;
for (const k of ['clearLine', 'cursorTo', 'moveCursor'] as const) if (typeof stdout[k] !== 'function') stdout[k] = () => true;

export default defineConfig({
  main: {
    define,
    build: {
      externalizeDeps: { exclude: workspace },
      rollupOptions: { input: { index: path.resolve(__dirname, 'src/main/index.ts') } },
    },
  },
  preload: {
    build: {
      // Sandboxed preload: one self-contained CommonJS file (no require of node_modules at runtime).
      externalizeDeps: false,
      // three sandboxed preloads: each must stay one standalone file (a shared chunk cannot be required in the sandbox)
      isolatedEntries: true,
      rollupOptions: {
        // `audio`: the hidden audio window's preload (window.jarbasAudio only); `aura`: the aura's read-only preload (Plan 3E)
        input: {
          index: path.resolve(__dirname, 'src/preload/index.ts'),
          audio: path.resolve(__dirname, 'src/audio/preload.ts'),
          // the hidden vision window's preload (window.jarbasVision only; the camera, opt-in)
          vision: path.resolve(__dirname, 'src/vision/preload.ts'),
          aura: path.resolve(__dirname, 'src/aura/preload.ts'),
          // the Computador bar window's preload (window.jarbasPc only)
          pcbar: path.resolve(__dirname, 'src/pcbar/preload.ts'),
        },
        external: ['electron'],
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    define,
    root: path.resolve(__dirname, 'src/renderer'),
    plugins: [react(), dropOrtWasm()],
    build: {
      rollupOptions: {
        input: {
          index: path.resolve(__dirname, 'src/renderer/index.html'),
          crash: path.resolve(__dirname, 'src/renderer/crash.html'),
          // the hidden audio window (its scripts live in src/audio; the AudioWorklet is a separate `?worker&url` asset)
          audio: path.resolve(__dirname, 'src/renderer/audio.html'),
          // the hidden vision window (camera, opt-in; its script lives in src/vision)
          vision: path.resolve(__dirname, 'src/renderer/vision.html'),
          // Plan 3E (system mode): the dock, the aura (one per display), one window per session, the dialogs window
          dock: path.resolve(__dirname, 'src/renderer/dock.html'),
          // the HUD (painel de comando): one window per display it fills, or the single-display overlay
          hud: path.resolve(__dirname, 'src/renderer/hud.html'),
          aura: path.resolve(__dirname, 'src/renderer/aura.html'),
          // island mode's pill: every other window put away
          island: path.resolve(__dirname, 'src/renderer/island.html'),
          session: path.resolve(__dirname, 'src/renderer/session.html'),
          dialogs: path.resolve(__dirname, 'src/renderer/dialogs.html'),
          // the Computador bar (above every window, both modes)
          pcbar: path.resolve(__dirname, 'src/renderer/pcbar.html'),
        },
      },
    },
    // the AudioWorklet module is loaded with addModule: one self-contained file, no imports
    worker: { format: 'iife' },
  },
});
