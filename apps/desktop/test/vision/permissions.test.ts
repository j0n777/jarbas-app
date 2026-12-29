import type { Session } from 'electron';
import { describe, expect, it } from 'vitest';
import { VISION_CSP, VISION_PARTITION, visionWebPreferences } from '../../src/main/config';
import { allowVisionPermission, allowVisionPermissionCheck, hardenVisionSession } from '../../src/main/vision/permissions';

describe('camera permission: only `media` video, only the hidden vision window, only while the opt-in is on', () => {
  it('request handler', () => {
    expect(allowVisionPermission(7, 7, true, 'media', { mediaTypes: ['video'] })).toBe(true);
    // opt-in off: never
    expect(allowVisionPermission(7, 7, false, 'media', { mediaTypes: ['video'] })).toBe(false);
    // another window, or no vision window
    expect(allowVisionPermission(1, 7, true, 'media', { mediaTypes: ['video'] })).toBe(false);
    expect(allowVisionPermission(7, undefined, true, 'media', { mediaTypes: ['video'] })).toBe(false);
    // never audio, never both
    expect(allowVisionPermission(7, 7, true, 'media', { mediaTypes: ['audio'] })).toBe(false);
    expect(allowVisionPermission(7, 7, true, 'media', { mediaTypes: ['video', 'audio'] })).toBe(false);
    expect(allowVisionPermission(7, 7, true, 'media', { mediaTypes: [] })).toBe(false);
    expect(allowVisionPermission(7, 7, true, 'media', {})).toBe(false);
    for (const p of ['notifications', 'geolocation', 'display-capture', 'clipboard-read', 'openExternal']) expect(allowVisionPermission(7, 7, true, p, { mediaTypes: ['video'] })).toBe(false);
  });

  it('check handler', () => {
    expect(allowVisionPermissionCheck(7, 7, true, 'media', { mediaType: 'video' })).toBe(true);
    expect(allowVisionPermissionCheck(7, 7, false, 'media', { mediaType: 'video' })).toBe(false);
    expect(allowVisionPermissionCheck(7, 7, true, 'media', { mediaType: 'audio' })).toBe(false);
    expect(allowVisionPermissionCheck(1, 7, true, 'media', { mediaType: 'video' })).toBe(false);
    expect(allowVisionPermissionCheck(7, undefined, true, 'media', { mediaType: 'video' })).toBe(false);
  });

  it('the session handlers ask for the live opt-in and window id each time; devices denied; CSP without network', () => {
    const h: Record<string, (...a: unknown[]) => unknown> = {};
    const fake = {
      setPermissionRequestHandler: (f: never) => void (h.request = f),
      setPermissionCheckHandler: (f: never) => void (h.check = f),
      setDevicePermissionHandler: (f: never) => void (h.device = f),
      webRequest: { onHeadersReceived: (f: never) => void (h.headers = f), onBeforeRequest: (f: never) => void (h.before = f) },
    } as unknown as Session;
    let optIn = true;
    let live: number | undefined = 7;
    const rendererDir = process.platform === 'win32' ? 'C:\\app\\renderer' : '/app/renderer';
    hardenVisionSession(fake, { visionWebContentsId: () => live, optIn: () => optIn, rendererDir, packaged: true, log: () => {} });
    let granted: boolean | undefined;
    h.request!({ id: 7 }, 'media', (ok: boolean) => (granted = ok), { mediaTypes: ['video'] });
    expect(granted).toBe(true);
    h.request!({ id: 1 }, 'media', (ok: boolean) => (granted = ok), { mediaTypes: ['video'] });
    expect(granted).toBe(false);
    optIn = false;
    h.request!({ id: 7 }, 'media', (ok: boolean) => (granted = ok), { mediaTypes: ['video'] });
    expect(granted).toBe(false);
    expect(h.check!({ id: 7 }, 'media', 'file://', { mediaType: 'video' })).toBe(false);
    optIn = true;
    expect(h.check!({ id: 7 }, 'media', 'file://', { mediaType: 'video' })).toBe(true);
    expect(h.check!(null, 'media', 'file://', { mediaType: 'video' })).toBe(false);
    live = undefined;
    expect(h.check!({ id: 7 }, 'media', 'file://', { mediaType: 'video' })).toBe(false);
    expect(h.device!()).toBe(false);
    let headers: { responseHeaders?: Record<string, string[]> } = {};
    h.headers!({ responseHeaders: { 'Content-Security-Policy': ['default-src *'] } }, (r: typeof headers) => (headers = r));
    expect(headers.responseHeaders!['Content-Security-Policy']).toEqual([VISION_CSP]);
    let cancel: boolean | undefined;
    h.before!({ url: 'https://evil.example/x' }, (r: { cancel: boolean }) => (cancel = r.cancel));
    expect(cancel).toBe(true);
    h.before!({ url: 'blob:null/1234' }, (r: { cancel: boolean }) => (cancel = r.cancel));
    expect(cancel).toBe(false);
    const own = process.platform === 'win32' ? 'file:///C:/app/renderer/vision.html' : 'file:///app/renderer/vision.html';
    h.before!({ url: own }, (r: { cancel: boolean }) => (cancel = r.cancel));
    expect(cancel).toBe(false);
  });

  it('the vision window: isolated, sandboxed, its own in-memory session, a CSP with no network', () => {
    expect(VISION_CSP).toContain("connect-src blob:");
    expect(VISION_CSP).toContain("default-src 'none'");
    expect(VISION_CSP).not.toContain("'unsafe-eval'");
    expect(VISION_CSP).not.toContain("'unsafe-inline'");
    expect(VISION_CSP).not.toMatch(/\b(https?|ws|wss|data):/);
    expect(VISION_PARTITION.startsWith('persist:')).toBe(false);
    expect(visionWebPreferences('p.cjs')).toMatchObject({ preload: 'p.cjs', contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, partition: VISION_PARTITION });
  });
});
