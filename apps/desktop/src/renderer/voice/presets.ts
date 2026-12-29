import { SPEECH_PITCH, SPEECH_RATE, SPEECH_ROBOT, type VoiceItemState, type VoiceSettings } from '@jarbas/protocol';

/**
 * Ready-made voices: one click sets the engine, the voice and its shape together (the sliders then fine-tune it). Nothing
 * here downloads: a preset that needs Kokoro says so until its files are installed.
 */
export interface VoicePreset {
  id: 'jarvis' | 'britanico' | 'leve' | 'original';
  label: string;
  hint: string;
  settings: Required<Pick<VoiceSettings, 'speech' | 'speechRate' | 'speechPitch' | 'speechRobot'>> & Pick<VoiceSettings, 'kokoroVoice'>;
}

export const VOICE_PRESETS: readonly VoicePreset[] = [
  { id: 'jarvis', label: 'Jarvis', hint: 'Grave e séria, com um leve metálico.', settings: { speech: 'kokoro', kokoroVoice: 'jarbas_grave', speechRate: 1, speechPitch: 0, speechRobot: 0.5 } },
  { id: 'britanico', label: 'Mordomo britânico', hint: 'Grave, com um toque de sotaque britânico.', settings: { speech: 'kokoro', kokoroVoice: 'jarbas_britanico', speechRate: 1, speechPitch: -1, speechRobot: 0.5 } },
  { id: 'leve', label: 'Grave leve', hint: 'A voz original engrossada; não baixa nada a mais.', settings: { speech: 'piper', speechRate: 1, speechPitch: -4, speechRobot: 0.5 } },
  { id: 'original', label: 'Original', hint: 'A voz de fábrica, sem ajuste.', settings: { speech: 'piper', speechRate: SPEECH_RATE.default, speechPitch: SPEECH_PITCH.default, speechRobot: SPEECH_ROBOT.default } },
];

/** The preset the settings match exactly, if any (a moved slider makes the voice "personalizada"). */
export function currentPreset(s: VoiceSettings): VoicePreset | undefined {
  return VOICE_PRESETS.find(
    ({ settings: p }) =>
      p.speech === (s.speech ?? 'piper') &&
      (p.speech !== 'kokoro' || p.kokoroVoice === (s.kokoroVoice ?? 'jarbas')) &&
      p.speechRate === (s.speechRate ?? SPEECH_RATE.default) &&
      p.speechPitch === (s.speechPitch ?? SPEECH_PITCH.default) &&
      p.speechRobot === (s.speechRobot ?? SPEECH_ROBOT.default),
  );
}

/** The Kokoro files still to download (`missing` is empty once they are all there). */
export function kokoroDownload(items: readonly VoiceItemState[]): { missing: string[]; bytes: number; downloading: boolean; available: boolean } {
  const mine = items.filter((i) => i.engine === 'kokoro');
  const missing = mine.filter((i) => i.state === 'missing' || i.state === 'error');
  return {
    missing: missing.map((i) => i.id),
    bytes: missing.reduce((a, i) => a + i.bytes, 0),
    downloading: mine.some((i) => i.state === 'downloading'),
    available: mine.length > 0 && mine.every((i) => i.state !== 'unavailable'),
  };
}
