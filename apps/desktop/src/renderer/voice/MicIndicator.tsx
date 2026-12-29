import type { VoiceState } from '@jarbas/protocol';
import { Icon } from '../ui/Icon';
import { micView } from './model';
import './voice.css';

const MIC_WORD: Record<VoiceState['mic'], string> = { off: 'Desligado', watching: 'Aguardando', listening: 'Ouvindo', recording: 'Gravando' };

/**
 * The island's microphone (spec §2): off, watching (energy/VAD/word only — nothing transcribed) or listening (being
 * transcribed), said in one visible word, plus mute on the mic itself. Without usable engines it is a muted-mic icon with a status dot ("voz indisponível…" in its
 * tooltip and label) and offers no mute. Clicking the icon opens
 * the "Voz" dialog (Task 10). `routine` (Plan 3R): the routine running right now, shown as "rotina: ‹nome›" while it
 * lasts. Every label is a fixed PT-BR text; nothing from main is shown raw (names come sanitized from the store).
 */
export function MicIndicator({ voice, onToggleMute, onOpen, routine }: { voice: VoiceState; onToggleMute(muted: boolean): void; onOpen(): void; routine?: string }) {
  const view = micView(voice)!;
  const label = `Microfone: ${view.label}${view.muted ? ' (mudo)' : ''}${routine !== undefined ? ` · rotina: ${routine}` : ''}`;
  return (
    <span className="jv-mic" data-ui="mic" data-mic={view.mode} data-unavailable={view.unavailable || undefined} role="group" aria-label={label} title={label}>
      {voice.enabled && !view.unavailable && (
        <button type="button" className={`jv-mute${view.muted ? ' is-muted' : ''}`} aria-label={view.muted ? 'Ativar microfone' : 'Silenciar microfone'} title={view.muted ? 'Ativar microfone' : 'Silenciar microfone'} onClick={() => onToggleMute(!view.muted)}>
          <Icon name="voice" size={16} />
        </button>
      )}
      <button type="button" className="jv-open" aria-label={view.unavailable ? `Abrir voz (${view.label})` : 'Abrir voz'} title={label} onClick={onOpen}>
        {view.unavailable ? (
          // compact: a muted mic with a small status dot; the full text is in the tooltip and the label, and the call to
          // action ("baixe os motores") is the badge on Menu → Voz e autonomia → Voz
          <span className="jv-mic-off" data-ui="mic-off" aria-hidden="true">
            <Icon name="voice" size={16} />
            <span className="jv-mic-dot" />
          </span>
        ) : (
          <>
            {voice.enabled ? <span className="jv-mic-icon" aria-hidden="true" /> : <Icon name="voice" size={16} />}
            <span className="jv-mic-word">{voice.checking ? 'Verificando' : view.muted ? 'Mudo' : MIC_WORD[view.mode]}</span>
          </>
        )}
        {routine !== undefined && (
          <span className="jv-mic-text" data-ui="routine">
            {`rotina: ${routine}`}
          </span>
        )}
      </button>
    </span>
  );
}
