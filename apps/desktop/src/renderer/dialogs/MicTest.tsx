import type { VoiceNotice, VoiceSetupState, VoiceState } from '@jarbas/protocol';
import { useId } from 'react';
import { VOICE_NOTICE_LABEL } from '../voice/model';

/** A problem with the microphone itself (the wizard's step ② and the tutorial's Voz step). */
export const MIC_PROBLEMS: ReadonlySet<VoiceNotice> = new Set(['mic_denied', 'device_lost', 'device_gave_up', 'audio_failed']);
export const MIC_OFF_LABEL = 'microfone desligado: ligue a voz (passo 1) e tire o mudo';
/** 3B.2: the microphone is only opened with the engines in place and the voice on — say which one is missing. */
export const MIC_OFF_ENGINES_LABEL = 'microfone desligado: os motores do passo 1 ainda não estão prontos (sem eles a voz não liga)';
export const MIC_OFF_VOICE_LABEL = 'microfone desligado: ligue a voz (passo 1)';
export const MIC_MUTED_LABEL = 'microfone no mudo: tire o mudo em Voz';
export const MIC_STARTING_LABEL = 'microfone desligado: a captura ainda não começou; aguarde ou use “Reiniciar motores” em Voz → Geral → Avançado';

/** Main is still checking the engine files at start: they only look missing. */
export const MIC_CHECKING_LABEL = 'microfone desligado: o Jarbas ainda está conferindo os motores de voz; aguarde um instante';

export function micOffLabel(v: { enabled: boolean; muted: boolean; checking?: boolean | undefined; engines: { whisper: string; piper: string } }): string {
  if (v.checking) return MIC_CHECKING_LABEL;
  if (v.engines.whisper !== 'ready') return MIC_OFF_ENGINES_LABEL;
  if (!v.enabled) return MIC_OFF_VOICE_LABEL;
  if (v.muted) return MIC_MUTED_LABEL;
  return MIC_STARTING_LABEL;
}

/** The microphone is off or has a standing problem (the test cannot start until it is fixed). */
export const hasMicProblem = (voice: VoiceState): boolean => voice.mic === 'off' || (voice.notice !== undefined && MIC_PROBLEMS.has(voice.notice));

const clampDb = (db: number) => Math.max(-60, Math.min(0, db));

export interface MicTestProps {
  voice: VoiceState;
  setup: VoiceSetupState;
  /** Every control is held (a click is waiting for main's answer, or the assistant is busy). */
  hold: boolean;
  /** null: the system default. Only ids of the listed devices reach here. */
  onDevice(id: string | null): void;
  onMeter(on: boolean): void;
}

/** The microphone picker and the level meter, shared by the voice assistant (step ②) and the tutorial's Voz step. */
export function MicTest({ voice, setup: s, hold, onDevice, onMeter }: MicTestProps) {
  const micId = useId();
  const micProblem = hasMicProblem(voice);
  const db = s.meter ? clampDb(s.meter.db) : -60;
  return (
    <>
      {micProblem && (
        <div role="alert" className="jdlg-error">
          {voice.notice && MIC_PROBLEMS.has(voice.notice) ? VOICE_NOTICE_LABEL[voice.notice] : micOffLabel(voice)}
        </div>
      )}
      <label htmlFor={micId}>Microfone</label>
      <select
        id={micId}
        value={voice.settings.inputDeviceId ?? ''}
        disabled={hold}
        onChange={(e) => {
          const v = e.target.value;
          if (v === '') onDevice(null);
          else if (voice.devices.inputs.some((d) => d.id === v)) onDevice(v);
        }}
      >
        <option value="">Padrão do sistema</option>
        {voice.devices.inputs.map((d) => (
          <option key={d.id} value={d.id}>
            {d.label}
          </option>
        ))}
      </select>
      <button type="button" className="jdlg-btn" aria-pressed={s.meterOn} disabled={hold || (micProblem && !s.meterOn)} onClick={() => onMeter(!s.meterOn)}>
        {s.meterOn ? 'Parar o teste' : 'Testar microfone'}
      </button>
      {s.meterOn && (
        <div className="jvs-meter" role="meter" aria-label="Nível do microfone" aria-valuemin={-60} aria-valuemax={0} aria-valuenow={Math.round(db)}>
          <span style={{ width: `${Math.round(((db + 60) / 60) * 100)}%` }} />
        </div>
      )}
      {s.meterOn && s.meter && <span className="jdlg-hint">{`${Math.round(s.meter.db)} dB`}</span>}
    </>
  );
}
