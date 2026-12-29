import type { VoiceSettings, VoiceSetupRequest } from '@jarbas/protocol';
import type { JarbasApi } from '../../shared/ipc';

export interface VoiceActions {
  set(patch: { enabled?: boolean; muted?: boolean; settings?: Partial<VoiceSettings>; restart?: true }): void;
  /** One item of the fixed table (the "Baixar" click). */
  download(item: string): void;
  stopSpeaking(): void;
  /** Plan 3B.1: one click in the voice assistant (no path: every folder and argv is main's). Optional in doubles. */
  setup?(req: Omit<VoiceSetupRequest, 'type'>): void;
  /** Camera vision's opt-in switch ("Ligar câmera" in the Voz dialog); main alone opens the camera. Optional in doubles. */
  setVision?(enabled: boolean): void;
  /** "Deixar o Jarbas olhar pela câmera" (second switch, off by default; main asks a native question when it turns on). Optional in doubles. */
  setVisionLook?(enabled: boolean): void;
}

/** Fire-and-forget messages to main (validated by the preload: strict allowlist); the result comes back in voice_state. */
export const voiceActions = (api: JarbasApi): VoiceActions => ({
  set: (patch) => api.send({ type: 'voice_set', ...patch }),
  download: (item) => api.send({ type: 'voice_download', item }),
  stopSpeaking: () => api.send({ type: 'voice_stop_speaking' }),
  setup: (req) => api.send({ type: 'voice_setup', ...req }),
  setVision: (enabled) => api.send({ type: 'vision_set', enabled }),
  setVisionLook: (enabled) => api.send({ type: 'vision_look_set', enabled }),
});
