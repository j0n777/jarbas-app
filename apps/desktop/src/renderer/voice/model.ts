/** Pure helpers of the voice in the renderer (Plan 3B): the island's mic indicator and what the dock shows. */
import type { KokoroVoice, MicState, PiperVoice, SpeechEngine, VoiceErrorCode, VoiceNotice, VoiceState } from '@jarbas/protocol';
import { livePartial } from '../orb/model';

export const MIC_LABEL: Record<MicState, string> = {
  off: 'microfone desligado',
  watching: 'vigiando (nada é transcrito)',
  listening: 'ouvindo (transcrevendo)',
  recording: 'gravando (clipe do assistente de voz)',
};

/**
 * Shown instead of the mic state while the transcription engine is not usable (not downloaded, not verified); the same
 * copy is the `engine_missing` notice and the Voz dialog's hint.
 */
export const VOICE_UNAVAILABLE_LABEL = 'voz indisponível: baixe os motores';

/** Shown while main is still checking the engine files at start: nothing is missing yet. */
export const VOICE_CHECKING_LABEL = 'preparando a voz…';
/** An item's state while that first check runs (never "faltando", never a download button). */
export const ITEM_CHECKING_LABEL = 'verificando…';

/** The controller's error codes as the user reads them (fixed PT-BR; main's free `detail` text is never shown). */
export const VOICE_ERROR_LABEL: Record<VoiceErrorCode, string> = {
  transcribe_failed: 'a transcrição falhou',
  transcribe_timeout: 'a transcrição demorou demais',
  send_failed: 'não enviado',
  speak_failed: 'a fala falhou',
  brain_stop_failed: 'não parou o cérebro',
  audio_stalled: 'o áudio do microfone parou',
  port_failed: 'falha interna da voz',
};

/** main's standing conditions (spec §7) as the user reads them: fixed PT-BR labels of codes, never main's text. */
export const VOICE_NOTICE_LABEL: Record<VoiceNotice, string> = {
  cpu_fallback: 'transcrição em CPU',
  device_lost: 'dispositivo de áudio removido',
  mic_denied: 'microfone negado',
  audio_failed: 'falha no áudio',
  engine_missing: VOICE_UNAVAILABLE_LABEL,
  device_gave_up: 'nenhum dispositivo de áudio funcionou; use reiniciar',
  wake_user_invalid: 'o modelo da sua voz não conferiu: usando o modelo padrão',
};

export interface MicView {
  mode: MicState;
  label: string;
  muted: boolean;
  /** The engines are missing or failed verification: the indicator reads "voz indisponível" and offers no mute. */
  unavailable?: true;
}

const isUnavailable = (v: VoiceState): boolean => v.engines.whisper !== 'ready';

/** The island's mic icon (spec §2): undefined until main reported the voice. */
export function micView(v: VoiceState | undefined): MicView | undefined {
  if (!v) return undefined;
  if (v.checking) return { mode: v.mic, label: VOICE_CHECKING_LABEL, muted: v.muted };
  if (isUnavailable(v)) return { mode: v.mic, label: VOICE_UNAVAILABLE_LABEL, muted: v.muted, unavailable: true };
  return { mode: v.mic, label: MIC_LABEL[v.mic], muted: v.muted };
}

/**
 * The label of a voice in error: its code (a send that failed keeps the heard text: "não enviado: <heard>", spec §7),
 * else main's notice, else the engine that failed, else a generic one.
 */
function errorLabel(v: VoiceState): string {
  if (v.lastError === 'send_failed' && v.heard) return `${VOICE_ERROR_LABEL.send_failed}: ${v.heard}`;
  if (v.lastError) return VOICE_ERROR_LABEL[v.lastError];
  if (v.notice) return VOICE_NOTICE_LABEL[v.notice];
  if (v.engines.piper === 'error') return 'o motor de fala parou';
  if (v.engines.whisper === 'error') return 'o motor de transcrição falhou';
  return 'falha na voz';
}

export interface LiveVoice {
  /** The microphone is being transcribed (reactor pulses). `watching` is not listening: the reactor stays as it is. */
  listening: boolean;
  /** Jarbas is speaking (reactor wave). */
  speaking: boolean;
  /** The utterance's corrected part (white). */
  heard?: string;
  /** The utterance's provisional part (grey). */
  partial?: string;
  /** The orb's spectrum: mic level 0…1, only while the mic is listening and the voice service forwards one. */
  level?: number;
  /** A fixed PT-BR label while the voice is in error. */
  error?: string;
  /** Outside the error phase: main's standing notice as a fixed label ("transcrição em CPU"). */
  notice?: string;
}

/**
 * What the dock shows of the voice: the reactor flags, and the live transcript only while it is current (listening,
 * transcribing/sending, or the error that kept it, e.g. "não enviado"); after the answer the caption is the answer.
 */
export function liveVoice(v: VoiceState | undefined): LiveVoice {
  if (!v) return { listening: false, speaking: false };
  // the voice team's optional additions (orb contract): `partialText` (live transcript, wins over `partial`), `level` (0…1)
  const ext = v as VoiceState & { partialText?: string; level?: number };
  const out: LiveVoice = { listening: v.mic === 'listening', speaking: v.phase === 'speaking' };
  if (v.phase === 'listening' || v.phase === 'thinking' || v.phase === 'error') {
    if (v.heard) out.heard = v.heard;
    const partial = livePartial({ partial: v.partial, ...(ext.partialText !== undefined ? { partialText: ext.partialText } : {}) });
    if (partial) out.partial = partial;
  }
  if (out.listening && typeof ext.level === 'number' && Number.isFinite(ext.level)) out.level = Math.min(1, Math.max(0, ext.level));
  if (v.phase === 'error') out.error = errorLabel(v);
  else if (v.notice) out.notice = VOICE_NOTICE_LABEL[v.notice];
  return out;
}

/** The response voices as the user reads them (the "Voz" dialog and the tutorial's Voz step). */
export const PIPER_VOICE_LABEL: Record<PiperVoice, string> = { 'pt_BR-faber-medium': 'faber (média, padrão)', 'pt_BR-edresson-low': 'edresson (baixa)' };

/** The speech engines and the Kokoro voices as the user reads them (the "Voz" dialog). */
export const SPEECH_ENGINE_LABEL: Record<SpeechEngine, string> = { piper: 'Piper (leve, padrão)', kokoro: 'Kokoro (voz natural, ~360 MB, só CPU)' };
export const KOKORO_VOICE_LABEL: Record<KokoroVoice, string> = {
  jarbas: 'Jarbas (voz própria, mistura)',
  jarbas_grave: 'Jarbas grave (mistura)',
  jarbas_britanico: 'Jarbas britânico (mistura)',
  pm_alex: 'alex (masculina)',
  pm_santa: 'santa (masculina)',
  pf_dora: 'dora (feminina)',
};
