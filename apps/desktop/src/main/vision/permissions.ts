import type { Session } from 'electron';
import { VISION_CSP, isAllowedRequest } from '../config';
import type { Log } from '../layout-store';

/**
 * The camera: only `media` with exactly video (`mediaTypes: ['video']`, never audio), only for the hidden vision window's
 * webContents, and only while the user's opt-in is on. Every other window (the default session) keeps refusing everything.
 */
export function allowVisionPermission(wcId: number, visionWcId: number | undefined, optIn: boolean, permission: string, details: { mediaTypes?: readonly string[] }): boolean {
  if (!optIn || visionWcId === undefined || wcId !== visionWcId || permission !== 'media') return false;
  const types = details.mediaTypes ?? [];
  return types.length === 1 && types[0] === 'video';
}

export function allowVisionPermissionCheck(wcId: number, visionWcId: number | undefined, optIn: boolean, permission: string, details: { mediaType?: string }): boolean {
  return optIn && visionWcId !== undefined && wcId === visionWcId && permission === 'media' && details.mediaType === 'video';
}

/** Locks the vision session down like the others, except for the hidden window's camera while the opt-in is on. */
export function hardenVisionSession(s: Session, o: { visionWebContentsId(): number | undefined; optIn(): boolean; rendererDir: string; packaged: boolean; log: Log }): void {
  s.setPermissionRequestHandler((wc, permission, callback, details) => {
    const ok = allowVisionPermission(wc.id, o.visionWebContentsId(), o.optIn(), permission, details as { mediaTypes?: string[] });
    if (!ok) o.log('vision: permission refused', { permission });
    callback(ok);
  });
  s.setPermissionCheckHandler((wc, permission, _origin, details) => wc !== null && allowVisionPermissionCheck(wc.id, o.visionWebContentsId(), o.optIn(), permission, details as { mediaType?: string }));
  s.setDevicePermissionHandler(() => false);
  s.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [VISION_CSP] } });
  });
  s.webRequest.onBeforeRequest((details, callback) => {
    // our own files, plus the in-memory blobs main's bytes become (WASM and its loader): nothing else, nothing on the network
    const ok = details.url.startsWith('blob:') || isAllowedRequest(details.url, o.rendererDir, o.packaged);
    if (!ok) o.log('vision: blocked request', { url: details.url.slice(0, 200) });
    callback({ cancel: !ok });
  });
}
