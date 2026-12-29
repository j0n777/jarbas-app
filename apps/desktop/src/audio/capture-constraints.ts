/**
 * The microphone's processing for the voice pipeline (getUserMedia constraints).
 *
 * Fix voz-real, measured A/B in the real loop (speaker → FIFINE K658, same ElevenLabs/Piper phrases): with noise
 * suppression and AGC OFF the turn's voiced audio dropped (lu: 450–990 ms vs 1050–1340 ms of a ~1.5 s command) and
 * small's transcripts got worse ("Ja, ja, ja…" twice); wake hits were the same within noise (7/24 vs 8/24). The
 * user's own wake model was also trained through this processed stream. So all three stay ON for now — one place to
 * flip them (speech recognisers usually prefer the raw signal; note Chromium's AGC on Windows moves the OS mic volume).
 */
export const CAPTURE_PROCESSING = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
} as const;

/** The `audio` constraints of the capture (`deviceId` exact when the user picked one). */
export function captureConstraints(inputDeviceId: string | null): MediaTrackConstraints {
  return {
    ...(inputDeviceId ? { deviceId: { exact: inputDeviceId } } : {}),
    channelCount: 1,
    ...CAPTURE_PROCESSING,
  };
}
