import { AUTONOMY_LABEL, type AutonomyLevel, type PermissionStyle } from '@jarbas/protocol';
import { type MutableRefObject, useEffect, useRef, useState } from 'react';
import type { OnboardingActions } from '../first-run/actions';
import { STYLE_ALREADY_FREE, STYLE_DEFAULT, isPermissionStyle } from '../permission/style';

/** The step's "Seguir" calls this; it saves and answers whether the dialog may move on. */
export type StyleGuard = MutableRefObject<(() => Promise<boolean>) | undefined>;

export interface FirstRunStyleProps {
  onboarding: OnboardingActions;
  guard: StyleGuard;
}

/** The one choice of the step. */
export type HowMuch = 'perguntar' | 'automatico';

export const HOW_MUCH_QUESTION = 'Quanto posso fazer sozinho nos seus projetos?';
export const HOW_MUCH_OPTIONS: readonly { id: HowMuch; title: string; text: string }[] = [
  {
    id: 'perguntar',
    title: 'Perguntar sempre',
    text: 'Cada comando que eu enviar às suas sessões vira um cartão para você liberar.',
  },
  {
    id: 'automatico',
    title: 'Automático (recomendado)',
    text: 'Eu sigo sozinho com o que não tem risco. Comandos destrutivos, caminhos fora do projeto e segredos sempre pedem o seu clique.',
  },
];
export const HOW_MUCH_NOTE = 'A opção marcada é a que está valendo agora: só muda se você escolher a outra. Dá para mudar quando quiser em Menu → Autonomia.';

/** "Perguntar sempre" is only ever a lowering (from above Perguntar); "Automático" is only ever a raising (from below it). */
const BELOW_AUTOMATIC: ReadonlySet<AutonomyLevel> = new Set<AutonomyLevel>(['planejar', 'perguntar']);
const ABOVE_ASK: ReadonlySet<AutonomyLevel> = new Set<AutonomyLevel>(['automatico', 'autonomo_total']);

/**
 * Step "Estilo de uso" (spec A.4, simplified in Lote D): ONE explicit question, "Quanto posso fazer sozinho nos seus
 * projetos?", with two answers. It is a click of the user in this dialog, so "Seguir" may set the global autonomy level: to
 * "Automático" from below it, or to "Perguntar" from above it; never "Autônomo total" (that has its own confirmation in
 * Autonomia) and nothing is lowered or raised beyond the chosen answer. The permission style (what the Jarbas learns from the
 * Claude permission cards) follows the answer instead of being a second question: "Perguntar sempre" → "Eu decido";
 * "Automático" → "Equilibrado" (a style already more automatic is kept).
 * The radio starts on what is in force NOW (the global level) and nothing about the autonomy changes unless the user actually
 * picked an option: "Seguir" alone never raises or lowers it.
 */
export function FirstRunStyle({ onboarding, guard }: FirstRunStyleProps) {
  /** What the user picked, once they did. Until then the radio shows the level in force. */
  const [picked, setPicked] = useState<HowMuch | undefined>();
  const [level, setLevel] = useState<AutonomyLevel | undefined>();
  const [saved, setSaved] = useState<PermissionStyle>(STYLE_DEFAULT);
  const [error, setError] = useState<string | undefined>();
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    void Promise.all([onboarding.getStyle().catch(() => undefined), onboarding.autonomyLevel().catch(() => undefined)]).then(([s, l]) => {
      if (!alive.current) return;
      if (s !== undefined && isPermissionStyle(s)) setSaved(s);
      if (l !== undefined) setLevel(l);
    });
    return () => {
      alive.current = false;
    };
  }, [onboarding]);

  // marked: the user's pick, else what is in force (above Perguntar = Automático; below it, or not known yet, = Perguntar sempre)
  const choice: HowMuch = picked ?? (level !== undefined && ABOVE_ASK.has(level) ? 'automatico' : 'perguntar');
  const stateRef = useRef({ picked, level, saved });
  stateRef.current = { picked, level, saved };

  // Registered for the dialog's "Seguir": nothing is written before it runs.
  guard.current = async () => {
    const { picked: chosen, level: current, saved: savedStyle } = stateRef.current;
    setError(undefined);
    // nothing picked: the step is just acknowledged, with the style as it already was; the autonomy is never touched
    const style: PermissionStyle = chosen === undefined ? savedStyle : chosen === 'perguntar' ? 'decide' : savedStyle === 'decide' ? 'balanced' : savedStyle;
    try {
      await onboarding.setStyle(style);
    } catch {
      if (alive.current) setError('Não consegui gravar a sua escolha. Tente de novo ou pule este passo.');
      return false;
    }
    const target: AutonomyLevel | undefined =
      chosen === undefined
        ? undefined
        : chosen === 'automatico'
          ? current !== undefined && BELOW_AUTOMATIC.has(current)
            ? 'automatico'
            : undefined
          : current !== undefined && ABOVE_ASK.has(current)
            ? 'perguntar'
            : undefined;
    if (target !== undefined) {
      try {
        await onboarding.setLevel(target);
      } catch {
        if (alive.current) setError('A escolha foi gravada, mas não consegui mudar o nível de autonomia. Tente de novo ou pule este passo.');
        return false;
      }
    }
    return true;
  };

  return (
    <div className="jfr-body" data-step="style">
      <p className="jfr-lead">{HOW_MUCH_QUESTION}</p>
      <div role="radiogroup" aria-label={HOW_MUCH_QUESTION} className="jfr-styles">
        {HOW_MUCH_OPTIONS.map((o) => (
          <label key={o.id} className={`jfr-style${choice === o.id ? ' is-selected' : ''}`}>
            <input
              type="radio"
              name="quanto-sozinho"
              value={o.id}
              checked={choice === o.id}
              onChange={() => setPicked(o.id)}
            />
            <span className="jfr-style-body">
              <span className="jfr-style-title">{o.title}</span>
              <span className="jfr-style-text">{o.text}</span>
            </span>
          </label>
        ))}
      </div>
      {level !== undefined && (
        <p className="jfr-note">
          Agora: {AUTONOMY_LABEL[level]}. {STYLE_ALREADY_FREE}
        </p>
      )}
      <p className="jfr-note">{HOW_MUCH_NOTE}</p>
      {error && (
        <p className="jdlg-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
