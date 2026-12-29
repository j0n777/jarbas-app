import type { Session } from 'electron';
import { AUDIO_CSP, isAllowedRequest } from '../config';
import type { Log } from '../layout-store';

/**
 * spec §5: only `media` with exactly audio (`mediaTypes: ['audio']`), only for the hidden window's webContents, only
 * while it exists. The main window lives in the default session, whose handlers keep refusing everything.
 */
export function allowAudioPermission(wcId: number, audioWcId: number | undefined, permission: string, details: { mediaTypes?: readonly string[] }): boolean {
  if (audioWcId === undefined || wcId !== audioWcId || permission !== 'media') return false;
  const types = details.mediaTypes ?? [];
  return types.length === 1 && types[0] === 'audio';
}

export function allowAudioPermissionCheck(wcId: number, audioWcId: number | undefined, permission: string, details: { mediaType?: string }): boolean {
  return audioWcId !== undefined && wcId === audioWcId && permission === 'media' && details.mediaType === 'audio';
}

/** Locks the voice session down like the main one, except for the hidden window's microphone. */
export function hardenVoiceSession(s: Session, o: { audioWebContentsId(): number | undefined; rendererDir: string; packaged: boolean; log: Log }): void {
  s.setPermissionRequestHandler((wc, permission, callback, details) => {
    const ok = allowAudioPermission(wc.id, o.audioWebContentsId(), permission, details as { mediaTypes?: string[] });
    if (!ok) o.log('voice: permission refused', { permission });
    callback(ok);
  });
  s.setPermissionCheckHandler((wc, permission, _origin, details) => wc !== null && allowAudioPermissionCheck(wc.id, o.audioWebContentsId(), permission, details as { mediaType?: string }));
  // USB/HID/serial/bluetooth: never (the microphone goes through `media`, not this handler)
  s.setDevicePermissionHandler(() => false);
  s.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [AUDIO_CSP] } });
  });
  s.webRequest.onBeforeRequest((details, callback) => {
    const ok = isAllowedRequest(details.url, o.rendererDir, o.packaged);
    if (!ok) o.log('voice: blocked request', { url: details.url.slice(0, 200) });
    callback({ cancel: !ok });
  });
}
