/**
 * getUserMedia failures as the audio window reports them: denied → `mic_denied`; the chosen device is gone or there is
 * none (OverconstrainedError for an exact deviceId, NotFoundError) → `device_lost`, so main falls back to the system
 * default (spec §7); anything else → `audio_failed`. Matched by name (not every failure is a DOMException instance).
 */
export function captureErrorCode(e: unknown): 'mic_denied' | 'device_lost' | 'audio_failed' {
  const name = e && typeof e === 'object' && 'name' in e ? String((e as { name: unknown }).name) : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'mic_denied';
  if (name === 'OverconstrainedError' || name === 'NotFoundError') return 'device_lost';
  return 'audio_failed';
}
