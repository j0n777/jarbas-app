import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { AUDIO_CSP, CSP, CrashLimiter, audioWebPreferences, daemonSpawnSpec, findRepoRoot, isAllowedRequest, isRendererUrl, parseAppArgs, secureWebPreferences } from '../../src/main/config';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');

describe('parseAppArgs', () => {
  it('reads --data-dir in both forms, after a forwarded "--" and among Chromium switches', () => {
    expect(parseAppArgs(['electron.exe', '.', '--', '--data-dir', 'C:\\tmp\\x']).dataDir).toBe(path.resolve('C:\\tmp\\x'));
    expect(parseAppArgs(['electron.exe', '.', '--inspect', '--data-dir=/tmp/y']).dataDir).toBe(path.resolve('/tmp/y'));
    expect(parseAppArgs(['electron.exe', '.']).dataDir).toBeUndefined();
    expect(parseAppArgs(['electron.exe', '.', '--data-dir']).dataDir).toBeUndefined();
    expect(parseAppArgs(['electron.exe', '.', '--data-dir', '--other']).dataDir).toBeUndefined();
  });
});

describe('findRepoRoot', () => {
  it('walks up to the workspace root that contains the daemon', () => {
    expect(findRepoRoot(here)).toBe(repo);
    expect(findRepoRoot(path.join(repo, 'apps', 'desktop', 'out', 'main'))).toBe(repo);
  });

  it('fails clearly outside the repo', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-root-'));
    try {
      expect(() => findRepoRoot(tmp)).toThrow(/jarbasd/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('daemonSpawnSpec', () => {
  it('runs the daemon from source with system node + tsx, tied to our stdin', () => {
    const spec = daemonSpawnSpec({ repoRoot: repo, dataDir: 'D:\\data', env: { npm_node_execpath: process.execPath, ELECTRON_RUN_AS_NODE: '1', PATH: 'x' } });
    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toEqual([
      '--disable-warning=ExperimentalWarning',
      '--import',
      'tsx',
      path.join(repo, 'apps', 'jarbasd', 'src', 'main.ts'),
      '--exit-on-stdin-close',
      '--data-dir',
      'D:\\data',
    ]);
    expect(spec.cwd).toBe(repo);
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(spec.env.PATH).toBe('x');
  });

  it('falls back to node on PATH and omits --data-dir when not given; ignores a relative node override', () => {
    const spec = daemonSpawnSpec({ repoRoot: repo, env: { npm_node_execpath: 'node.exe' } });
    expect(spec.command).toBe('node');
    expect(spec.args).not.toContain('--data-dir');
  });
});

describe('window hardening', () => {
  it('turns DevTools off unless dev/e2e asks for them (packaged builds pass false)', () => {
    expect(secureWebPreferences('/p/preload.cjs').devTools).toBe(false);
    expect(secureWebPreferences('/p/preload.cjs', false).devTools).toBe(false);
    expect(secureWebPreferences('/p/preload.cjs', true).devTools).toBe(true);
    expect(audioWebPreferences('/p/audio.cjs').devTools).toBe(false);
    expect(audioWebPreferences('/p/audio.cjs', true).devTools).toBe(true);
  });

  it('uses the strict web preferences', () => {
    expect(secureWebPreferences('/p/preload.cjs')).toMatchObject({
      preload: '/p/preload.cjs',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    });
  });

  it('has the required CSP', () => {
    expect(CSP.startsWith("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none';")).toBe(true);
    expect(CSP).toContain("object-src 'none'");
    expect(CSP).not.toContain('unsafe-eval');
    const html = fs.readFileSync(path.join(here, '../../src/renderer/index.html'), 'utf8');
    const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html);
    expect(meta?.[1]).toBe(CSP); // single source: the meta tag mirrors the constant exactly
    const crash = fs.readFileSync(path.join(here, '../../src/renderer/crash.html'), 'utf8');
    expect(/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(crash)?.[1]).toBe(CSP);
    expect(crash).not.toMatch(/<script/i);
  });

  it('the hidden audio page mirrors AUDIO_CSP exactly (no network, no workers, WASM only)', () => {
    const html = fs.readFileSync(path.join(here, '../../src/renderer/audio.html'), 'utf8');
    expect(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1]).toBe(AUDIO_CSP);
    expect(AUDIO_CSP).toContain("worker-src 'none'");
    expect(AUDIO_CSP).toContain("connect-src 'none'");
  });

  it('only loads files from the built renderer directory (devtools only unpackaged)', () => {
    const dir = path.resolve('/app/out/renderer');
    const f = (p: string) => pathToFileURL(path.join(dir, p)).href;
    expect(isAllowedRequest(f('index.html'), dir, false)).toBe(true);
    expect(isAllowedRequest(f('assets/index-1.js'), dir, true)).toBe(true);
    expect(isAllowedRequest(pathToFileURL(path.resolve('/app/out/main/index.js')).href, dir, false)).toBe(false);
    expect(isAllowedRequest(pathToFileURL(path.resolve('/etc/passwd')).href, dir, false)).toBe(false);
    expect(isAllowedRequest(`${pathToFileURL(dir).href}/../main/index.js`, dir, false)).toBe(false);
    expect(isAllowedRequest(pathToFileURL(`${dir}-evil/x.js`).href, dir, false)).toBe(false);
    expect(isAllowedRequest('https://example.com/', dir, false)).toBe(false);
    expect(isAllowedRequest('data:text/html,x', dir, false)).toBe(false);
    expect(isAllowedRequest('devtools://devtools/x', dir, false)).toBe(true);
    expect(isAllowedRequest('devtools://devtools/x', dir, true)).toBe(false);
  });

  it('recognises our renderer page by file path only', () => {
    const page = pathToFileURL(path.resolve('/app/out/renderer/index.html')).href;
    expect(isRendererUrl(page, page)).toBe(true);
    expect(isRendererUrl(`${page}#x`, page)).toBe(true);
    expect(isRendererUrl(pathToFileURL(path.resolve('/app/out/renderer/other.html')).href, page)).toBe(false);
    expect(isRendererUrl('https://evil/index.html', page)).toBe(false);
    expect(isRendererUrl('not a url', page)).toBe(false);
  });
});

describe('CrashLimiter', () => {
  it('allows 5 reloads per minute, then refuses', () => {
    let now = 0;
    const l = new CrashLimiter(5, 60_000, () => now);
    for (let i = 0; i < 5; i++) expect(l.allow()).toBe(true);
    expect(l.allow()).toBe(false);
    now = 60_001;
    expect(l.allow()).toBe(true);
  });
});
