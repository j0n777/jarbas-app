import { VoiceState } from '@jarbas/protocol';
import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { isUserActivation } from '../real-click';
import type { VoiceActions } from '../voice/actions';
import { VOICE_CHECKING_LABEL } from '../voice/model';
import { VoiceShape } from '../voice/VoiceShape';
import { RECOMMENDED_PACK, VOICE_PACKS, applyPack, packPlan, packProgress } from '../voice/packs';
import { MicTest, hasMicProblem } from './MicTest';
import { formatBytes } from './Voice';
import { NOT_YET_LABEL, UNSUPPORTED_LABEL, WAKE_WORD_OFF_HINT } from './VoiceSetup';

export const VOICE_STEP_LEAD =
  'A voz é opcional: com ela você chama o Jarbas pelo nome ou com duas palmas e ouve as respostas. Nada é baixado nem ligado sem o seu clique, e você pode avançar a qualquer momento.';
export const VOICE_ENGINES_HINT = 'O download vem só de endereços fixos, cada arquivo é conferido pelo SHA-256 e nada sai desta máquina.';
export const VOICE_PACK_UNAVAILABLE = 'Os motores de voz desta instalação não estão disponíveis para baixar; dá para avançar e voltar depois em Voz.';
export const WORD_RECOGNITION_NOTE =
  'O reconhecimento da palavra “Jarbas” com o modelo de fábrica pode não pegar algumas vozes. Se isso acontecer, você pode chamar o Jarbas com duas palmas ou digitando.';
export const WORD_NOT_HEARD_LINE = 'Não ouvi? Tudo bem: chame com duas palmas ou digite, e grave sua voz se quiser.';
/** The word was not heard this long after the microphone check became possible: the optional recording is emphasised. */
export const WORD_PATIENCE_MS = 20_000;
/** A click main never answers (identical states are not re-sent) stops holding the step after this (as in the wizard). */
const SETTLE_MS = 4_000;

export interface FirstRunVoiceProps {
  /** The raw `voice_state` from the store (undefined until main reports it). */
  voiceState: unknown;
  /** Undefined: the host did not wire the voice. */
  actions: VoiceActions | undefined;
  /** "Melhorar o reconhecimento da minha voz": opens the voice assistant at its (optional) recording step. */
  onImprove(): void;
  trustedOnly: boolean;
}

/**
 * Tutorial step 5 "Voz" (spec A.5): microphone test, the word check, how the voice sounds (presets, sliders, "Ouvir"), and the optional recording.
 * It reuses the voice assistant's backend: `open {mic}` once the state is there (no turn opens while it is open — the
 * microphone check and the word check run in that step), exactly one `close` when the step goes away. Download, turning
 * the voice on and speaking happen only on a click. Everything shown is a fixed PT-BR label of a code. Never blocks.
 */
export function FirstRunVoice({ voiceState, actions, onImprove, trustedOnly }: FirstRunVoiceProps) {
  const parsedState = VoiceState.safeParse(voiceState);
  const voice = parsedState.success ? parsedState.data : undefined;
  const s = voice?.setup;
  const hasSetup = s !== undefined;
  const setupRef = useRef(actions?.setup);
  setupRef.current = actions?.setup;
  const opened = useRef(false);

  // open once (the first valid setup); one close when the step unmounts (back, forward, Pular, Concluir, Esc)
  useEffect(() => {
    if (!hasSetup || opened.current) return;
    opened.current = true;
    setupRef.current?.({ action: 'open', step: 'mic' });
  }, [hasSetup]);
  useEffect(
    () => () => {
      if (!opened.current) return;
      opened.current = false;
      setupRef.current?.({ action: 'close' });
    },
    [],
  );

  // a click holds the buttons until main answers with a new voice_state (or SETTLE_MS)
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    clearTimeout(settle.current);
    busyRef.current = false;
    setBusy(false);
  }, [voiceState]);
  useEffect(() => () => clearTimeout(settle.current), []);
  const click = (fn: () => void) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    clearTimeout(settle.current);
    settle.current = setTimeout(() => {
      busyRef.current = false;
      setBusy(false);
    }, SETTLE_MS);
    try {
      fn();
    } catch {
      clearTimeout(settle.current);
      busyRef.current = false;
      setBusy(false);
    }
  };

  // 20 s after the word check became possible without the word being heard
  const possible =
    voice !== undefined &&
    hasSetup &&
    voice.enabled &&
    !voice.muted &&
    voice.engines.whisper === 'ready' &&
    voice.engines.wake === 'ready' &&
    voice.settings.wakeWord &&
    !hasMicProblem(voice);
  const heard = s?.checks.word === true;
  const [patient, setPatient] = useState(false);
  useEffect(() => {
    setPatient(false);
    if (!possible || heard) return;
    const t = setTimeout(() => setPatient(true), WORD_PATIENCE_MS);
    return () => clearTimeout(t);
  }, [possible, heard]);

  if (!actions || !voice || !s) {
    return (
      <div className="jfr-body" data-step="voice">
        <p className="jfr-lead">{VOICE_STEP_LEAD}</p>
        <p className="jdlg-empty">{voiceState === undefined ? NOT_YET_LABEL : UNSUPPORTED_LABEL}</p>
      </div>
    );
  }
  const real = (e: MouseEvent<HTMLButtonElement>) => isUserActivation(e, trustedOnly);

  const enginesReady = voice.engines.whisper === 'ready' && voice.engines.piper === 'ready';
  const pack = VOICE_PACKS.find((p) => p.id === RECOMMENDED_PACK)!;
  const plan = packPlan(pack, voice.items);
  const progress = packProgress(pack, voice.items);

  let body: ReactNode;
  if (voice.checking) {
    body = <p className="jdlg-hint">{VOICE_CHECKING_LABEL}</p>;
  } else if (!enginesReady) {
    const size = formatBytes(plan.bytes);
    const name = `Baixar o pacote recomendado (${pack.label}, ${size})`;
    body = (
      <>
        <p>{pack.hint}</p>
        {plan.downloading ? (
          <div className="jvs-progress">
            <p aria-live="polite">{`baixando o pacote ${pack.label}${progress !== undefined ? ` · ${Math.round(progress * 100)}%` : '…'}`}</p>
            {progress !== undefined && <progress max={100} value={Math.round(progress * 100)} aria-label="Progresso do download" />}
          </div>
        ) : plan.download.length === 0 ? (
          <p className="jdlg-hint">{VOICE_PACK_UNAVAILABLE}</p>
        ) : (
          <button
            type="button"
            className="jdlg-btn"
            aria-label={name}
            disabled={busy}
            onClick={(e) => {
              if (real(e)) click(() => applyPack(pack, voice, actions));
            }}
          >
            {name}
          </button>
        )}
        <p className="jdlg-hint">{VOICE_ENGINES_HINT}</p>
      </>
    );
  } else if (!voice.enabled) {
    body = (
      <>
        <p>Os motores já estão instalados, mas a voz está desligada.</p>
        <button
          type="button"
          className="jdlg-btn"
          disabled={busy}
          onClick={(e) => {
            if (real(e)) click(() => actions.set({ enabled: true }));
          }}
        >
          Ligar a voz
        </button>
      </>
    );
  } else {
    body = (
      <>
        <section aria-label="Microfone" className="jfr-voice-block">
          <MicTest
            voice={voice}
            setup={s}
            hold={busy}
            onDevice={(id) => click(() => actions.set({ settings: { inputDeviceId: id } }))}
            onMeter={(on) => click(() => actions.setup?.({ action: 'meter', on }))}
          />
        </section>
        <section aria-label="Palavra Jarbas" className="jfr-voice-block">
          <p>{`Diga “Jarbas”: ${s.checks.word ? '✓ palavra ouvida' : 'aguardando…'}`}</p>
          {!voice.settings.wakeWord && <p className="jdlg-hint is-warn">{WAKE_WORD_OFF_HINT}</p>}
          {voice.engines.wake !== 'ready' && <p className="jdlg-hint">modelo da palavra ainda não instalado: só as palmas funcionam</p>}
        </section>
        <section aria-label="Escolha da voz" className="jfr-voice-block jfr-voice-style">
          <p className="jdlg-label">Como o Jarbas deve soar?</p>
          <VoiceShape
            voice={voice}
            disabled={busy}
            onSet={(settings) => click(() => actions.set({ settings }))}
            onDownload={(ids) => click(() => ids.forEach((id) => actions.download(id)))}
            onPreview={actions.setup && (() => click(() => actions.setup?.({ action: 'preview_voice' })))}
            formatBytes={formatBytes}
            accept={real}
          />
        </section>
      </>
    );
  }

  const emphasise = patient && !heard;
  return (
    <div className="jfr-body" data-step="voice">
      <p className="jfr-lead">{VOICE_STEP_LEAD}</p>
      {body}
      <section aria-label="Gravar a própria voz" className="jfr-voice-block">
        <p className="jdlg-hint">{WORD_RECOGNITION_NOTE}</p>
        {emphasise && (
          <p className="jdlg-hint is-warn" role="status">
            {WORD_NOT_HEARD_LINE}
          </p>
        )}
        <button
          type="button"
          className={emphasise ? 'jdlg-btn primary' : 'jdlg-btn'}
          disabled={busy}
          onClick={(e) => {
            if (real(e)) onImprove();
          }}
        >
          Melhorar o reconhecimento da minha voz (opcional)
        </button>
      </section>
    </div>
  );
}
