import { describe, expect, it } from 'vitest';
import { captureErrorCode } from '../../src/audio/capture-errors';

describe('captureErrorCode (getUserMedia failures)', () => {
  const err = (name: string) => Object.assign(new Error('x'), { name });

  it('denied → mic_denied', () => {
    expect(captureErrorCode(err('NotAllowedError'))).toBe('mic_denied');
    expect(captureErrorCode(err('SecurityError'))).toBe('mic_denied');
  });

  it('a removed or absent device → device_lost (main falls back to the system default)', () => {
    expect(captureErrorCode(err('OverconstrainedError'))).toBe('device_lost');
    expect(captureErrorCode(err('NotFoundError'))).toBe('device_lost');
  });

  it('anything else → audio_failed', () => {
    expect(captureErrorCode(err('NotReadableError'))).toBe('audio_failed');
    expect(captureErrorCode('boom')).toBe('audio_failed');
    expect(captureErrorCode(undefined)).toBe('audio_failed');
  });
});
