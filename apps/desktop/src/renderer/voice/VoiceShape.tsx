import { SPEECH_PITCH, SPEECH_RATE, SPEECH_ROBOT, type VoiceSettings, type VoiceState } from '@jarbas/protocol';
import { type MouseEvent, useId, useState } from 'react';
import { VOICE_PRESETS, currentPreset, kokoroDownload } from './presets';

type ShapeKey = 'speechRate' | 'speechPitch' | 'speechRobot';
const decimal = (v: number): string => String(Number(v.toFixed(2))).replace('.', ',');
const SLIDERS: readonly { key: ShapeKey; label: string; low: string; high: string; range: { min: number; max: number; step: number; default: number }; text(v: number): string }[] = [
  { key: 'speechRate', label: 'Velocidade', low: 'mais lenta', high: 'mais rápida', range: SPEECH_RATE, text: (v) => `${decimal(v)}×` },
  { key: 'speechPitch', label: 'Tom', low: 'mais grave', high: 'mais aguda', range: SPEECH_PITCH, text: (v) => (v > 0 ? `+${v}` : String(v)) },
  { key: 'speechRobot', label: 'Efeito robótico', low: 'natural', high: 'metálica', range: SPEECH_ROBOT, text: (v) => `${Math.round(v * 100)}%` },
];

export interface VoiceShapeProps {
  voice: Pick<VoiceState, 'settings' | 'items' | 'engines' | 'enabled'>;
  disabled: boolean;
  onSet(settings: Partial<VoiceSettings>): void;
  onDownload(ids: readonly string[]): void;
  /** Absent: the host cannot play the test sentence. */
  onPreview: (() => void) | undefined;
  formatBytes(n: number): string;
  /** The tutorial counts only browser-generated clicks. */
  accept?(e: MouseEvent<HTMLButtonElement>): boolean;
}

/** "Estilo da voz": ready-made voices and "Ouvir"; rate, pitch and the metallic effect under "Ajustar voz". Every change is one voice_set; a slider sends on release. */
export function VoiceShape({ voice, disabled, onSet, onDownload, onPreview, formatBytes, accept = () => true }: VoiceShapeProps) {
  const id = useId();
  const [draft, setDraft] = useState<{ key: ShapeKey; v: number } | undefined>();
  const s = voice.settings;
  const picked = currentPreset(s);
  const kokoroReady = voice.engines.kokoro === 'ready';
  const kokoro = kokoroDownload(voice.items);
  const commit = (key: ShapeKey, saved: number) => {
    if (draft?.key !== key) return;
    setDraft(undefined);
    if (draft.v !== saved) onSet({ [key]: draft.v });
  };
  return (
    <div className="jv-shape">
      <div className="jv-presets" role="group" aria-label="Estilo da voz">
        {VOICE_PRESETS.map((p) => {
          const locked = p.settings.speech === 'kokoro' && !kokoroReady;
          return (
            <button key={p.id} type="button" className="jv-preset" aria-pressed={picked?.id === p.id} disabled={disabled || locked} onClick={(e) => accept(e) && picked?.id !== p.id && onSet(p.settings)}>
              <span className="jv-preset-name">{p.label}</span>
              <span className="jv-preset-hint">{p.hint}</span>
            </button>
          );
        })}
      </div>
      {!kokoroReady && kokoro.available && (
        <div className="jv-shape-download">
          <span className="jdlg-hint">{kokoro.downloading ? 'Baixando a voz natural…' : 'Jarvis e Mordomo britânico usam a voz natural (Kokoro).'}</span>
          {!kokoro.downloading && kokoro.missing.length > 0 && (
            <button type="button" className="jdlg-btn" disabled={disabled} onClick={(e) => accept(e) && onDownload(kokoro.missing)}>
              {`Baixar a voz natural (${formatBytes(kokoro.bytes)})`}
            </button>
          )}
        </div>
      )}
      <div className="jv-shape-foot">
        <button type="button" className="jdlg-btn" disabled={disabled || !onPreview || !voice.enabled} onClick={(e) => accept(e) && onPreview?.()}>
          Ouvir
        </button>
        <span className="jdlg-hint">{picked ? `Estilo: ${picked.label}` : 'Estilo: personalizado'}</span>
        {!voice.enabled && <span className="jdlg-hint">Ligue a voz para ouvir.</span>}
      </div>
      <details className="jdlg-more">
        <summary>Ajustar voz</summary>
        <div className="jdlg-more-body">
          {SLIDERS.map(({ key, label, low, high, range, text }) => {
            const saved = s[key] ?? range.default;
            const v = draft?.key === key ? draft.v : saved;
            const done = () => commit(key, saved);
            return (
              <div key={key} className="jv-slider">
                <label htmlFor={`${id}-${key}`}>{label}</label>
                <output htmlFor={`${id}-${key}`}>{text(v)}</output>
                <input
                  id={`${id}-${key}`}
                  type="range"
                  min={range.min}
                  max={range.max}
                  step={range.step}
                  value={v}
                  aria-valuetext={text(v)}
                  disabled={disabled}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n) && n >= range.min && n <= range.max) setDraft({ key, v: n });
                  }}
                  onPointerUp={done}
                  onPointerCancel={done}
                  onLostPointerCapture={done}
                  onKeyUp={done}
                  onBlur={done}
                />
                <span className="jv-slider-ends" aria-hidden="true">
                  <span>{low}</span>
                  <span>{high}</span>
                </span>
              </div>
            );
          })}
        </div>
      </details>
    </div>
  );
}
