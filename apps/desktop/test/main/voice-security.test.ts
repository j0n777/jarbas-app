/**
 * Plan 3B Task 14 — security review (spec §5), main's side: the hidden window's channel, the renderer allowlist, the
 * window and session lock-down, the children (argv, shell, env, cwd), the downloader's redirect handling, what Piper is
 * given, and that the audit / status.json / disk never hold text or audio. Fake engines only (JARBAS_TEST_VOICE rules).
 */
import { type spawn as Spawn, spawn as realSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { BrainSayResult, VoiceEventName, VoiceState } from '@jarbas/protocol';
import { type VoiceItemSpec, WHISPER_STDOUT_MAX, normalizeForSpeech, requestPhrase, splitSentences } from '@jarbas/voice';
import type { IpcMainEvent } from 'electron';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUDIO_CSP, CSP, audioWebPreferences, isAllowedRequest } from '../../src/main/config';
import { DownloadError, type FetchLike, downloadItem } from '../../src/main/voice/downloader';
import { resolveEngines } from '../../src/main/voice/engines';
import { fakeEngineSet } from '../../src/main/voice/fake-gate';
import { PIPER_LINE_MAX, piperLine } from '../../src/main/voice/piper';
import { childEnv, killAllChildren, runOnce } from '../../src/main/voice/runner';
import { VoiceService } from '../../src/main/voice/voice-service';
import { WhisperEngine, whisperArgs } from '../../src/main/voice/whisper';
import { routeAudioMessage } from '../../src/main/voice/wiring';
import { AudioToMain, MainToAudio } from '../../src/shared/audio-ipc';
import { RENDERER_REQUEST_TYPES, RendererToMain } from '../../src/shared/ipc';

// ── a minimal Electron for AudioWindow (the hidden window's sender check) ──────────────────────────────────────────
const h = vi.hoisted(() => {
  let nextId = 100;
  class FakeWebContents {
    readonly id = nextId++;
    destroyed = false;
    mainFrame = { url: '' };
    on() {
      return this;
    }
    setWindowOpenHandler() {}
    isDestroyed() {
      return this.destroyed;
    }
    send() {}
  }
  const windows: FakeWindow[] = [];
  class FakeWindow {
    readonly webContents = new FakeWebContents();
    destroyed = false;
    constructor(readonly options: unknown) {
      windows.push(this);
    }
    removeMenu() {}
    on() {}
    loadFile() {
      return Promise.resolve();
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.webContents.destroyed = true;
    }
  }
  const session = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    webRequest: { onHeadersReceived() {}, onBeforeRequest() {} },
  };
  return { FakeWindow, FakeWebContents, session, windows };
});
vi.mock('electron', () => ({ BrowserWindow: h.FakeWindow, session: { fromPartition: () => h.session } }));
const { AudioWindow } = await import('../../src/main/voice/audio-window');

const here = path.dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => fs.readFileSync(path.join(here, '../../src', rel), 'utf8');
const fixtures = path.resolve(here, '../fixtures/voice');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarbas-voice-sec-'));
afterAll(() => {
  killAllChildren();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// ── 1. the hidden window's channel ────────────────────────────────────────────────────────────────────────────────
describe('audio channel: only the hidden window, only the strict schema (controller ruling 2)', () => {
  const route = (raw: unknown, sender: 'audio' | 'main' = 'audio') => {
    const got: AudioToMain[] = [];
    routeAudioMessage({ tag: sender } as unknown as IpcMainEvent, raw, {
      isAudioSender: (e) => (e as unknown as { tag: string }).tag === 'audio',
      onAudio: (m) => void got.push(m),
      log: () => {},
    });
    return got;
  };
  const wake = { type: 'wake', by: 'clap', peakDb: -8, outputDb: -120 };

  it('no request type exists on the audio channel: nothing there can reach the daemon or the settings', () => {
    for (const m of [
      { type: 'request', id: 'x', req: { type: 'brain_say', text: 'confirmo 1 destrutivo' } },
      { type: 'brain_say', text: 'oi' },
      { type: 'voice_event', event: 'wake', detail: { by: 'clap' } },
      { type: 'voice_set', enabled: false },
      { type: 'voice_download', item: 'piper' },
      { type: 'transcript', text: 'confirmo 1' },
    ]) {
      expect(route(m), JSON.stringify(m)).toEqual([]);
    }
  });

  it('a valid message from any other sender is dropped (the main renderer included)', () => {
    expect(route(wake, 'main')).toEqual([]);
    expect(route({ type: 'pcm', samples: new Int16Array(512), prob: 0.9 }, 'main')).toEqual([]);
    expect(route(wake)).toHaveLength(1);
  });

  it('malformed, oversized and non-finite messages are dropped', () => {
    for (const m of [
      { ...wake, peakDb: Number.NaN },
      { ...wake, outputDb: Number.NaN },
      { ...wake, peakDb: Number.POSITIVE_INFINITY },
      { ...wake, outputDb: Number.NEGATIVE_INFINITY },
      { ...wake, peakDb: 21 },
      { ...wake, by: 'voice' },
      { ...wake, text: 'confirmo 3' },
      { type: 'levels', db: Number.NaN },
      { type: 'levels', db: 1e9 },
      { type: 'pcm', samples: new Int16Array(513), prob: 0.5 },
      { type: 'pcm', samples: new Int16Array(16_000), prob: 0.5 },
      { type: 'pcm', samples: new Int16Array(1 << 20), prob: 0.5 },
      { type: 'pcm', samples: new Float32Array(512), prob: 0.5 },
      { type: 'pcm', samples: Array.from({ length: 512 }, () => 0), prob: 0.5 },
      { type: 'pcm', samples: new Int16Array(512), prob: Number.NaN },
      { type: 'pcm', samples: new Int16Array(512), prob: 2 },
      { type: 'pcm', samples: new Int16Array(512) },
      { type: 'devices', inputs: Array.from({ length: 33 }, (_, i) => ({ id: `d${i}`, label: 'x' })), outputs: [] },
      { type: 'error', code: 'anything' },
      { type: 'hello', extra: 1 },
      null,
      'wake',
      42,
    ]) {
      expect(route(m), String((m as { type?: string })?.type)).toEqual([]);
    }
  });

  it('AudioWindow.isAudioSender: its own main frame showing audio.html only', () => {
    const html = process.platform === 'win32' ? 'C:\\r\\audio.html' : '/r/audio.html';
    const aw = new AudioWindow({ preload: 'p.cjs', html, rendererDir: path.dirname(html), packaged: true, log: () => {}, onGone: () => {} });
    const ev = (sender: unknown, frame: unknown) => ({ sender, senderFrame: frame }) as unknown as IpcMainEvent;
    expect(aw.isAudioSender(ev({}, {}))).toBe(false); // no window yet
    aw.open();
    const wc = h.windows.at(-1)!.webContents;
    wc.mainFrame.url = pathToFileURL(html).href;
    expect(aw.isAudioSender(ev(wc, wc.mainFrame))).toBe(true);
    expect(aw.isAudioSender(ev(wc, { url: wc.mainFrame.url }))).toBe(false); // a subframe with the same page
    expect(aw.isAudioSender(ev(wc, null))).toBe(false);
    const other = new h.FakeWebContents();
    other.mainFrame.url = wc.mainFrame.url;
    expect(aw.isAudioSender(ev(other, other.mainFrame))).toBe(false); // another web contents (the main window)
    wc.mainFrame.url = pathToFileURL(path.join(path.dirname(html), 'index.html')).href;
    expect(aw.isAudioSender(ev(wc, wc.mainFrame))).toBe(false); // navigated away from audio.html
    wc.mainFrame.url = 'https://evil.example/audio.html';
    expect(aw.isAudioSender(ev(wc, wc.mainFrame))).toBe(false);
    wc.mainFrame.url = pathToFileURL(html).href;
    aw.close();
    expect(aw.isAudioSender(ev(wc, wc.mainFrame))).toBe(false); // closed
  });
});

// ── 2. the renderer allowlist ─────────────────────────────────────────────────────────────────────────────────────
describe('renderer allowlist (controller ruling 6)', () => {
  it('no voice_event, no shutdown/pairing/permission/remove_project from the renderer', () => {
    for (const t of ['voice_event', 'shutdown', 'pair_request', 'respond_permission', 'remove_project']) {
      expect(RENDERER_REQUEST_TYPES as readonly string[]).not.toContain(t);
      expect(RendererToMain.safeParse({ type: 'request', id: 'x', req: { type: t } }).success, t).toBe(false);
    }
    expect(RendererToMain.safeParse({ type: 'request', id: 'x', req: { type: 'voice_event', event: 'wake', detail: { by: 'clap' } } }).success).toBe(false);
  });

  it('brain_say from the renderer can never claim to be spoken', () => {
    expect(RendererToMain.safeParse({ type: 'request', id: 'x', req: { type: 'brain_say', text: 'confirmo 1' } }).success).toBe(true);
    for (const origin of ['voice', 'typed', undefined, null]) {
      expect(RendererToMain.safeParse({ type: 'request', id: 'x', req: { type: 'brain_say', text: 'confirmo 1', origin } }).success, String(origin)).toBe(false);
    }
  });

  it('the renderer names only a table item to download (no URL, no path) and only voice settings', () => {
    for (const m of [
      { type: 'voice_download', item: 'piper', url: 'https://evil.example/piper.zip' },
      { type: 'voice_download', item: 'C:\\Windows\\x' },
      { type: 'voice_download', item: '..' },
      { type: 'voice_download', item: '../../engines/x' },
      { type: 'voice_download', item: 'x'.repeat(200) },
      { type: 'voice_set', settings: { whisperModel: 'small' }, dataDir: 'C:\\' },
      { type: 'voice_set', settings: { whisperModel: 'small', url: 'https://x' } },
      { type: 'voice_set', settings: { voice: '../../evil' } },
      { type: 'voice_set', settings: { whisperModel: 'tiny' } },
      { type: 'voice_set', autonomy: 'autonomo_total' },
      { type: 'voice_stop_speaking', text: 'x' },
    ]) {
      expect(RendererToMain.safeParse(m).success, JSON.stringify(m)).toBe(false);
    }
  });
});

// ── 3. windows, sessions and pages ────────────────────────────────────────────────────────────────────────────────
describe('windows and sessions (controller ruling 6)', () => {
  const index = src('main/index.ts');

  it('CSP strings are pinned (renderer and hidden window)', () => {
    expect(CSP).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(AUDIO_CSP).toBe(
      "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'none'; connect-src 'none'; img-src 'none'; style-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'",
    );
    const meta = fs.readFileSync(path.join(here, '../../src/renderer/audio.html'), 'utf8');
    expect(meta).toContain(AUDIO_CSP);
  });

  it('the main window (default session) is denied every permission, the microphone included', () => {
    expect(index).toMatch(/s\.setPermissionRequestHandler\(\(_wc, _permission, callback\) => callback\(false\)\)/);
    expect(index).toMatch(/s\.setPermissionCheckHandler\(\(\) => false\)/);
    expect(index).toMatch(/s\.setDevicePermissionHandler\(\(\) => false\)/);
  });

  it('the hidden window: sandboxed, isolated, its own partition; no node, no webview', () => {
    const p = audioWebPreferences('p.cjs');
    expect(p).toMatchObject({ contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInWorker: false, webviewTag: false, webSecurity: true, partition: 'jarbas-voice' });
    expect(p.partition?.startsWith('persist:')).toBe(false);
  });

  it('every web contents: window.open denied, navigation and redirects blocked, frames only from their own allowlist', () => {
    expect(index).toMatch(/contents\.setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
    expect(index).toMatch(/contents\.on\('will-navigate', \(e\) => e\.preventDefault\(\)\)/);
    expect(index).toMatch(/contents\.on\('will-redirect', \(e\) => e\.preventDefault\(\)\)/);
    // a <webview> attaches only from the canvas window and only after hardenWebview (partition forced, no preload, no node);
    // its guest page is the one contents with its own rules (guardGuest: web addresses only, no permissions, no downloads)
    expect(index).toMatch(/contents\.on\('will-attach-webview', \(e, webPreferences, params\) => \{\s*const canvas = windows\?\.identify\(contents\.id, contents\.getURL\(\), true\)\?\.kind === 'canvas';\s*if \(!canvas \|\| !hardenWebview\(webPreferences, params\)\) e\.preventDefault\(\);/);
    expect(index).toContain("if (contents.getType() === 'webview') return guardGuest(contents);");
    // Plan 3E: the audio window its page; every Jarbas window its own page (WindowManager.pagesFor); anything else none
    expect(index).toContain('const pages = contents.id === audioWin?.webContentsId ? [audioUrl] : contents.id === visionWin?.webContentsId ? [visionUrl] : (windows?.pagesFor(contents.id) ?? []);');
  });

  it('no devtools: nothing opens them, and a packaged app refuses devtools: requests', () => {
    for (const f of ['main/index.ts', 'main/voice/audio-window.ts', 'main/bridge.ts', 'main/voice/voice-service.ts']) expect(src(f)).not.toMatch(/openDevTools|devTools:\s*true/);
    expect(isAllowedRequest('devtools://devtools/bundled/inspector.html', '/r', true)).toBe(false);
  });

  it('quit: children killed and the hidden window closed on will-quit and on exit', () => {
    const willQuit = index.slice(index.indexOf("app.on('will-quit'"));
    expect(willQuit.slice(0, 200)).toContain('killAllChildren();');
    expect(willQuit.slice(0, 200)).toContain('audioWin?.close();');
    expect(index).toMatch(/process\.on\('exit', \(\) => \{[^}]*killAllChildren\(\);/);
  });
});

// ── 4. children ───────────────────────────────────────────────────────────────────────────────────────────────────
describe('children (controller ruling 4)', () => {
  it('only the runner spawns (one launch for whisper, piper and tar), never with a shell', () => {
    const dir = path.join(here, '../../src/main/voice');
    // every file under main/voice, subfolders too (Plan 3B.1: setup/)
    const files = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile());
    expect(files).toContain(path.join('setup', 'train-runner.ts'));
    for (const f of files) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      if (f === 'runner.ts') continue;
      expect(text, f).not.toMatch(/node:child_process|\bexecSync\b|\bexecFile\b|\bspawnSync\b/);
    }
    const runner = src('main/voice/runner.ts');
    expect(runner.match(/spawnFn\(/g)).toHaveLength(1);
    expect(runner).toMatch(/shell: false/);
    expect(runner).not.toMatch(/shell: true/);
  });

  it('the one spawnSync is System32 taskkill (tree kill): no shell, fixed cwd, the minimal env (never JARBAS_*)', () => {
    const runner = src('main/voice/runner.ts');
    expect(runner.match(/\bspawnSync\(/g)).toHaveLength(1);
    expect(runner.match(/\bexecSync\b|\bexecFile\b|\bexec\(/g)).toBeNull();
    // the call and its options object, up to the closing `});`
    const call = /spawnSync\((\w+), \[[^\]]*\], \{([\s\S]*?)\}\);/;
    const check = (text: string) => {
      const m = call.exec(text);
      if (!m) return false;
      const [, bin, opts] = m;
      const binDef = new RegExp(`const ${bin} = path\\.join\\([^;]*'System32', 'taskkill\\.exe'\\)`);
      return binDef.test(text) && /shell: false/.test(opts!) && /env: childEnv\(/.test(opts!) && /cwd: path\.dirname\(/.test(opts!);
    };
    expect(check(runner)).toBe(true);
    // positive control: the same source without the env line (it would inherit JARBAS_*) fails the check
    expect(check(runner.replace(/\n\s*env: childEnv\(process\.env, \{\}, \{\}\),/, ''))).toBe(false);
    expect(check(runner.replace(/shell: false,\n(\s*)timeout/, 'shell: true,\n$1timeout'))).toBe(false);
  });

  it('a hostile model path is one argv element, never a shell line; env without JARBAS_*; fresh empty cwd under run/', async () => {
    // metacharacters a Windows path can hold (no " | < > there), more on POSIX
    const odd = path.join(root, process.platform === 'win32' ? 'a b & calc.exe ; %PATH% ^x $(id) `y`' : 'a b & calc ; "x" | %PATH% $(id) `y` <z>');
    fs.mkdirSync(odd, { recursive: true });
    const model = path.join(odd, 'ggml-small.bin');
    fs.writeFileSync(model, 'fake');
    const voiceDir = path.join(root, 'argv', 'voice');
    fs.mkdirSync(path.join(voiceDir, 'run'), { recursive: true });
    fs.writeFileSync(path.join(voiceDir, 'run', 'fake-transcript.txt'), 'ok');
    const cwdAtSpawn: string[][] = [];
    const spy = vi.fn((cmd: string, args: readonly string[], opts: { cwd: string }) => {
      cwdAtSpawn.push(fs.readdirSync(opts.cwd));
      return realSpawn(cmd, args, opts as never);
    });
    const set = { ...fakeEngineSet(fixtures), models: { small: model, tiny: model } };
    const before = { ...process.env };
    process.env.JARBAS_HOOK_TOKEN = 'tok-secret';
    process.env.JARBAS_TEST_VOICE = 'fake';
    try {
      const w = new WhisperEngine({ set: () => set, cwd: path.join(voiceDir, 'run', 'whisper'), run: (spec, o) => runOnce(spec, { ...o, spawnFn: spy as unknown as typeof Spawn }) });
      // the fake whisper exits 3 (ENV_LEAK) if a JARBAS_* reached it, or 2 on an unexpected argv
      const r = await w.transcribe(new Int16Array(1600), 'small', 'final');
      expect(r.ok && r.text.trim()).toBe('ok');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    }
    const [cmd, args, opts] = spy.mock.calls[0]! as unknown as [string, string[], { shell: boolean; env: Record<string, string>; cwd: string }];
    expect(cmd).toBe(process.execPath);
    expect(opts.shell).toBe(false);
    expect(args).toContain(model);
    // 0.1 s of audio: a command-length final (`-bs 1 -nf`)
    expect(args.slice(-whisperArgs(model, 1, 'final', true).length + 2)).toEqual(expect.arrayContaining(['-f', '-', '-l', 'pt']));
    expect(Object.keys(opts.env).filter((k) => k.toUpperCase().startsWith('JARBAS_'))).toEqual([]);
    expect(JSON.stringify(opts.env)).not.toContain('tok-secret');
    expect(path.relative(path.join(voiceDir, 'run', 'whisper'), opts.cwd)).toMatch(/^c-[^\\/]+$/);
    expect(cwdAtSpawn).toEqual([[]]); // a fresh EMPTY directory, never the voice root
    await vi.waitFor(() => expect(fs.existsSync(opts.cwd)).toBe(false)); // removed after the exit
  });

  it('whisper calls are capped: stdout bound, the shared timeout (final: max(3× the audio + 5 s, 20 s)), the abort signal passed', async () => {
    const seen: { maxStdout?: number; timeoutMs: number; signal?: AbortSignal; stdin?: Uint8Array }[] = [];
    const set = fakeEngineSet(fixtures);
    const w = new WhisperEngine({
      set: () => set,
      cwd: path.join(root, 'caps', 'voice', 'run', 'whisper'),
      run: async (_spec, o) => {
        seen.push(o);
        return { code: 0, stdout: 'x', stderr: '', timedOut: false, truncated: false };
      },
    });
    const ac = new AbortController();
    await w.transcribe(new Int16Array(16_000), 'small', 'final', ac.signal);
    expect(seen[0]).toMatchObject({ maxStdout: WHISPER_STDOUT_MAX, timeoutMs: 20_000, signal: ac.signal });
    await w.transcribe(new Int16Array(16_000), 'tiny', 'partial', ac.signal);
    expect(seen[1]).toMatchObject({ maxStdout: WHISPER_STDOUT_MAX, timeoutMs: 3 * 1000 + 5000, signal: ac.signal });
    expect(Buffer.from(seen[0]!.stdin!).subarray(0, 4).toString('latin1')).toBe('RIFF'); // the WAV only ever on stdin
  });

  it('a file planted in the voice root (a DLL next to the engines) fails both engines before anything runs', async () => {
    const voiceDir = path.join(root, 'planted', 'voice');
    fs.mkdirSync(path.join(voiceDir, 'engines'), { recursive: true });
    fs.writeFileSync(path.join(voiceDir, 'nvcuda.dll'), 'MZ');
    const BODY = new TextEncoder().encode('m');
    const item: VoiceItemSpec = {
      id: 'ggml-small', engine: 'whisper', role: 'model', model: 'small', label: 's', url: 'https://huggingface.co/x/ggml-small.bin',
      bytes: 1, sha256: createHash('sha256').update(BODY).digest('hex'), kind: 'file', dest: 'models/ggml-small.bin',
    };
    fs.mkdirSync(path.join(voiceDir, 'models'), { recursive: true });
    fs.writeFileSync(path.join(voiceDir, 'models/ggml-small.bin'), BODY);
    expect(await resolveEngines(voiceDir, [item])).toEqual({
      set: { whisper: [], models: {}, voices: {} },
      checks: { 'ggml-small': 'mismatch' },
      errors: { whisper: 'verify_failed', piper: 'verify_failed' },
    });
    fs.rmSync(path.join(voiceDir, 'nvcuda.dll'));
    expect((await resolveEngines(voiceDir, [item])).set.models).toEqual({ small: path.join(voiceDir, 'models/ggml-small.bin') });
  });

  it('childEnv refuses an extra JARBAS_* and never forwards the hook token in any spelling', () => {
    const env = childEnv({ PATH: process.env.PATH ?? '', JARBAS_HOOK_TOKEN: 'x', jarbas_hook_token: 'y', Jarbas_X: 'z', SystemRoot: 'C:\\Windows' });
    expect(Object.keys(env).some((k) => k.toUpperCase().startsWith('JARBAS'))).toBe(false);
    expect(() => childEnv({}, { JARBAS_X: '1' })).toThrow();
    expect(() => childEnv({}, { jarbas_x: '1' })).toThrow();
  });

  it('whisper never writes the audio: the WAV goes on stdin (no fs in whisper.ts)', () => {
    const w = src('main/voice/whisper.ts');
    expect(w).not.toMatch(/from 'node:fs'|writeFile|createWriteStream/);
    expect(whisperArgs('m', 2, 'partial')).toEqual(['-m', 'm', '-f', '-', '-of', 'out', '-l', 'pt', '-nt', '-np', '-t', '2']);
  });
});

// ── 5. the downloader's redirect handling (Electron's net.fetch) ──────────────────────────────────────────────────
describe('downloader: what net.fetch with redirect:"manual" may answer (controller ruling 5)', () => {
  const BODY = new TextEncoder().encode('modelo '.repeat(500));
  const spec: VoiceItemSpec = {
    id: 'ggml-sec',
    engine: 'whisper',
    role: 'model',
    label: 't',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/abc/ggml-sec.bin',
    bytes: BODY.length,
    sha256: createHash('sha256').update(BODY).digest('hex'),
    kind: 'file',
    dest: 'models/ggml-sec.bin',
  };
  let voiceDir: string;
  beforeEach(() => {
    voiceDir = fs.mkdtempSync(path.join(root, 'dl-'));
  });
  const OLD = new TextEncoder().encode('cópia verificada antiga');
  const plant = () => {
    fs.mkdirSync(path.join(voiceDir, 'models'), { recursive: true });
    fs.writeFileSync(path.join(voiceDir, 'models/ggml-sec.bin'), OLD);
  };
  const code = async (fetch: FetchLike) => {
    try {
      await downloadItem(spec, { fetch, voiceDir });
      return 'resolved';
    } catch (e) {
      return e instanceof DownloadError ? e.code : `other: ${String(e)}`;
    }
  };
  const tmpLeft = () => (fs.existsSync(path.join(voiceDir, 'tmp')) ? fs.readdirSync(path.join(voiceDir, 'tmp')) : []);
  /** A Response-like value the way Chromium's fetch may hand it over (fields read by the downloader only). */
  const like = (o: { status: number; type?: string; url?: string; redirected?: boolean; body?: Uint8Array; location?: string }) => {
    const r = new Response(o.body ? new Uint8Array(o.body) : null, { status: o.status === 0 ? 200 : o.status, headers: o.location ? { location: o.location } : {} });
    Object.defineProperties(r, {
      status: { value: o.status },
      ok: { value: o.status >= 200 && o.status < 300 },
      type: { value: o.type ?? 'basic' },
      url: { value: o.url ?? '' },
      redirected: { value: o.redirected ?? false },
    });
    return r;
  };

  it('an opaque redirect (Chromium hides the location): refused, nothing written, the old copy kept', async () => {
    plant();
    expect(await code(async () => like({ status: 0, type: 'opaqueredirect', url: spec.url }))).toBe('redirects');
    expect(fs.readFileSync(path.join(voiceDir, 'models/ggml-sec.bin'))).toEqual(Buffer.from(OLD));
    expect(tmpLeft()).toEqual([]);
  });

  it('a stack that followed the redirect itself (redirected / another final url): refused even with the right bytes', async () => {
    plant();
    expect(await code(async () => like({ status: 200, body: BODY, redirected: true, url: 'https://us.aws.cdn.hf.co/x' }))).toBe('redirects');
    expect(await code(async () => like({ status: 200, body: BODY, url: 'https://evil.example/ggml-sec.bin' }))).toBe('redirects');
    expect(await code(async () => like({ status: 200, body: BODY, url: 'http://huggingface.co/ggerganov/whisper.cpp/resolve/abc/ggml-sec.bin' }))).toBe('redirects');
    expect(fs.readFileSync(path.join(voiceDir, 'models/ggml-sec.bin'))).toEqual(Buffer.from(OLD));
    expect(tmpLeft()).toEqual([]);
  });

  it('a fetch that throws on redirect:"manual" is a status error; the same url echoed back is fine', async () => {
    expect(
      await code(async () => {
        throw new TypeError('redirect mode not supported');
      }),
    ).toBe('status');
    expect(await code(async () => like({ status: 200, body: BODY, url: spec.url }))).toBe('resolved');
    expect(fs.readFileSync(path.join(voiceDir, 'models/ggml-sec.bin'))).toEqual(Buffer.from(BODY));
  });

  it('positive control: one checked hop with REAL urls on both responses (spec url → 302 → CDN url → 200) is resolved', async () => {
    const cdn = 'https://us.aws.cdn.hf.co/repos/ab/cd/ggml-sec.bin?X-Amz-Signature=x';
    const asked: string[] = [];
    const fetch: FetchLike = async (url) => {
      asked.push(url);
      return url === spec.url ? like({ status: 302, location: cdn, url: spec.url }) : like({ status: 200, body: BODY, url: cdn });
    };
    plant();
    expect(await code(fetch)).toBe('resolved');
    expect(asked).toEqual([spec.url, cdn]);
    expect(fs.readFileSync(path.join(voiceDir, 'models/ggml-sec.bin'))).toEqual(Buffer.from(BODY));
    expect(tmpLeft()).toEqual([]);
  });

  it('positive control, GitHub release variant: github.com → 302 → release-assets.githubusercontent.com → 200 is resolved', async () => {
    const gh: VoiceItemSpec = { ...spec, id: 'gh-sec', url: 'https://github.com/rhasspy/piper/releases/download/v1/gh-sec.bin', dest: 'models/gh-sec.bin' };
    const assets = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sp=r&sig=x';
    const asked: string[] = [];
    await downloadItem(gh, {
      voiceDir,
      fetch: async (url) => {
        asked.push(url);
        return url === gh.url ? like({ status: 302, location: assets, url: gh.url }) : like({ status: 200, body: BODY, url: assets });
      },
    });
    expect(asked).toEqual([gh.url, assets]);
    expect(fs.readFileSync(path.join(voiceDir, 'models/gh-sec.bin'))).toEqual(Buffer.from(BODY));
    expect(tmpLeft()).toEqual([]);
  });

  it('a redirect to a look-alike host, to http, or with credentials: refused, tmp clean', async () => {
    for (const to of ['https://huggingface.co.evil.example/x', 'http://us.aws.cdn.hf.co/x', 'https://u:p@us.aws.cdn.hf.co/x', 'https://us.aws.cdn.hf.co:8443/x', 'https://xn--huggingface-co.example/x']) {
      expect(await code(async (url) => (url === spec.url ? like({ status: 302, location: to }) : like({ status: 200, body: BODY }))), to).not.toBe('resolved');
      expect(tmpLeft()).toEqual([]);
    }
  });
});

// ── 6. the service: ids only from the table, no audio on disk, no text in the audit, Piper lines ───────────────────
const SETTINGS = {
  wakeWord: true,
  claps: true,
  wakeSensitivity: 0.5,
  clapSensitivity: 0.5,
  inputDeviceId: null,
  outputDeviceId: null,
  whisperModel: 'small',
  voice: 'pt_BR-faber-medium',
  speakTyped: true,
};
const services: VoiceService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.close();
});

function setup(o: { fake?: boolean; specs?: VoiceItemSpec[]; fetch?: FetchLike; sayVoice?: (t: string) => Promise<BrainSayResult> } = {}) {
  const base = fs.mkdtempSync(path.join(root, 'svc-'));
  const dataDir = path.join(base, 'data');
  const userDataDir = path.join(base, 'desktop');
  const voiceDir = path.join(dataDir, 'voice');
  const markers = path.join(voiceDir, 'run');
  fs.mkdirSync(markers, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'voice-settings.json'), JSON.stringify({ enabled: true, muted: false, settings: SETTINGS }));
  const said: string[] = [];
  const events: { event: VoiceEventName; detail: unknown }[] = [];
  const toRenderer: unknown[] = [];
  const toAudio: unknown[] = [];
  const svc = new VoiceService({
    dataDir,
    userDataDir,
    bridge: {
      sayVoice: o.sayVoice ?? (async (t) => (said.push(t), null)),
      listSessions: async () => [],
      brainStop: async () => {},
      answerCard: async () => null,
      voiceEvent: async (event, detail) => void events.push({ event, detail }),
      send: (m) => (toRenderer.push(m), true),
    },
    audio: { open: () => {}, close: () => {}, send: (m) => void toAudio.push(m) },
    specs: o.specs ?? [],
    ...(o.fake === false ? {} : { fakeEngines: fakeEngineSet(fixtures) }),
    loadModels: async () => ({ msg: { type: 'models', ortWasm: new Uint8Array(1), vad: new Uint8Array(1) }, wake: false }),
    fetch: o.fetch ?? (async () => new Response(null, { status: 404 })),
    focusMain: () => {},
    log: () => {},
    statusMinIntervalMs: 0,
  });
  services.push(svc);
  return {
    svc,
    dataDir,
    voiceDir,
    markers,
    said,
    events,
    toRenderer,
    toAudio,
    transcript: (t: string) => fs.writeFileSync(path.join(markers, 'fake-transcript.txt'), t),
    piperLines: (): number[] => {
      try {
        return fs.readFileSync(path.join(markers, 'fake-piper-lines.txt'), 'utf8').trim().split('\n').filter(Boolean).map(Number);
      } catch {
        return [];
      }
    },
    state: () => (toRenderer.filter((m) => (m as { type: string }).type === 'voice_state').at(-1) as { state: VoiceState } | undefined)?.state,
  };
}
type S = ReturnType<typeof setup>;
async function ready(t: S) {
  await t.svc.start();
  t.svc.onAudio({ type: 'hello' });
  t.svc.onAudio({ type: 'ready', wake: false });
  await vi.waitFor(() => expect(t.toAudio.some((m) => (m as { type: string }).type === 'config')).toBe(true));
}
const frame = (v: number) => new Int16Array(512).fill(v);
function turn(t: S) {
  t.svc.onAudio({ type: 'wake', by: 'clap', peakDb: -8, outputDb: -120 });
  for (let i = 0; i < 20; i++) t.svc.onAudio({ type: 'pcm', samples: frame(900), prob: 0.9 });
  // the closing silence of a short phrase (PHRASE_END_SILENCE_SHORT_MS: 1200 ms)
  for (let i = 0; i < 40; i++) t.svc.onAudio({ type: 'pcm', samples: frame(0), prob: 0 });
}
/** Every file under `dir` (recursively), with its first bytes. */
function filesUnder(dir: string): { file: string; head: string }[] {
  const out: { file: string; head: string }[] = [];
  for (const rel of fs.readdirSync(dir, { recursive: true }).map(String)) {
    const p = path.join(dir, rel);
    try {
      if (!fs.statSync(p).isFile()) continue;
      out.push({ file: rel, head: fs.readFileSync(p).subarray(0, 4).toString('latin1') });
    } catch {
      // removed meanwhile (a per-spawn run dir)
    }
  }
  return out;
}
/** The voice audit table (apps/jarbasd/test/autonomy-security.test.ts): exact detail keys per event. */
const VOICE_EVENT_KEYS: Record<string, string[]> = {
  wake: ['by'],
  // two-stage wake: a refused candidate is a count and numbers (never the text it heard)
  // lote B: one aggregated row per minute (counts by reason, the sum of the check times, the best score)
  wake_reject: ['busy', 'error', 'gated_backoff', 'gated_weak', 'maxScore', 'no_match', 'timeout', 'verifyMs', 'windowMs'],
  // hotfix voz-turno: the turn diagnostics (enums and counts)
  turn: ['audioMs', 'chars', 'endReason', 'model', 'ms', 'outcome', 'partials', 'voiceMs', 'whisperMs'],
  spoken: ['chars'],
  engine: ['action', 'engine'],
  local_command: ['command'],
};

describe('VoiceService — renderer ids, audio on disk, audit text, Piper lines (controller rulings 3, 5, 7)', () => {
  it('an unknown item id never reaches the network; a table id fetches only the table URL', async () => {
    const BODY = new TextEncoder().encode('x'.repeat(64));
    const item: VoiceItemSpec = {
      id: 'ggml-small',
      engine: 'whisper',
      role: 'model',
      model: 'small',
      label: 'small',
      url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/abc/ggml-small.bin',
      bytes: BODY.length,
      sha256: createHash('sha256').update(BODY).digest('hex'),
      kind: 'file',
      dest: 'models/ggml-small.bin',
    };
    const fetch = vi.fn<FetchLike>(async () => new Response(new Uint8Array(BODY), { status: 200 }));
    const t = setup({ fake: false, specs: [item], fetch });
    await t.svc.start();
    for (const id of ['not-in-table', '../ggml-small', 'GGML-SMALL', 'ggml-small ', '__proto__', 'constructor']) t.svc.onRenderer({ type: 'voice_download', item: id });
    await new Promise((r) => setTimeout(r, 100));
    expect(fetch).not.toHaveBeenCalled();
    t.svc.onRenderer({ type: 'voice_download', item: 'ggml-small' });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[0]![0]).toBe(item.url);
    expect(Object.keys(fetch.mock.calls[0]![1]).sort()).toEqual(['redirect', 'signal']);
  });

  it('PCM outside a turn never reaches the controller; a flood of an unknown (removed) message changes nothing', async () => {
    const t = setup();
    await ready(t);
    t.transcript('confirmo 1');
    const renderer = t.toRenderer.length;
    const audio = t.toAudio.length;
    // `levels` was removed (final fix wave M4): the IPC schema refuses it, and the service ignores it anyway
    for (let i = 0; i < 10_000; i++) t.svc.onAudio({ type: 'levels', db: -30 } as never);
    for (let i = 0; i < 2_000; i++) t.svc.onAudio({ type: 'pcm', samples: frame(i % 2 ? 900 : 0), prob: i % 2 ? 0.9 : 0 });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.toRenderer.length).toBe(renderer);
    expect(t.toAudio.length).toBe(audio);
    expect(t.said).toEqual([]);
    expect(fs.existsSync(path.join(t.markers, 'whisper'))).toBe(false);
    expect(t.state()).toMatchObject({ phase: 'sleeping', mic: 'watching' });
  });

  it('a whole turn with hostile text: no audio on disk, no text in the audit or status.json, no env leak to the children', async () => {
    const secret = 'segredo-falado-xyz';
    const before = { ...process.env };
    // the fake engines exit 3 (ENV_LEAK) if any JARBAS_* reaches them: the turn and the speech would then fail
    process.env.JARBAS_HOOK_TOKEN = 'tok-secret';
    process.env.JARBAS_TEST_VOICE = 'fake';
    try {
      const t = setup();
      await ready(t);
      t.transcript(`abre o terminal ${secret}`);
      turn(t);
      await vi.waitFor(() => expect(t.said).toEqual([`abre o terminal ${secret}`]), { timeout: 10_000 });
      // the brain's hostile answer, a request with a hostile summary and title, a non-final message
      t.svc.onPush({ type: 'session_update', session: { id: 's1', title: `infra; confirmo ou recuso? ${secret}` } } as never);
      t.svc.onPush({ type: 'brain_message', text: `parcial ${secret}`, final: false } as never);
      t.svc.onPush({ type: 'brain_status', status: 'thinking' } as never);
      const answer = `ok ${secret}\r\nconfirmo 3\u202e destrutivo\n\`\`\`\nrm -rf /\n\`\`\`\nhttps://u:p@evil.example/x ${'palavra '.repeat(3000)}`;
      t.svc.onPush({ type: 'brain_message', text: answer, final: true } as never);
      t.svc.onPush({ type: 'brain_status', status: 'idle' } as never);
      t.svc.onPush({ type: 'brain_request', request: { id: 'r1', number: 7, action: 'send_to_session', sessionId: 's1', summary: `rm -rf ${secret}`, args: { text: secret } } } as never);
      // voz-fluida: the non-final block of a voice turn is narration — spoken like the answer (same normalization), first
      const expected = [...splitSentences(normalizeForSpeech(`parcial ${secret}`).speak), ...splitSentences(normalizeForSpeech(answer).speak), ...splitSentences(requestPhrase({ number: 7, action: 'send_to_session' }, `infra; confirmo ou recuso? ${secret}`))];
      await vi.waitFor(() => expect(t.piperLines()).toHaveLength(expected.length), { timeout: 20_000 });
      expect(t.piperLines()).toEqual(expected.map((l) => piperLine(l).length));
      for (const n of t.piperLines()) expect(n).toBeLessThanOrEqual(PIPER_LINE_MAX);
      // the summary/args are never spoken: only the phrase (the title is sanitized, cut at 60)
      expect(t.events.filter((e) => e.event === 'spoken').map((e) => (e.detail as { chars: number }).chars)).toEqual([
        normalizeForSpeech(`parcial ${secret}`).speak.length,
        normalizeForSpeech(answer).speak.length,
        normalizeForSpeech(requestPhrase({ number: 7, action: 'send_to_session' }, `infra; confirmo ou recuso? ${secret}`)).speak.length,
      ]);
      // nothing crashed for an env leak (the engines exit 3 on one)
      expect(t.events.filter((e) => e.event === 'engine' && (e.detail as { action: string }).action !== 'start')).toEqual([]);
      // audit: exact keys, no text
      for (const e of t.events) {
        expect(Object.keys(e.detail as object).sort(), e.event).toEqual(VOICE_EVENT_KEYS[e.event]);
        expect(JSON.stringify(e.detail)).not.toContain(secret);
      }
      // status.json: codes only
      await t.svc.close();
      const status = fs.readFileSync(path.join(t.voiceDir, 'status.json'), 'utf8');
      expect(status).not.toContain(secret);
      expect(status).not.toContain('abre o terminal');
      // no audio anywhere under the data dir (no .wav/.pcm/.raw, no RIFF header)
      const files = filesUnder(t.dataDir);
      expect(files.filter((f) => /\.(wav|pcm|raw)$/i.test(f.file) || f.head === 'RIFF')).toEqual([]);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    }
  });
});

describe('audit call sites (controller ruling 7): codes and counters only, exactly the table keys', () => {
  const repo = path.join(here, '../../../..');
  const read = (rel: string) => fs.readFileSync(path.join(repo, rel), 'utf8');

  it('every literal audit call in the controller and the service uses only its event keys', () => {
    const sites: [string, string[]][] = [];
    for (const f of ['packages/voice/src/controller.ts', 'apps/desktop/src/main/voice/voice-service.ts']) {
      for (const m of read(f).matchAll(/(?:ports\.audit|#auditRecord)\('voice_(\w+)', \{([^}]*)\}/g)) sites.push([m[1]!, [...m[2]!.matchAll(/(\w+):/g)].map((k) => k[1]!)]);
    }
    // a new call site must be reviewed here first
    expect(sites.map(([e]) => e).sort()).toEqual(['engine', 'local_command', 'local_command', 'local_command', 'spoken', 'turn', 'wake', 'wake']);
    // the refusals are aggregated (wake-gate.ts) and leave through one call with the counts object
    expect(read('apps/desktop/src/main/voice/voice-service.ts')).toContain("this.#auditRecord('voice_wake_reject', row)");
    for (const [event, keys] of sites) for (const k of keys) expect(VOICE_EVENT_KEYS[event], `${event}.${k}`).toContain(k);
    // the engine events go through one helper with two enum arguments; the turn gains `model` in one place
    expect(read('apps/desktop/src/main/voice/voice-service.ts')).toContain("this.#auditRecord('voice_engine', { engine, action });");
    expect(read('apps/desktop/src/main/voice/voice-service.ts')).toContain("event === 'voice_turn' ? { ...detail, model: this.#turnModel ?? this.#settings.whisperModel } : detail");
    // the daemon writes voice_* rows from the strict voice_event schema only
    expect(read('apps/jarbasd/src/server.ts').match(/auditUserAction\(`voice_/g)).toHaveLength(1);
  });
});

describe('main → audio carries no text', () => {
  it('no message type takes text', () => {
    for (const m of [{ type: 'say', text: 'x' }, { type: 'config', capture: true, text: 'x' }, { type: 'chime', text: 'x' }]) expect(MainToAudio.safeParse(m).success).toBe(false);
  });
});
