import type { Session } from 'electron';
import { describe, expect, it } from 'vitest';
import { AUDIO_CSP, CSP, VOICE_PARTITION, audioWebPreferences, secureWebPreferences } from '../../src/main/config';
import { allowAudioPermission, allowAudioPermissionCheck, hardenVoiceSession } from '../../src/main/voice/permissions';

describe('microphone permission (spec §5: only `media` audio, only the hidden window)', () => {
  it('request handler', () => {
    expect(allowAudioPermission(7, 7, 'media', { mediaTypes: ['audio'] })).toBe(true);
    expect(allowAudioPermission(1, 7, 'media', { mediaTypes: ['audio'] })).toBe(false); // the main window
    expect(allowAudioPermission(7, undefined, 'media', { mediaTypes: ['audio'] })).toBe(false); // no hidden window
    expect(allowAudioPermission(7, 7, 'media', { mediaTypes: ['video'] })).toBe(false);
    expect(allowAudioPermission(7, 7, 'media', { mediaTypes: ['audio', 'video'] })).toBe(false);
    expect(allowAudioPermission(7, 7, 'media', { mediaTypes: ['audio', 'audio'] })).toBe(false); // exactly ['audio']
    expect(allowAudioPermission(7, 7, 'media', { mediaTypes: [] })).toBe(false);
    expect(allowAudioPermission(7, 7, 'media', {})).toBe(false);
    for (const p of ['notifications', 'geolocation', 'display-capture', 'clipboard-read', 'openExternal', 'speaker-selection']) {
      expect(allowAudioPermission(7, 7, p, { mediaTypes: ['audio'] })).toBe(false);
    }
  });

  it('check handler', () => {
    expect(allowAudioPermissionCheck(7, 7, 'media', { mediaType: 'audio' })).toBe(true);
    expect(allowAudioPermissionCheck(7, 7, 'media', { mediaType: 'video' })).toBe(false);
    expect(allowAudioPermissionCheck(1, 7, 'media', { mediaType: 'audio' })).toBe(false);
    expect(allowAudioPermissionCheck(7, undefined, 'media', { mediaType: 'audio' })).toBe(false);
    expect(allowAudioPermissionCheck(7, 7, 'media', {})).toBe(false);
    expect(allowAudioPermissionCheck(7, 7, 'geolocation', { mediaType: 'audio' })).toBe(false);
  });

  it('the voice session: handlers installed, devices denied, CSP without network, only our files', () => {
    const h: Record<string, (...a: unknown[]) => unknown> = {};
    const fake = {
      setPermissionRequestHandler: (f: never) => void (h.request = f),
      setPermissionCheckHandler: (f: never) => void (h.check = f),
      setDevicePermissionHandler: (f: never) => void (h.device = f),
      webRequest: {
        onHeadersReceived: (f: never) => void (h.headers = f),
        onBeforeRequest: (f: never) => void (h.before = f),
      },
    } as unknown as Session;
    const rendererDir = process.platform === 'win32' ? 'C:\\app\\renderer' : '/app/renderer';
    hardenVoiceSession(fake, { audioWebContentsId: () => 7, rendererDir, packaged: true, log: () => {} });
    let granted: boolean | undefined;
    h.request!({ id: 7 }, 'media', (ok: boolean) => (granted = ok), { mediaTypes: ['audio'] });
    expect(granted).toBe(true);
    h.request!({ id: 1 }, 'media', (ok: boolean) => (granted = ok), { mediaTypes: ['audio'] }); // the main window
    expect(granted).toBe(false);
    h.request!({ id: 7 }, 'media', (ok: boolean) => (granted = ok), { mediaTypes: ['audio', 'video'] });
    expect(granted).toBe(false);
    expect(h.check!({ id: 7 }, 'media', 'file://', { mediaType: 'audio' })).toBe(true);
    expect(h.check!({ id: 1 }, 'media', 'file://', { mediaType: 'audio' })).toBe(false);
    expect(h.check!(null, 'media', 'file://', { mediaType: 'audio' })).toBe(false);
    expect(h.device!()).toBe(false);
    let headers: { responseHeaders?: Record<string, string[]> } = {};
    h.headers!({ responseHeaders: { 'Content-Security-Policy': ["default-src *"] } }, (r: typeof headers) => (headers = r));
    expect(headers.responseHeaders!['Content-Security-Policy']).toEqual([AUDIO_CSP]);
    let cancel: boolean | undefined;
    h.before!({ url: 'https://evil.example/x' }, (r: { cancel: boolean }) => (cancel = r.cancel));
    expect(cancel).toBe(true);
    const own = process.platform === 'win32' ? 'file:///C:/app/renderer/audio.html' : 'file:///app/renderer/audio.html';
    h.before!({ url: own }, (r: { cancel: boolean }) => (cancel = r.cancel));
    expect(cancel).toBe(false);
  });

  it('the hidden window has no microphone while it does not exist (handler asks for the live id each time)', () => {
    const h: Record<string, (...a: unknown[]) => unknown> = {};
    const fake = {
      setPermissionRequestHandler: (f: never) => void (h.request = f),
      setPermissionCheckHandler: (f: never) => void (h.check = f),
      setDevicePermissionHandler: () => {},
      webRequest: { onHeadersReceived: () => {}, onBeforeRequest: () => {} },
    } as unknown as Session;
    let live: number | undefined = 7;
    hardenVoiceSession(fake, { audioWebContentsId: () => live, rendererDir: '/r', packaged: true, log: () => {} });
    live = undefined;
    let granted: boolean | undefined;
    h.request!({ id: 7 }, 'media', (ok: boolean) => (granted = ok), { mediaTypes: ['audio'] });
    expect(granted).toBe(false);
    expect(h.check!({ id: 7 }, 'media', 'file://', { mediaType: 'audio' })).toBe(false);
  });

  it('the hidden window: isolated, sandboxed, never throttled in the background, its own in-memory session', () => {
    expect(AUDIO_CSP).toContain("connect-src 'none'");
    expect(AUDIO_CSP).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(AUDIO_CSP).toContain("default-src 'none'");
    expect(AUDIO_CSP).not.toContain("'unsafe-eval'");
    expect(AUDIO_CSP).not.toContain("'unsafe-inline'");
    expect(AUDIO_CSP).not.toMatch(/\b(https?|ws|wss|data|blob):/);
    // the main window's CSP is untouched: no WASM, no network
    expect(CSP).not.toContain('wasm');
    expect(CSP).toContain("connect-src 'none'");
    expect(VOICE_PARTITION.startsWith('persist:')).toBe(false);
    expect(audioWebPreferences('p.cjs')).toMatchObject({
      preload: 'p.cjs',
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      partition: VOICE_PARTITION,
    });
    // the main window keeps the default session (whose handlers deny every permission, media included)
    expect(secureWebPreferences('p.cjs').partition).toBeUndefined();
  });
});
