import type { RoutinesState } from '@jarbas/protocol';
import { type CSSProperties, type MouseEvent, useEffect, useRef, useState } from 'react';
import { JARVIS_CHECK_LABEL, JARVIS_LEAD, JARVIS_NOTICE, JARVIS_STEPS, JARVIS_UNAVAILABLE, JARVIS_VOICE_OFF } from '../first-run/model';
import { isUserActivation } from '../real-click';
import type { RoutineActions } from '../routines/actions';
import { JARVIS_ID, jarvisOf, jarvisPlan, jarvisProblem, sendJarvisPlan } from '../routines/jarvis';
import { triggerLabel } from '../routines/model';
import type { StyleGuard } from './FirstRunStyle';

export interface FirstRunJarvisProps {
  /** The routines_state from the store; undefined until main reports it. */
  routines: RoutinesState | undefined;
  actions: RoutineActions;
  /** The voice is on (the claps and the wake word need it). */
  voiceOn: boolean;
  /** The dialog's "Avançar" calls this; it saves the checkbox and answers whether the dialog may move on. */
  guard: StyleGuard;
  trustedOnly: boolean;
}

/**
 * Tutorial step "Modo Jarvis": what the ready-made routine does, a checkbox to switch it on, and "Testar agora". Nothing is
 * written before a click: "Testar agora" applies the plan and runs it, "Avançar" saves the checkbox (checked → the routine on;
 * unchecked → an existing one off, none created); "Pular"/Esc send nothing. Plain text only: what the routine said is a line each.
 */
export function FirstRunJarvis({ routines, actions, voiceOn, guard, trustedOnly }: FirstRunJarvisProps) {
  const existing = routines ? jarvisOf(routines) : undefined;
  const [picked, setPicked] = useState<boolean | undefined>();
  const [error, setError] = useState<string | undefined>();
  const checked = picked ?? (existing ? existing.enabled : true);
  const plan = routines ? jarvisPlan(routines, checked) : undefined;
  const running = routines?.running === JARVIS_ID;
  const said = routines?.said;

  // a click on "Testar agora" waits for main's answer (the next routines_state) so it is not sent twice
  const [waiting, setWaiting] = useState(false);
  useEffect(() => setWaiting(false), [routines]);

  const latest = useRef({ routines, checked, existing });
  latest.current = { routines, checked, existing };
  guard.current = routines
    ? async () => {
        const { routines: r, checked: on, existing: own } = latest.current;
        if (!r) return true;
        if (!on) {
          // an existing routine is switched off; none is created just to be off
          if (own?.enabled) sendJarvisPlan(actions, jarvisPlan(r, false));
          return true;
        }
        if (own?.enabled) return true;
        const p = jarvisPlan(r, true);
        const problem = jarvisProblem(r, p);
        if (problem) {
          setError(problem);
          return false;
        }
        setError(undefined);
        sendJarvisPlan(actions, p);
        return true;
      }
    : undefined;

  if (!routines || !plan) {
    return (
      <div className="jfr-body" data-step="jarvis">
        <p className="jfr-lead">{JARVIS_LEAD}</p>
        <p className="jfr-note">{JARVIS_UNAVAILABLE}</p>
      </div>
    );
  }

  const test = (e: MouseEvent<HTMLButtonElement>) => {
    if (!isUserActivation(e, trustedOnly)) return;
    if (running) return actions.stop();
    if (waiting) return;
    const problem = jarvisProblem(routines, plan);
    if (problem) return setError(problem);
    setError(undefined);
    setPicked(checked);
    setWaiting(true);
    // only what changes is sent (the routine as it is, when it already exists with this switch)
    if (!existing || existing.enabled !== checked) sendJarvisPlan(actions, plan);
    actions.run(JARVIS_ID);
  };

  const trigger = plan.routine.trigger;
  return (
    <div className="jfr-body" data-step="jarvis">
      <p className="jfr-lead">{JARVIS_LEAD}</p>
      <ol className="jfr-timeline" aria-label="O que acontece, em ordem">
        {JARVIS_STEPS.map((l, i) => (
          <li key={l} style={{ '--i': i } as CSSProperties}>
            <span className="jfr-dot" aria-hidden="true">
              {i + 1}
            </span>
            <span className="jfr-moment">{l}</span>
          </li>
        ))}
      </ol>
      <p className="jfr-note">{JARVIS_NOTICE}</p>
      <label className="jdlg-check">
        <input type="checkbox" checked={checked} onChange={(e) => setPicked(e.target.checked)} />
        {JARVIS_CHECK_LABEL}
      </label>
      <p className="jfr-note">{`Começa com: ${triggerLabel(trigger)}${trigger.kind === 'phrase' ? ' (dita depois de “Jarbas”)' : ''}.`}</p>
      {!voiceOn && <p className="jfr-note">{JARVIS_VOICE_OFF}</p>}
      <div className="jfr-account-actions">
        <button type="button" className="jdlg-btn" disabled={waiting && !running} onClick={test}>
          {running ? 'Parar' : 'Testar agora'}
        </button>
      </div>
      {error && (
        <p className="jdlg-error" role="alert">
          {error}
        </p>
      )}
      {said !== undefined && said !== '' && (
        <div className="jr-said">
          <span className="jdlg-label">O que o Jarbas disse</span>
          <div className="jr-said-lines" role="log" aria-label="O que o Jarbas disse">
            {said.split('\n').map((l, i) => (
              <div key={i}>{l}</div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
