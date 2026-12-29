import { describe, expect, it } from 'vitest';
import { CAPTURE_PROCESSING, captureConstraints } from '../../src/audio/capture-constraints';

describe('capture constraints (fix voz-real)', () => {
  it('echo cancellation, noise suppression and AGC on (the real-loop A/B: better voiced audio and transcripts than off)', () => {
    expect(CAPTURE_PROCESSING).toEqual({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
    expect(captureConstraints(null)).toEqual({ channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true });
    expect(captureConstraints('mic-2')).toEqual({ deviceId: { exact: 'mic-2' }, channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true });
  });
});
