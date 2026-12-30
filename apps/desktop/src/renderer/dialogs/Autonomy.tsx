import { sanitize } from '@jarbas/client';
import { AUTONOMY_LABEL, AUTONOMY_LEVELS, type AutonomyLevel } from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useId, useState } from 'react';
import type { AutonomyActions } from '../autonomy/actions';
import { AUTONOMY_CARD, effectiveLevel, levelAtRoot, projectSessionLevel } from '../autonomy/model';
import { isRealClick } from '../real-click';
import { errMsg } from '../rpc';
import type { ProjectView, UiState } from '../state/types';
import { MissionDeciderField } from './MissionDecider';
import { Modal } from './Modal';
import type { BridgeActions } from '../bridges/actions';
import './settings.css';
import { spawnRoot } from './validate';

export const LOCKS_TEXT =
  'Em qualquer nível: comandos destrutivos ou ilegíveis sempre pedem confirmação; caminhos fora do projeto, segredos e configurações de agentes sempre pedem confirmação (abaixo de Autônomo total, exceto comandos que você liberou nas Regras do projeto); a memória que o Jarbas guarda sozinho só entra se o que você mesmo disse a apoia, e dá para desfazer por 24 h (desligada em Menu → Mente → Memória, cada memória espera o seu clique); o nível só muda por aqui.';
/** Everything "Autônomo total" changes, one item each: shorter is fine, never less true. */
export const RISK_ITEMS: readonly string[] = [
  'O Jarbas envia comandos aos shells e agentes sem perguntar.',
  'As sessões do Claude rodam comandos de shell, buscas e acessos à web sem perguntar.',
  'Texto para os agentes codex e hermes é enviado sem confirmação.',
  'Os scripts do projeto rodam sem confirmação.',
  'O Jarbas também para sem perguntar as sessões que você criou.',
  'No computador, ele abre programas e grava nas suas pastas sem perguntar.',
  'Comandos destrutivos ou ilegíveis, caminhos fora do projeto, segredos e configurações continuam pedindo confirmação.',
  'Um comando que parece inofensivo ainda pode causar estrago (scripts do próprio projeto, downloads).',
  'Sessões abertas numa subpasta de um projeto seguem o nível mais restritivo entre o do projeto e o padrão global.',
  'As sessões fora de qualquer projeto registrado nunca passam de Perguntar.',
];
export const RISK_TEXT = `${RISK_ITEMS.join(' ')} Use só em projetos em que você confia.`;

export const MISSION_LABEL = 'Aprovação por missão';
export const VOICE_RISK_LABEL = 'Aceitar minha voz também em pedido destrutivo';
/** What the switch does (apps/jarbasd permission-cards.answerVoice); change them together. */
export const VOICE_RISK_TEXT =
  'Desligado, a voz libera só o que não destrói nada; pedido destrutivo ou de ferramenta desconhecida espera o clique. Ligado, esses dois também são liberados se você disser “autorizo o pedido” e o número; um “sim” solto nunca libera. Comando ilegível e mudança na configuração do agente continuam só no clique. Quem estiver perto do microfone, ou um áudio tocando, também pode dizer essa frase.';
/** What the switch does (apps/jarbasd mission-service, packages/core permission-gate); change them together. */
export const MISSION_TEXT =
  'Libera sozinho só o comando inofensivo, dentro do projeto e sem rede, que bate com o que você pediu à sessão pelo Jarbas. Destrutivo, dúvida ou erro sempre esperam o seu clique.';
export const MISSION_CODEX_TEXT = 'No Codex, reabra as sessões já abertas e, na primeira vez, confie no hook do Jarbas na tela “Hooks need review”. No Gemini (Antigravity) e no OpenCode, reabra as sessões já abertas. Ligar só com clique do mouse.';
export const MISSION_PLANNING = 'Parada no nível Planejar.';

/** `<select>` value for "follow the global default". */
const FOLLOW = '';

interface Pending {
  /** Canonical project root, or null for the global default. */
  scope: string | null;
  level: AutonomyLevel | null;
  /** The scope's level when the warning opened. */
  seen: AutonomyLevel;
}

export interface AutonomyDialogProps {
  state: UiState;
  actions: AutonomyActions;
  /** Lists Hermes' profiles for "Quem decide". */
  hermes?: Pick<BridgeActions, 'state' | 'profiles'> | undefined;
  onClose(): void;
  /** Only browser-generated (trusted) clicks release; tests turn it off (jsdom events are never trusted). */
  trustedOnly?: boolean;
}

const basename = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** Row labels: the project name; only names that collide (case ignored) get the display root's last folder appended. */
function projectLabels(projects: readonly ProjectView[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const p of projects) count.set(p.name.toLowerCase(), (count.get(p.name.toLowerCase()) ?? 0) + 1);
  return new Map(projects.map((p) => [p.root, (count.get(p.name.toLowerCase()) ?? 0) > 1 ? `${p.name} (${sanitize(basename(p.displayRoot), 80)})` : p.name]));
}

/**
 * Autonomia (spec 3M §5.1): the global default and each project's level. A choice that leaves a scope effectively in
 * "Autônomo total" is sent only after the risk warning's "Liberar mesmo assim" (a real mouse click), with
 * acknowledgeRisk; main then asks for a native confirmation too. The selects always show what the daemon reports.
 */
export function AutonomyDialog({ state, actions, hermes, onClose, trustedOnly = true }: AutonomyDialogProps) {
  const a = state.autonomy;
  const [pending, setPending] = useState<Pending | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const globalId = useId();
  // the warning takes the place of the cards, which may be scrolled out of view (a project's select)
  const intoView = useCallback((el: HTMLDivElement | null) => el?.scrollIntoView?.({ block: 'nearest' }), []);
  const labels = projectLabels(state.projects);

  const apply = (scope: string | null, level: AutonomyLevel | null, acknowledgeRisk: boolean) => {
    setBusy(true);
    setError(undefined);
    actions.set(scope, level, acknowledgeRisk).then(
      () => {
        setBusy(false);
        setPending(undefined);
      },
      (e: unknown) => {
        setBusy(false);
        setPending(undefined);
        setError(errMsg(e));
      },
    );
  };
  const projectOf = (scope: string | null) => (scope === null ? undefined : state.projects.find((p) => p.root === scope));
  /**
   * The scope's level now: the global default, or the level the project's own sessions get (the daemon's session rule:
   * an inner project following the default is capped by a stricter enclosing project, so raising it is a raise too).
   */
  const levelNow = (scope: string | null): AutonomyLevel | undefined => {
    if (!a) return undefined;
    const project = projectOf(scope);
    if (project) return projectSessionLevel(a, state.projects, project);
    return scope === null ? a.global : effectiveLevel(a, scope);
  };
  // a pushed change of the pending scope's level drops the warning (it described the level that was there)
  const stale = pending !== undefined && !busy && levelNow(pending.scope) !== pending.seen;
  useEffect(() => {
    if (stale) setPending(undefined);
  }, [stale]);
  const choose = (scope: string | null, value: string) => {
    if (!a || busy) return;
    const level = value === FOLLOW ? null : (value as AutonomyLevel);
    const project = projectOf(scope);
    const before = levelNow(scope) ?? a.global;
    let after: AutonomyLevel = level ?? a.global;
    if (project) {
      const others = Object.entries(a.projects).filter(([root]) => root !== project.root);
      const own = Object.fromEntries(level === null ? others : [...others, [project.root, level]]) as Record<string, AutonomyLevel>;
      after = levelAtRoot(a, state.projects, spawnRoot(project), own);
    }
    setError(undefined);
    if (after === 'autonomo_total' && before !== 'autonomo_total') {
      setPending({ scope, level, seen: before });
      return;
    }
    setPending(undefined);
    apply(scope, level, false);
  };
  // turning it on lets commands run without a card: a real mouse click only; turning it off is free
  const toggleMission = (e: MouseEvent<HTMLInputElement>, root: string, enabled: boolean) => {
    if (busy || (enabled && !isRealClick(e, trustedOnly))) return;
    setBusy(true);
    setError(undefined);
    actions.setMission(root, enabled).then(
      () => setBusy(false),
      (err: unknown) => {
        setBusy(false);
        setError(errMsg(err));
      },
    );
  };
  // like the mission switch: a real mouse click turns it on; turning it off is free
  const toggleVoiceRisk = (e: MouseEvent<HTMLInputElement>, enabled: boolean) => {
    if (busy || (enabled && !isRealClick(e, trustedOnly))) return;
    setBusy(true);
    setError(undefined);
    actions.setVoiceRisk(enabled).then(
      () => setBusy(false),
      (err: unknown) => {
        setBusy(false);
        setError(errMsg(err));
      },
    );
  };
  const release = (e: MouseEvent<HTMLButtonElement>) => {
    if (!pending || stale || busy || !isRealClick(e, trustedOnly)) return;
    apply(pending.scope, pending.level, true);
  };
  const scopeName = (scope: string | null) =>
    scope === null ? 'padrão global (todos os projetos que seguem o padrão, inclusive os registrados depois)' : `projeto ${labels.get(scope) ?? sanitize(scope, 200)}`;

  return (
    <Modal title="Autonomia" onClose={onClose} busy={busy} className="jdlg-wide">
      {!a ? (
        <p className="jdlg-empty">carregando…</p>
      ) : (
        <>
          {pending && !stale ? (
            <div className="jdlg-risk ja-risk" role="group" aria-label="Aviso de risco" ref={intoView}>
              <p>
                <strong>⚠ Autônomo total: leia antes de liberar</strong>
              </p>
              <ul>
                {RISK_ITEMS.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
              <p>Use só em projetos em que você confia.</p>
              <p>Escopo: {scopeName(pending.scope)}</p>
              <div className="jdlg-buttons">
                <button type="button" className="jdlg-btn ghost" disabled={busy} data-autofocus onClick={() => setPending(undefined)}>
                  Cancelar
                </button>
                <button type="button" className="jdlg-btn danger" disabled={busy} onClick={release}>
                  Liberar mesmo assim
                </button>
              </div>
              <span className="jdlg-hint">Liberar só com clique do mouse; o Jarbas ainda pede uma confirmação do sistema.</span>
            </div>
          ) : (
            <div className="jdlg-field" role="group" aria-labelledby={globalId}>
              <span className="jdlg-label" id={globalId}>
                Padrão global
              </span>
              <div className="ja-levels">
                {AUTONOMY_LEVELS.map((l) => (
                  <button
                    key={l}
                    type="button"
                    className="ja-level"
                    aria-pressed={a.global === l}
                    aria-labelledby={`${globalId}-${l}`}
                    aria-describedby={`${globalId}-${l}-text`}
                    disabled={busy}
                    onClick={() => l !== a.global && choose(null, l)}
                    {...(a.global === l ? { 'data-autofocus': true } : {})}
                  >
                    <span className="ja-level-name" id={`${globalId}-${l}`}>
                      {AUTONOMY_LABEL[l]}
                    </span>
                    <span className="ja-level-text" id={`${globalId}-${l}-text`}>
                      {AUTONOMY_CARD[l]}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <p className="ja-note" role="note">
            Comandos destrutivos ou ilegíveis sempre pedem o seu OK, em qualquer nível.
          </p>
          {state.projects.length > 0 && (
            <div className="jdlg-field">
              <span className="jdlg-hint">
                <strong>{MISSION_LABEL}</strong>: {MISSION_TEXT}
              </span>
              <span className="jdlg-hint">{MISSION_CODEX_TEXT}</span>
            </div>
          )}
          {state.projects.length > 0 && (
            <MissionDeciderField decider={a.missionDecider} onSet={actions.setDecider} hermes={hermes} trustedOnly={trustedOnly} />
          )}
          {state.projects.length > 0 && (
            <ul className="ja-projects" aria-label="Nível por projeto">
              {state.projects.map((p) => {
                const own = Object.hasOwn(a.projects, p.root) ? a.projects[p.root] : undefined;
                const label = labels.get(p.root) ?? p.name;
                const planning = projectSessionLevel(a, state.projects, p) === 'planejar';
                const mission = a.mission?.includes(p.root) === true;
                return (
                  <li key={p.root} className="ja-project">
                    <span className="ja-project-name">{label}</span>
                    <select aria-label={`Nível de ${label}`} value={own ?? FOLLOW} disabled={busy} onChange={(e) => choose(p.root, e.target.value)}>
                      <option value={FOLLOW}>Seguir o padrão ({AUTONOMY_LABEL[a.global]})</option>
                      {AUTONOMY_LEVELS.map((l) => (
                        <option key={l} value={l}>
                          {AUTONOMY_LABEL[l]}
                        </option>
                      ))}
                    </select>
                    <label className="jdlg-check ja-mission-switch" title={planning ? MISSION_PLANNING : MISSION_TEXT}>
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label={`${MISSION_LABEL} em ${label}`}
                        checked={mission}
                        readOnly
                        disabled={busy || planning}
                        onClick={(e) => toggleMission(e, p.root, !mission)}
                      />
                      Missão
                    </label>
                    {planning && <span className="jdlg-hint ja-mission-why">{MISSION_PLANNING}</span>}
                  </li>
                );
              })}
            </ul>
          )}
          <div className="jdlg-field">
            <label className="jdlg-check">
              <input
                type="checkbox"
                role="switch"
                aria-label={VOICE_RISK_LABEL}
                checked={a.voiceRisk === true}
                readOnly
                disabled={busy}
                onClick={(e) => toggleVoiceRisk(e, a.voiceRisk !== true)}
              />
              {VOICE_RISK_LABEL}
            </label>
            <span className="jdlg-hint">{VOICE_RISK_TEXT}</span>
          </div>
          <details className="jdlg-more">
            <summary>Ver todas as travas</summary>
            <div className="jdlg-more-body">
              <p className="jdlg-hint">{LOCKS_TEXT}</p>
            </div>
          </details>
        </>
      )}
      {error && (
        <p className="jdlg-error" role="alert">
          {sanitize(error, 300)}
        </p>
      )}
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}
