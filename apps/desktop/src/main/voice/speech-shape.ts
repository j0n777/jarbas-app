import { SPEECH_PITCH, SPEECH_RATE, type VoiceSettings } from '@jarbas/protocol';

/**
 * The voice's rate and pitch, the same way for both engines and with no audio processing of our own: the PCM is played
 * at a lower (or higher) sample rate, which moves the pitch and the timbre together (a bigger chest, not just a lower
 * note), and the engine is asked to speak faster (or slower) by the same factor, so only the chosen rate is heard.
 */
export interface SpeechShape {
  rate: number;
  /** Semitones. */
  pitch: number;
}
export const NEUTRAL_SHAPE: SpeechShape = { rate: SPEECH_RATE.default, pitch: SPEECH_PITCH.default };

export const speechShape = (s: Pick<VoiceSettings, 'speechRate' | 'speechPitch'>): SpeechShape => ({
  rate: s.speechRate ?? SPEECH_RATE.default,
  pitch: s.speechPitch ?? SPEECH_PITCH.default,
});

const pitchRatio = (shape: SpeechShape): number => 2 ** (shape.pitch / 12);
/** The sample rate the engine's PCM is played at. */
export const playbackRate = (sampleRate: number, shape: SpeechShape): number => Math.round(sampleRate * pitchRatio(shape));
/** How fast the engine must speak (1 = its own pace) for `shape.rate` to be what is heard. */
export const synthSpeed = (shape: SpeechShape): number => shape.rate / pitchRatio(shape);
/** Changes whenever the engines must be restarted: both take the speed as a start argument. */
export const shapeKey = (s: Pick<VoiceSettings, 'speechRate' | 'speechPitch'>): string => {
  const { rate, pitch } = speechShape(s);
  return `${rate}/${pitch}`;
};
