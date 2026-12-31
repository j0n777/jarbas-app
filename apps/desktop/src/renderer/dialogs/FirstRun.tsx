import { type CSSProperties, type MouseEvent, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { COMPOSE_COPIED_NOTE, COMPOSE_FAILED_NOTE, type ComposeActions, boxCompose } from '../commands/compose';
import { TRY_NOW } from '../commands/model';
import type { BoardActions } from '../board/actions';
import type { ExternalActions } from '../external/actions';
import { StageReactor } from '../dock/StageReactor';
import '../dock/dock.css';
import { NAME_MAX } from '../../shared/user-name';
import type { OnboardingActions } from '../first-run/actions';
import { useBrainDestination } from '../brain/privacy';
import type { BrainActions } from '../brain/actions';
import type { RoutineActions } from '../routines/actions';
import { STEP_ORDER, STEP_TITLE, type StepId, TRY_NOTE_BOX, TRY_NOTE_CLIPBOARD, TRY_SEE_ALL, TRY_TITLE, WELCOME_KICKERS, doneLines, greeting, nextStep, prevStep, stepProgress, welcomeLines } from '../first-run/model';
import { isUserActivation } from '../real-click';
import type { UiState } from '../state/types';
import type { VoiceActions } from '../voice/actions';
import { FirstRunAccounts } from './FirstRunAccounts';
import { FirstRunJarvis } from './FirstRunJarvis';
import { FirstRunSessions } from './FirstRunSessions';
import { FirstRunStyle, type StyleGuard } from './FirstRunStyle';
import { FirstRunVoice } from './FirstRunVoice';
import { Modal } from './Modal';
import { VoiceSetupDialog } from './VoiceSetup';
import './voice-tabs.css';

export const FIRST_RUN_TITLE = 'Primeiros passos';

export interface FirstRunDialogProps {
  state: UiState;
  onboarding: OnboardingActions;
  external: ExternalActions;
  onClose(): void;
  /** The Sessões step's offer to organize the list; absent: not offered. */
  board?: BoardActions;
  /** The voice step's calls to main (the assistant's backend); undefined: the host did not wire the voice and the step shows "indisponível". */
  voice?: VoiceActions;
  /** Only browser-generated (trusted) activations count; tests turn it off (jsdom events are never trusted). */
  trustedOnly?: boolean;
  /** Reads the active brain for the welcome's privacy line. */
  brain?: BrainActions;
  /** The Modo Jarvis step's calls to main; absent: the step shows it is unavailable (nothing is sent). */
  routines?: RoutineActions;
  /** The closing step's "Experimente agora": where a clicked request goes (the message box, or the clipboard where there is no box). Default: the message box. */
  compose?: ComposeActions;
  /** "Ver tudo o que dá para pedir": opens the "O que pedir" dialog. Absent: the button is not shown. */
  onOpenCommands?(): void;
}

interface StepProps {
  onboarding: OnboardingActions;
  external: ExternalActions;
  board: BoardActions | undefined;
  trustedOnly: boolean;
  /** The welcome (name) and style steps register what must be saved before the dialog moves on. */
  guard: StyleGuard;
  /** The voice step: the raw voice_state, the calls, and "melhorar o reconhecimento" (opens the assistant at its recording step). */
  voiceState: unknown;
  voice: VoiceActions | undefined;
  onImproveVoice(): void;
  /** The closing step: the voice is on and its engines are ready. */
  voiceReady: boolean;
  /** Where the brain's settings are read (the welcome says where the conversation goes); absent: the generic text. */
  brain: BrainActions | undefined;
  /** The Modo Jarvis step: the routines_state, the calls, and whether the voice is on. */
  routinesState: UiState['routines'];
  routines: RoutineActions | undefined;
  voiceOn: boolean;
  /** The closing step: "Experimente agora". */
  tryNow: TryNow;
}

/** What the closing step needs to offer "Experimente agora" (the dialog owns the exits, so it owns the click). */
interface TryNow {
  mode: ComposeActions['mode'];
  note: string | undefined;
  onTry(text: string, e: MouseEvent<HTMLButtonElement>): void;
  onSeeAll: ((e: MouseEvent<HTMLButtonElement>) => void) | undefined;
}

export const NAME_LABEL = 'Como posso te chamar?';

function Welcome({ brain, onboarding, guard }: Pick<StepProps, 'brain' | 'onboarding' | 'guard'>) {
  const destination = useBrainDestination(brain);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | undefined>();
  const typed = useRef(false);
  const nameId = useId();
  useEffect(() => {
    let alive = true;
    onboarding.getName().then(
      (n) => alive && !typed.current && setName(n),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [onboarding]);
  // "Avançar" saves the name only if the user touched the field: until then nothing is registered and it just advances
  const save = async () => {
    try {
      await onboarding.setName(name);
      return true;
    } catch {
      setError('Não consegui gravar o seu nome. Tente de novo ou pule este passo.');
      return false;
    }
  };
  guard.current = typed.current ? save : undefined;
  return (
    <div className="jfr-body" data-step="welcome">
      <div className="jfr-hero">
        <StageReactor state={name.trim() === '' ? 'idle' : 'speaking'} />
        <div className="jfr-hero-text">
          <p className="jfr-lead">Vamos deixar o Jarbas pronto em poucos passos. Você pode pular qualquer um.</p>
          <div className="jdlg-field">
            <label htmlFor={nameId}>{NAME_LABEL}</label>
            <input
              id={nameId}
              type="text"
              value={name}
              maxLength={NAME_MAX}
              autoComplete="off"
              onChange={(e) => {
                typed.current = true;
                setName(e.target.value);
              }}
            />
          </div>
          <p className="jfr-greeting" data-empty={name.trim() === '' ? 'true' : undefined}>
            {greeting(name)}
          </p>
        </div>
      </div>
      <ul className="jfr-cards">
        {welcomeLines(destination).map((l, i) => (
          <li key={l} className="jfr-card" style={{ '--i': i } as CSSProperties}>
            <span className="jfr-kicker">{WELCOME_KICKERS[i]}</span>
            <span className="jfr-card-text">{l}</span>
          </li>
        ))}
      </ul>
      {error && (
        <p className="jdlg-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function Done({ voiceReady, tryNow }: { voiceReady: boolean; tryNow: TryNow }) {
  return (
    <div className="jfr-body" data-step="done">
      {doneLines(voiceReady).map((l) => (
        <p key={l}>{l}</p>
      ))}
      <section className="jfr-try" aria-label={TRY_TITLE}>
        <h4 className="jfr-try-title">{TRY_TITLE}</h4>
        <p className="jfr-note">{tryNow.mode === 'box' ? TRY_NOTE_BOX : TRY_NOTE_CLIPBOARD}</p>
        <ul className="jfr-try-list">
          {TRY_NOW.map((e, i) => (
            <li key={e.id} style={{ '--i': i } as CSSProperties}>
              <button type="button" className="jfr-chip" onClick={(ev) => tryNow.onTry(e.texto, ev)}>
                {e.texto}
              </button>
            </li>
          ))}
        </ul>
        {tryNow.note && (
          <p className="jfr-note" role="status">
            {tryNow.note}
          </p>
        )}
        {tryNow.onSeeAll && (
          <div>
            <button type="button" className="jdlg-btn" onClick={tryNow.onSeeAll}>
              {TRY_SEE_ALL}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

const NO_ACTIONS: RoutineActions = { set: () => {}, delete: () => {}, run: () => {}, stop: () => {}, search: async () => ({ status: 'failed', tracks: [] }) };

/** The steps that have a view. */
const STEP_VIEWS: Partial<Record<StepId, (p: StepProps) => ReactNode>> = {
  welcome: ({ brain, onboarding, guard }) => <Welcome brain={brain} onboarding={onboarding} guard={guard} />,
  accounts: ({ onboarding, trustedOnly }) => <FirstRunAccounts onboarding={onboarding} trustedOnly={trustedOnly} />,
  sessions: ({ external, board, trustedOnly }) => <FirstRunSessions external={external} trustedOnly={trustedOnly} {...(board ? { board } : {})} />,
  style: ({ onboarding, guard }) => <FirstRunStyle onboarding={onboarding} guard={guard} />,
  voice: ({ voice, voiceState, onImproveVoice, trustedOnly }) => <FirstRunVoice voiceState={voiceState} actions={voice} onImprove={onImproveVoice} trustedOnly={trustedOnly} />,
  jarvis: ({ routinesState, routines, voiceOn, guard, trustedOnly }) => (routines ? <FirstRunJarvis routines={routinesState} actions={routines} voiceOn={voiceOn} guard={guard} trustedOnly={trustedOnly} /> : <FirstRunJarvis routines={undefined} actions={NO_ACTIONS} voiceOn={voiceOn} guard={guard} trustedOnly={trustedOnly} />),
  done: ({ voiceReady, tryNow }) => <Done voiceReady={voiceReady} tryNow={tryNow} />,
};

/**
 * Primeiros passos (spec A): Boas-vindas → Contas → Sessões → Estilo de uso → Voz → Modo Jarvis → Pronto. Skippable at any
 * point (Pular, Esc), reopened from Menu → Sistema → Ajuda e tutorial (Primeiros passos). Closing while main says `pending` sends `skip`;
 * Concluir sends `complete`; reopened after done/skipped, closing sends nothing (Concluir sends `complete` again, which
 * main treats as idempotent). The state lives in main (first-run.json): this dialog only asks.
 */
export function FirstRunDialog({ state, onboarding, external, onClose, voice, board, trustedOnly = true, brain, routines, compose = boxCompose, onOpenCommands }: FirstRunDialogProps) {
  const steps = useMemo(() => STEP_ORDER.filter((id) => STEP_VIEWS[id] !== undefined), []);
  const [step, setStep] = useState<StepId>(steps[0] ?? 'welcome');
  /** Which way the last move went (the content slides in from that side; the rail's done steps go back). */
  const [dir, setDir] = useState<'forward' | 'back'>('forward');
  const goTo = useCallback(
    (id: StepId) => {
      setDir(steps.indexOf(id) < steps.indexOf(step) ? 'back' : 'forward');
      setStep(id);
    },
    [steps, step],
  );
  const pending = state.firstRun === 'pending';
  const last = steps[steps.length - 1] === step;
  const first = steps[0] === step;
  const guard: StyleGuard = useRef<(() => Promise<boolean>) | undefined>(undefined);
  const [advancing, setAdvancing] = useState(false);
  // "Melhorar o reconhecimento da minha voz": the voice assistant takes the dialog's place at its recording step, then gives it back
  const [wizard, setWizard] = useState(false);
  const onImproveVoice = useCallback(() => setWizard(true), []);

  // one exit: the action is sent at most once, then the dialog closes
  const finish = useCallback(
    (action: 'complete' | 'skip') => {
      if (action === 'complete' || pending) onboarding.firstRun(action);
      onClose();
    },
    [onboarding, onClose, pending],
  );
  const onSkip = (e: MouseEvent<HTMLButtonElement>) => {
    if (isUserActivation(e, trustedOnly)) finish('skip');
  };
  const onComplete = (e: MouseEvent<HTMLButtonElement>) => {
    if (isUserActivation(e, trustedOnly)) finish('complete');
  };

  // "Seguir" on the style step saves the style (and, only if its box is checked, the level) before moving on. It can raise
  // the autonomy, so like Concluir it takes a real user activation; the Modo Jarvis step too (it can switch a routine on).
  // Welcome and Modo Jarvis are guarded only while their step registered something to save; every other step just advances.
  const onNext = async (e: MouseEvent<HTMLButtonElement>) => {
    const guarded = step === 'style' || ((step === 'welcome' || step === 'jarvis') && guard.current !== undefined);
    if (!guarded) return goTo(nextStep(step, steps));
    if (((step === 'style' || step === 'jarvis') && !isUserActivation(e, trustedOnly)) || advancing) return;
    setAdvancing(true);
    try {
      if ((await guard.current?.()) !== false) goTo(nextStep(step, steps));
    } finally {
      setAdvancing(false);
    }
  };

  // "Experimente agora": a request clicked in the closing step goes to the message box (and the tutorial ends: the user got to the
  // end and is acting on it) or, with no box in this window, to the clipboard (the dialog stays). Never sent from here.
  const [tryNote, setTryNote] = useState<string | undefined>();
  const onTry = (text: string, e: MouseEvent<HTMLButtonElement>) => {
    if (!isUserActivation(e, trustedOnly)) return;
    if (compose.mode === 'box') {
      void compose.use(text);
      finish('complete');
      return;
    }
    void compose.use(text).then((ok) => setTryNote(ok ? COMPOSE_COPIED_NOTE : COMPOSE_FAILED_NOTE));
  };
  const onSeeAll = onOpenCommands
    ? (e: MouseEvent<HTMLButtonElement>) => {
        if (!isUserActivation(e, trustedOnly)) return;
        finish('complete');
        onOpenCommands();
      }
    : undefined;
  const tryNow: TryNow = { mode: compose.mode, note: tryNote, onTry, onSeeAll };

  const voiceReady = state.voice?.enabled === true && state.voice.engines.whisper === 'ready' && state.voice.engines.piper === 'ready';
  if (wizard && voice) return <VoiceSetupDialog voice={state.voice} actions={voice} initialStep="record" onClose={() => setWizard(false)} />;
  const view = STEP_VIEWS[step];
  return (
    <Modal title={FIRST_RUN_TITLE} onClose={() => finish('skip')} className="jdlg-wide jfr">
      <div className="jfr-layout">
        <div className="jfr-rail">
          <ol className="jfr-steps" aria-label="Passos">
            {steps.map((id, i) => {
              const at = steps.indexOf(step);
              return (
                <li key={id} className={id === step ? 'is-current' : i < at ? 'is-past' : undefined} {...(id === step ? { 'aria-current': 'step' as const } : {})}>
                  {i < at ? (
                    <button type="button" className="jfr-step-btn" aria-label={`Voltar ao passo ${STEP_TITLE[id]}`} onClick={() => goTo(id)}>
                      <span className="jfr-num" aria-hidden="true">
                        ✓
                      </span>
                      {STEP_TITLE[id]}
                    </button>
                  ) : (
                    <>
                      <span className="jfr-num" aria-hidden="true">
                        {i + 1}
                      </span>
                      {STEP_TITLE[id]}
                    </>
                  )}
                </li>
              );
            })}
          </ol>
          <div
            className="jfr-progress"
            role="progressbar"
            aria-label="Progresso"
            aria-valuemin={1}
            aria-valuemax={steps.length}
            aria-valuenow={steps.indexOf(step) + 1}
            aria-valuetext={`Passo ${steps.indexOf(step) + 1} de ${steps.length}`}
          >
            <span className="jfr-progress-bar" style={{ '--jfr-p': stepProgress(steps.indexOf(step), steps.length) } as CSSProperties} />
          </div>
        </div>
        <div className="jfr-main">
          <header className="jfr-head">
            <span className="jfr-eyebrow">
              Passo {steps.indexOf(step) + 1} de {steps.length}
            </span>
            <h3 className="jfr-heading">{STEP_TITLE[step]}</h3>
          </header>
          <div className="jfr-stage" key={step} data-dir={dir}>
            {view?.({ onboarding, external, board, trustedOnly, guard, voiceState: state.voice, voice, onImproveVoice, voiceReady, brain, routinesState: state.routines, routines, voiceOn: state.voice?.enabled === true, tryNow })}
          </div>
        </div>
      </div>
      <div className="jdlg-buttons jfr-footer">
        {!last && (
          <button type="button" className="jdlg-btn ghost jfr-skip" onClick={onSkip}>
            Pular
          </button>
        )}
        {!first && (
          <button type="button" className="jdlg-btn ghost" onClick={() => setStep(prevStep(step, steps))}>
            Voltar
          </button>
        )}
        {last ? (
          <button type="button" className="jdlg-btn primary" data-autofocus onClick={onComplete}>
            Concluir
          </button>
        ) : (
          <button type="button" className="jdlg-btn primary" data-autofocus disabled={advancing} onClick={onNext}>
            {step === 'style' ? 'Seguir' : 'Avançar'}
          </button>
        )}
      </div>
    </Modal>
  );
}
