import { SETUP_CLIP_MAX, type SetupErrorCode, type SetupStep, type VoiceSetupRequest, VoiceState, setupPrompt } from '@jarbas/protocol';
import { useEffect, useId, useRef, useState } from 'react';
import type { VoiceActions } from '../voice/actions';
import { ITEM_CHECKING_LABEL } from '../voice/model';
import { VOICE_PACKS, type VoicePack, applyPack, packPlan } from '../voice/packs';
import { MODEL_KIND_LABEL, PHRASE_LABEL, SETUP_ERROR_LABEL, STEP_ORDER, STEP_TITLE, TRAIN_STEP_LABEL, resultLines } from '../voice/setup-model';
import { MIC_CHECKING_LABEL, MIC_MUTED_LABEL, MIC_OFF_ENGINES_LABEL, MIC_OFF_LABEL, MIC_OFF_VOICE_LABEL, MIC_STARTING_LABEL, MicTest, micOffLabel } from './MicTest';
import { Modal } from './Modal';
import './voice-tabs.css';
import { RECOMMENDED_PACK } from '../voice/packs';
import { ITEM_STATE_LABEL, formatBytes } from './Voice';

export const SETUP_TITLE = 'Configurar a voz';
export const RECORDINGS_HINT =
  'Os clipes ficam só em ~/jarbas-wakeword-recordings (fora do Jarbas e do repositório), nunca saem desta máquina e podem ser apagados aqui.';
export const PREPARE_HINT = 'Instala o necessário (pode incluir o Python 3.11). Leva alguns minutos.';
export const PREPARE_DETAILS =
  'Preparar ambiente cria tools/wakeword/.venv e instala os pacotes conferidos por hash. Se o Python 3.11 não existir, ele é instalado em %LOCALAPPDATA% (py install 3.11). Só baixa esses pacotes.';
export const TRAIN_HINT = 'Leva de 20 a 60 minutos neste computador e só vale se passar no teste; até lá o modelo atual continua.';
export const TRAIN_DETAILS = 'O retreino usa só a CPU e junta as suas gravações às amostras sintéticas. O modelo novo só é ativado se passar na verificação.';
/**
 * Steps ④ and ⑤: nothing here has to be redone after a reinstall. True to the backup manifest (3S-1): the model
 * (voice/wake/jarbas-user.onnx) and its pin (voice-settings.json) always go in; the recordings only with the option.
 */
export const SAVED_HINT =
  'As gravações (em ~/jarbas-wakeword-recordings) e o modelo treinado (na pasta de dados do Jarbas) ficam salvos. O Backup leva sempre o modelo e o pino dele; as gravações, quando você marca “Também guardar gravações da minha voz”. Você não precisa repetir isto numa reinstalação: restaure o backup.';
// the microphone's labels live with the shared MicTest; re-exported for the callers of the assistant
export { MIC_CHECKING_LABEL, MIC_MUTED_LABEL, MIC_OFF_ENGINES_LABEL, MIC_OFF_LABEL, MIC_OFF_VOICE_LABEL, MIC_STARTING_LABEL, micOffLabel };
export const ENGINES_INTRO = 'Escolha um pacote. Um clique baixa o necessário e liga a voz. Nada é baixado sem o seu clique, e o seu áudio nunca sai deste computador.';
export const HASH_HINT = 'Cada arquivo é conferido pelo SHA-256 fixo antes de ser usado.';
/** The checks of ② / ⑤ only hear what Voz has on (a clap or the word turned off there never wakes). */
export const CLAPS_OFF_HINT = 'palmas desligadas em Voz → Chamar: ligue para conferir aqui';
export const WAKE_WORD_OFF_HINT = 'palavra “Jarbas” desligada em Voz → Chamar: ligue para conferir aqui';
export const NOT_YET_LABEL = 'Assistente de voz indisponível: o estado da voz ainda não chegou.';
export const UNSUPPORTED_LABEL = 'Assistente de voz indisponível nesta versão.';
/** A click main never answers (identical states are not re-sent) stops holding the assistant after this (as in Voz). */
const SETTLE_MS = 4_000;
/** "Apagar todas as gravações" needs a second click within this. */
const CONFIRM_MS = 5_000;

type SetupInput = Omit<VoiceSetupRequest, 'type'>;

/** Errors that belong to step ④ (the environment, the retraining, its verification, the model). */
const TRAIN_ERRORS: ReadonlySet<SetupErrorCode> = new Set([
  'env_missing',
  'env_failed',
  'train_failed',
  'train_timeout',
  'train_cancelled',
  'train_interrupted',
  'train_protocol',
  'verify_failed',
  'model_invalid',
]);

/** A retraining in progress — or one that ended in an error of step ④ — when the assistant opens: step ④ (otherwise ①). */
function initialStepOf(raw: unknown): SetupStep {
  const v = VoiceState.safeParse(raw);
  const s = v.success ? v.data.setup : undefined;
  if (s?.phase === 'training' || s?.phase === 'verifying') return 'train';
  if (s?.phase === 'error' && s.lastError !== undefined && TRAIN_ERRORS.has(s.lastError)) return 'train';
  return 'engines';
}

export interface VoiceSetupDialogProps {
  voice: VoiceState | undefined;
  actions: VoiceActions;
  onClose(): void;
  /** Where to open (the tutorial opens at the optional recording); otherwise ① or ④ as the state says. */
  initialStep?: SetupStep;
}

/**
 * The voice assistant (spec 3B.1 §2): ① motores ② microfone ③ gravar ④ retreinar ⑤ testar.
 * - Mount sends `open {step}` (it only marks the wizard active: no turn opens while it is open); each navigation sends
 *   `open {step}`; unmounting (Fechar, Esc, Concluir, Pular) sends one `close`. Nothing effectful without a click.
 * - Every effectful click sends exactly one message and holds the assistant (buttons disabled, Esc ignored) until the
 *   next voice_state, or 4 s.
 * - Everything shown comes from `voice_state.setup` as codes and counters, mapped to fixed PT-BR labels.
 */
export function VoiceSetupDialog({ voice: raw, actions, onClose, initialStep }: VoiceSetupDialogProps) {
  const [step, setStep] = useState<SetupStep>(() => initialStep ?? initialStepOf(raw));
  const [confirmAll, setConfirmAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const micId = useId();
  const setupRef = useRef(actions.setup);
  setupRef.current = actions.setup;
  const stepRef = useRef(step);
  stepRef.current = step;
  const opened = useRef(false);
  const hasSetup = VoiceState.safeParse(raw).data?.setup !== undefined;
  const rawRef = useRef(raw);
  rawRef.current = raw;

  // open once the assistant can show (a valid setup): it marks the wizard active; close on unmount (main stops the
  // meter; wakes open turns again). Under React StrictMode (dev) the mount runs twice: open, close, open — harmless.
  // A setup that arrives after mount (a retraining running, a step-④ error) picks the step once, before open is sent.
  useEffect(() => {
    if (!hasSetup || opened.current) return;
    opened.current = true;
    const st = initialStep ?? initialStepOf(rawRef.current);
    if (st !== stepRef.current) {
      setStep(st);
      stepRef.current = st;
    }
    setupRef.current?.({ action: 'open', step: stepRef.current });
  }, [hasSetup]);
  useEffect(
    () => () => {
      opened.current = false;
      setupRef.current?.({ action: 'close' });
    },
    [],
  );

  const release = () => {
    clearTimeout(settle.current);
    busyRef.current = false;
    setBusy(false);
  };
  // a new voice_state is main's answer: the assistant shows it and is free again
  useEffect(() => {
    release();
  }, [raw]);
  useEffect(() => () => clearTimeout(settle.current), []);
  useEffect(() => {
    if (!confirmAll) return;
    const t = setTimeout(() => setConfirmAll(false), CONFIRM_MS);
    return () => clearTimeout(t);
  }, [confirmAll]);

  const parsed = VoiceState.safeParse(raw);
  const voice = parsed.success ? parsed.data : undefined;
  const s = voice?.setup;
  // 3B.2: the per-item list opens by itself when a download starts or fails, and never closes by itself
  const [itemsOpen, setItemsOpen] = useState(false);
  const attention = !!voice?.items.some((i) => i.state === 'downloading' || i.state === 'error' || i.error !== undefined);
  useEffect(() => {
    if (attention) setItemsOpen(true);
  }, [attention]);
  if (!voice || !s) {
    return (
      <Modal title={SETUP_TITLE} onClose={onClose}>
        <p className="jdlg-empty">{raw === undefined ? NOT_YET_LABEL : UNSUPPORTED_LABEL}</p>
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn ghost" onClick={onClose} data-autofocus>
            Fechar
          </button>
        </div>
      </Modal>
    );
  }

  /** One effectful click: one message, then held until main answers (or SETTLE_MS). */
  const click = (fn: () => void) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    clearTimeout(settle.current);
    settle.current = setTimeout(release, SETTLE_MS);
    try {
      fn();
    } catch {
      release();
    }
  };
  const send = (req: SetupInput) => click(() => actions.setup?.(req));

  const locked = s.phase === 'recording' || s.phase === 'verifying';
  const training = s.phase === 'training' || s.phase === 'verifying';
  const hold = locked || busy;
  const enginesReady = voice.engines.whisper === 'ready' && voice.engines.piper === 'ready';
  // main is still checking the files at start: every item reads "missing" until it ends, so no download is offered yet
  const checking = voice.checking === true;
  const idx = STEP_ORDER.indexOf(step);
  const reachable = (st: SetupStep) => st !== 'record' || s.recordReady;
  /** Navigation: marks the step open in main (not effectful: it never records, measures or trains by itself). */
  const go = (to: SetupStep) => {
    // the current step: re-sending open would make main drop a pending clip and reset the checks
    if (to === step || hold || busyRef.current || !reachable(to)) return;
    setStep(to);
    setConfirmAll(false);
    actions.setup?.({ action: 'open', step: to });
  };
  const nextOk = step === 'engines' ? enginesReady : step === 'mic' ? s.recordReady : step === 'record' ? s.clips.count >= s.clips.min : true;
  const finish = () => {
    if (busyRef.current) return;
    actions.setup?.({ action: 'finish' });
    onClose();
  };
  const errorText = s.lastError ? `${SETUP_ERROR_LABEL[s.lastError]}${s.failedStep ? ` (etapa: ${TRAIN_STEP_LABEL[s.failedStep]})` : ''}` : undefined;
  const modelLine = `Modelo da palavra: ${MODEL_KIND_LABEL[s.modelKind]}`;

  /** 3B.2: one click per pack — the settings it implies, the voice on, then one download per missing item. */
  const takePack = (pack: VoicePack) => click(() => applyPack(pack, voice, actions));
  const engines = (
    <>
      <p>{ENGINES_INTRO}</p>
      <ul className="jvs-packs" aria-label="Pacotes de motores">
        {VOICE_PACKS.map((p) => {
          const plan = packPlan(p, voice.items);
          const size = formatBytes(plan.bytes);
          const name = `${p.label} (${plan.complete ? 'instalado' : plan.downloading ? 'baixando' : plan.download.length === 0 ? 'indisponível' : size})`;
          return (
            <li key={p.id}>
              <button type="button" className={`jdlg-btn${!enginesReady && p.id === RECOMMENDED_PACK ? ' primary' : ''}`} aria-label={`Baixar pacote ${name}`} disabled={hold || checking || plan.complete || plan.download.length === 0} onClick={() => takePack(p)}>
                {name}
              </button>
              <span className="jdlg-hint">{p.hint}</span>
            </li>
          );
        })}
      </ul>
      {!voice.enabled && (
        <label className="jdlg-check">
          <input type="checkbox" checked={false} disabled={hold} onChange={() => click(() => actions.set({ enabled: true }))} />
          Ligar a voz
        </label>
      )}
      <details className="jvs-details" open={itemsOpen} onToggle={(e) => setItemsOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>{`Itens individuais (${voice.items.filter((i) => i.state !== 'unavailable').length})`}</summary>
        <p className="jdlg-hint">{HASH_HINT}</p>
        <ul className="jvs-items" aria-label="Motores de voz">
          {voice.items
            .filter((i) => i.state !== 'unavailable')
            .map((i) => {
              const size = formatBytes(i.bytes);
              const state = checking ? ITEM_CHECKING_LABEL : i.state === 'downloading' ? `baixando ${Math.round((i.progress ?? 0) * 100)}%` : ITEM_STATE_LABEL[i.state];
              return (
                <li key={i.id}>
                  <span>{i.label}</span>
                  <span className="jdlg-hint">{` ${size} · ${state}`}</span>
                  {!checking && (i.state === 'missing' || i.state === 'error') && (
                    <button type="button" className="jdlg-btn" aria-label={`Baixar ${i.label} (${size})`} disabled={hold} onClick={() => click(() => actions.download(i.id))}>
                      {`Baixar (${size})`}
                    </button>
                  )}
                </li>
              );
            })}
        </ul>
      </details>
      {!enginesReady && !checking && <p className="jdlg-hint">Sem os motores a voz fica indisponível; dá para pular e voltar depois em Voz → Configurar….</p>}
    </>
  );

  const mic = (
    <>
      <MicTest
        voice={voice}
        setup={s}
        hold={hold}
        onDevice={(id) => click(() => actions.set({ settings: { inputDeviceId: id } }))}
        onMeter={(on) => send({ action: 'meter', on })}
      />
      <p>{`Bata duas palmas perto do microfone: ${s.checks.clap ? '✓ palmas ouvidas' : 'aguardando…'}`}</p>
      {!voice.settings.claps && <p className="jdlg-hint is-warn">{CLAPS_OFF_HINT}</p>}
    </>
  );

  const prompt = setupPrompt(s.clips.count);
  const canRecord = s.recordReady && !hold && !training && !s.pending && s.clips.count < SETUP_CLIP_MAX;
  const recordLabel = s.phase !== 'recording' ? 'Gravar' : s.countdown !== undefined ? `Gravando em ${s.countdown}…` : 'gravando…';
  const listOff = hold || training;
  const record = (
    <>
      <p className="jvs-count">{`${s.clips.count} de ${s.clips.target} clipes (mínimo ${s.clips.min})`}</p>
      <progress className="jvs-bar" max={s.clips.target} value={Math.min(s.clips.count, s.clips.target)} aria-label="Clipes gravados até agora" />
      <p className="jvs-prompt">{`Diga ${PHRASE_LABEL[prompt.phrase]} — ${prompt.hint}`}</p>
      {!s.recordReady && <p className="jdlg-hint is-warn">{SETUP_ERROR_LABEL.record_unavailable}</p>}
      <div aria-live="assertive" className={s.phase === 'recording' ? 'jvs-recording' : undefined}>
        {s.pending ? (
          <div className="jdlg-buttons">
            <button type="button" className="jdlg-btn ghost" disabled={hold} onClick={() => send({ action: 'play' })}>
              Ouvir
            </button>
            <button type="button" className="jdlg-btn" disabled={hold} onClick={() => send({ action: 'keep' })}>
              Manter
            </button>
            <button type="button" className="jdlg-btn ghost" disabled={hold || !s.recordReady} onClick={() => send({ action: 'record' })}>
              Regravar
            </button>
          </div>
        ) : (
          <button type="button" className={`jdlg-btn jvs-rec${s.clips.count < s.clips.min ? ' primary' : ''}`} disabled={!canRecord} onClick={() => send({ action: 'record' })}>
            {recordLabel}
          </button>
        )}
      </div>
      {s.clips.items.length > 0 && (
        <details className="jdlg-more">
          <summary>{`Ver gravações (${s.clips.items.length})`}</summary>
          <ol className="jvs-clips" aria-label="Clipes gravados">
            {s.clips.items.map((c) => (
              <li key={c.n}>
                <span>{`${String(c.n).padStart(2, '0')} · ${PHRASE_LABEL[c.phrase]}`}</span>
                <button type="button" className="jdlg-btn ghost jvs-icon" aria-label={`Reproduzir o clipe ${c.n}`} title="Reproduzir" disabled={listOff} onClick={() => send({ action: 'play', clip: c.n })}>
                  <span aria-hidden="true">▶</span>
                </button>
                <button type="button" className="jdlg-btn ghost jvs-icon" aria-label={`Apagar o clipe ${c.n}`} title="Apagar" disabled={listOff} onClick={() => send({ action: 'delete', clip: c.n })}>
                  <span aria-hidden="true">✕</span>
                </button>
              </li>
            ))}
          </ol>
        </details>
      )}
      {confirmAll ? (
        <div className="jdlg-buttons">
          <button
            type="button"
            className="jdlg-btn danger"
            disabled={listOff}
            onClick={() => {
              setConfirmAll(false);
              send({ action: 'delete_all' });
            }}
          >
            Confirmar: apagar todas as gravações
          </button>
          <button type="button" className="jdlg-btn ghost" onClick={() => setConfirmAll(false)}>
            Manter as gravações
          </button>
        </div>
      ) : (
        <button type="button" className="jdlg-btn danger jvs-wipe" disabled={listOff} onClick={() => setConfirmAll(true)}>
          Apagar todas as gravações
        </button>
      )}
      <p className="jdlg-hint">{RECORDINGS_HINT}</p>
    </>
  );

  const train = (
    <>
      <p>{modelLine}</p>
      {!s.retrainAvailable ? (
        <p role="note">{SETUP_ERROR_LABEL.retrain_unavailable}</p>
      ) : (
        <>
          <p className="jdlg-hint">{TRAIN_HINT}</p>
          {!s.envReady && !training && (
            <>
              <p className="jdlg-hint is-warn">{PREPARE_HINT}</p>
              <button type="button" className="jdlg-btn primary" disabled={hold} onClick={() => send({ action: 'prepare_env' })}>
                Preparar ambiente
              </button>
            </>
          )}
          {!training && (
            <button type="button" className={`jdlg-btn${s.envReady ? ' primary' : ''}`} disabled={hold || !s.envReady || s.clips.count < s.clips.min} onClick={() => send({ action: 'train' })}>
              Retreinar
            </button>
          )}
          {!training && s.clips.count < s.clips.min && <p className="jdlg-hint">{SETUP_ERROR_LABEL.too_few_clips}</p>}
          <details className="jdlg-more">
            <summary>Detalhes</summary>
            <div className="jdlg-more-body">
              <p className="jdlg-hint">{PREPARE_DETAILS}</p>
              <p className="jdlg-hint">{TRAIN_DETAILS}</p>
            </div>
          </details>
        </>
      )}
      {training && s.progress && (
        <div className="jvs-progress">
          <p aria-live="polite">{`${TRAIN_STEP_LABEL[s.progress.step]} · ${Math.round(s.progress.pct)}%`}</p>
          <progress max={100} value={Math.round(s.progress.pct)} aria-label="Progresso do retreino" />
        </div>
      )}
      {s.phase === 'training' && (
        <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={() => send({ action: 'cancel' })}>
          Cancelar retreino
        </button>
      )}
      {s.phase === 'verifying' && <p aria-live="polite">verificando o modelo novo…</p>}
      {s.result && (
        <ul className="jvs-result" aria-label="Resultado do retreino">
          {resultLines(s.result).map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}
      <p className="jdlg-hint">{SAVED_HINT}</p>
    </>
  );

  const test = (
    <>
      <p>{`Diga “Jarbas”: ${s.checks.word ? '✓ palavra ouvida' : 'aguardando…'}`}</p>
      {!voice.settings.wakeWord && <p className="jdlg-hint is-warn">{WAKE_WORD_OFF_HINT}</p>}
      <p>{`Bata duas palmas: ${s.checks.clap ? '✓ palmas ouvidas' : 'aguardando…'}`}</p>
      {voice.engines.wake !== 'ready' && <p className="jdlg-hint">modelo da palavra ainda não instalado: só as palmas funcionam</p>}
      <p className="jdlg-hint">{modelLine}</p>
      <p className="jdlg-hint">{SAVED_HINT}</p>
    </>
  );

  const body ={ engines, mic, record, train, test }[step];
  return (
    <Modal title={SETUP_TITLE} onClose={onClose} busy={hold} className="jdlg-wide jvs-setup">
      <ol className="jvs-steps" aria-label="Passos">
        {STEP_ORDER.map((st, i) => (
          <li key={st}>
            <button
              type="button"
              className="jvs-dot"
              aria-label={`${i + 1}. ${STEP_TITLE[st]}`}
              title={STEP_TITLE[st]}
              aria-current={st === step ? 'step' : undefined}
              disabled={hold || !reachable(st)}
              onClick={() => go(st)}
            >
              {i + 1}
            </button>
          </li>
        ))}
      </ol>
      <div className="jvs-title">
        <h3>{`Passo ${idx + 1} de 5 — ${STEP_TITLE[step]}`}</h3>
        {(step === 'record' || step === 'train') && <span className="jvs-tag">Avançado (opcional)</span>}
      </div>
      {errorText && (
        <div role="alert" className="jdlg-error">
          {errorText}
        </div>
      )}
      {body}
      <div className="jdlg-buttons">
        {step === 'engines' && (
          <button type="button" className="jdlg-btn ghost" disabled={hold} onClick={finish}>
            Pular configuração
          </button>
        )}
        {idx > 0 && (
          <button type="button" className="jdlg-btn ghost" disabled={hold} onClick={() => go(STEP_ORDER[idx - 1]!)}>
            Voltar
          </button>
        )}
        {step === 'record' && s.clips.count < s.clips.min && (
          // recording is optional: without the minimum of clips the retraining is out of reach, so go straight to the test
          <button type="button" className="jdlg-btn" disabled={hold} onClick={() => go('test')}>
            Pular gravação
          </button>
        )}
        {idx < STEP_ORDER.length - 1 && (
          <button type="button" className={`jdlg-btn${nextOk && step !== 'train' ? ' primary' : ''}`} disabled={hold || !nextOk} onClick={() => go(STEP_ORDER[idx + 1]!)}>
            Próximo
          </button>
        )}
        {step === 'test' && (
          <button type="button" className="jdlg-btn primary" disabled={hold} onClick={finish}>
            Concluir
          </button>
        )}
        <button type="button" className="jdlg-btn ghost" disabled={hold} onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}
