import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebPreferences } from 'electron';

/** Content Security Policy for the renderer: local scripts only, no network at all. Mirrored in renderer/index.html. */
export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; " +
  "object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

/** The window and taskbar icon: `<repo>/apps/desktop/resources/icon/jarbas.ico` (same root as voiceResourcesDir). */
export const appIconPath = (repoRoot: string): string => path.join(repoRoot, 'apps', 'desktop', 'resources', 'icon', 'jarbas.ico');

/** `devTools` is true only for dev/e2e runs (`!app.isPackaged`): a packaged build can never open DevTools. */
export function secureWebPreferences(preload: string, devTools = false): WebPreferences {
  return {
    preload,
    devTools,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    safeDialogs: true,
  };
}

/**
 * CSP of the hidden audio window: no network at all; 'wasm-unsafe-eval' only to compile onnxruntime-web's WASM
 * (never 'unsafe-eval'); the AudioWorklet module is a local script (worklets fall under script-src); no workers at all
 * (ORT runs with one thread and no proxy). Mirrored in renderer/audio.html.
 */
export const AUDIO_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'none'; connect-src 'none'; img-src 'none'; " +
  "style-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

/** The hidden window's own session (in memory: no "persist:"), the only one that may get the microphone. */
export const VOICE_PARTITION = 'jarbas-voice';

export function audioWebPreferences(preload: string, devTools = false): WebPreferences {
  return { ...secureWebPreferences(preload, devTools),backgroundThrottling: false, partition: VOICE_PARTITION };
}

/**
 * CSP of the hidden vision window (camera): no network at all. 'wasm-unsafe-eval' only to compile MediaPipe's WASM (never
 * 'unsafe-eval'); `blob:` only because main hands the WASM and its loader script over as bytes (a blob made in memory,
 * not a URL on the network); the camera is a MediaStream. Mirrored in renderer/vision.html.
 */
export const VISION_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'none'; connect-src blob:; img-src 'none'; " +
  "style-src 'none'; media-src mediastream: blob:; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

/** The vision window's own session (in memory), the only one that may get the camera, and only with the opt-in on. */
export const VISION_PARTITION = 'jarbas-vision';

export function visionWebPreferences(preload: string, devTools = false): WebPreferences {
  return { ...secureWebPreferences(preload, devTools), backgroundThrottling: false, partition: VISION_PARTITION };
}

export interface AppArgs {
  /** Daemon data directory (tests and manual checks); absent → the daemon's default. */
  dataDir?: string;
}

/** Reads the app's own switches from the full argv (Electron/Chromium switches and a forwarded "--" are tolerated). */
export function parseAppArgs(argv: readonly string[]): AppArgs {
  const out: AppArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    let value: string | undefined;
    if (a === '--data-dir') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) value = next;
      i++;
    } else if (a.startsWith('--data-dir=')) value = a.slice('--data-dir='.length);
    if (value) out.dataDir = path.resolve(value);
  }
  return out;
}

const DAEMON_ENTRY = ['apps', 'jarbasd', 'src', 'main.ts'];

/** The workspace root (holds pnpm-workspace.yaml and the daemon sources), searched upwards from `start`. */
export function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml')) && fs.existsSync(path.join(dir, ...DAEMON_ENTRY))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`não encontrei o código do jarbasd acima de ${start}`);
    dir = parent;
  }
}

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Variables that would change how a Node child behaves if inherited from the Electron process. */
/** The development daemon runs through `tsx`: a cold start (empty transpile cache, antivirus scan) has taken over 20 s. */
export const DAEMON_READY_TIMEOUT_MS = 60_000;
/** `JARBAS_DAEMON_READY_MS` (a positive number) lifts that limit for e2e runs on a saturated machine; invalid values are ignored. */
export function daemonReadyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.JARBAS_DAEMON_READY_MS);
  return Number.isFinite(n) && n >= DAEMON_READY_TIMEOUT_MS && n <= 600_000 ? n : DAEMON_READY_TIMEOUT_MS;
}
const STRIP_ENV =['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'ELECTRON_ENABLE_LOGGING'];

/**
 * Development launch of jarbasd: the system Node (the one pnpm runs with when available, else `node` on PATH) with tsx,
 * from the repo root, tied to our stdin (`--exit-on-stdin-close`) so it dies with the app.
 */
export function daemonSpawnSpec(o: { repoRoot: string; dataDir?: string; env: NodeJS.ProcessEnv }): SpawnSpec {
  const pnpmNode = o.env.npm_node_execpath;
  const command = pnpmNode && path.isAbsolute(pnpmNode) ? pnpmNode : 'node';
  const env: NodeJS.ProcessEnv = { ...o.env };
  for (const k of STRIP_ENV) delete env[k];
  return {
    command,
    args: [
      '--disable-warning=ExperimentalWarning',
      '--import',
      'tsx',
      path.join(o.repoRoot, ...DAEMON_ENTRY),
      '--exit-on-stdin-close',
      ...(o.dataDir ? ['--data-dir', o.dataDir] : []),
    ],
    cwd: o.repoRoot,
    env,
  };
}

function filePath(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === 'file:' ? path.resolve(fileURLToPath(u)) : undefined;
  } catch {
    return undefined;
  }
}

/** Requests the renderer session may make: files under the built renderer dir, plus devtools when not packaged. */
export function isAllowedRequest(url: string, rendererDir: string, packaged: boolean): boolean {
  if (url.startsWith('devtools:')) return !packaged;
  const p = filePath(url);
  if (!p) return false;
  const rel = path.relative(path.resolve(rendererDir), p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Whether `url` is our renderer page (same file path; query/hash ignored). */
export function isRendererUrl(url: string, rendererUrl: string): boolean {
  const a = filePath(url);
  const b = filePath(rendererUrl);
  return a !== undefined && b !== undefined && (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
}

/** At most `max` events per `windowMs` (renderer crash reloads). */
export class CrashLimiter {
  #times: number[] = [];
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  allow(): boolean {
    const t = this.now();
    this.#times = this.#times.filter((x) => t - x < this.windowMs);
    if (this.#times.length >= this.max) return false;
    this.#times.push(t);
    return true;
  }
}
