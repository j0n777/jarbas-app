import {
  AUTONOMY_LABEL,
  AUTONOMY_LEVELS,
  AutonomyLevel,
  JARVIS_ROUTINE,
  ROUTINE_ACTION_KINDS,
  ROUTINE_ACTIONS_MAX,
  ROUTINE_BRAIN_SAY_MAX,
  ROUTINE_ARRIVAL_HOURS_DEFAULT,
  ROUTINE_ARRIVAL_HOURS_MAX,
  ROUTINE_ARRIVAL_HOURS_MIN,
  ROUTINE_INTERVAL_DAILY_CAP,
  ROUTINE_INTERVAL_MAX,
  ROUTINE_INTERVAL_MIN,
  ROUTINE_MUSIC_SECONDS_MAX,
  ROUTINE_MUSIC_SECONDS_MIN,
  ROUTINE_NAME_MAX,
  ROUTINE_NEWS_ITEMS_MAX,
  ROUTINE_PRESETS,
  ROUTINE_PRESET_LABEL,
  ROUTINE_PHRASE_MAX,
  ROUTINE_SITES_MAX,
  ROUTINE_SITE_URL_MAX,
  ROUTINE_SPEAK_MAX,
  ROUTINE_TRIGGER_KINDS,
  SKILL_ARGS_MAX,
  SKILL_ARGS_UNSAFE,
  ROUTINES_MAX,
  type Routine,
  type RoutineAction,
  RoutineInput,
  RoutineNewsSource,
  type RoutinesState,
  type RoutineTrigger,
  SpotifyTrackId,
  isClosedStatus,
  isRoutineSite,
} from '@jarbas/protocol';
import { routineProblems } from '@jarbas/voice';
import { type MouseEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { isRealClick } from '../real-click';
import { UndoToasts } from '../undo/UndoToasts';
import { undoDeletes, useUndoDeletes } from '../undo/undo-delete';
import type { RoutineActions } from '../routines/actions';
import {
  ACTION_KIND_LABEL,
  INVALID_ROUTINE,
  NEWS_SOURCE_LABEL,
  NO_STATE,
  RECAP_LABEL,
  ROUTINE_PROBLEM_LABEL,
  SKILL_ARGS_PROBLEM,
  TRIGGER_KIND_LABEL,
  VOICE_ACTION_OPTIONS,
  VOICE_OPTION_LABEL,
  type VoiceOption,
  actionLabel,
  emptyRoutine,
  newRoutineId,
  triggerLabel,
  voiceActionOf,
  voiceOptionOf,
} from '../routines/model';
import { JARVIS_ID, jarvisOf, jarvisPlan, jarvisProblem, sendJarvisPlan } from '../routines/jarvis';
import { MONITOR_INTERVAL_CHOICES, MONITOR_SKILL, monitorRoutine } from '../routines/monitor';
import type { UiState } from '../state/types';
import { Modal } from './Modal';
import { MusicPicker } from './MusicPicker';
import { ReadyRoutines } from './ReadyRoutines';
import './abilities.css';

/** A click main never answers with a new routines_state (an identical list) stops holding the dialog after this. */
const SETTLE_MS = 4_000;

export interface RoutinesDialogProps {
  state: UiState;
  actions: RoutineActions;
  onClose(): void;
  /** Only trusted events delete (tests turn it off: jsdom events are never trusted). */
  trustedOnly?: boolean;
}

/** An emptied number field is NaN (refused by the schema → INVALID_ROUTINE), never a silent 0. */
const numberField = (v: string): number => (v.trim() === '' ? Number.NaN : Number(v));
const stripLastRun = (r: Routine): RoutineInput => {
  const { lastRunAt: _gone, nextRunAt: _next, runs: _runs, ...input } = r;
  return input;
};
const musicDefault = JARVIS_ROUTINE.actions.find((a): a is Extract<RoutineAction, { kind: 'music' }> => a.kind === 'music') ?? { kind: 'music' as const, track: '08mG3Y1vljYA6bvDt4Wqkj', seconds: 15 };
export const RESTORING_PROBLEM = 'Um backup está sendo restaurado. Tente de novo em instantes.';
export const MUSIC_LINK_PROBLEM = 'o link do Spotify não é de uma música: cole o link da faixa (open.spotify.com/…/track/…) ou o código dela';
export const SITES_PROBLEM = 'cada site precisa começar com https:// e ter um endereço de verdade';
export const NEWS_SOURCES_PROBLEM = 'marque pelo menos uma fonte de notícias';
export const JARVIS_CREATED = 'Modo Jarvis criado, desligado. Ligue em “Ligada” e salve quando quiser.';
const defaultAction = (kind: RoutineAction['kind'], ctx: { firstProject?: string | undefined; firstTask?: number | undefined }): RoutineAction => {
  switch (kind) {
    case 'speak':
      return { kind, text: '' };
    case 'briefing':
    case 'new_conversation':
      return { kind };
    case 'recap':
      return { kind, since: 'morning' };
    case 'open_project':
      return { kind, projectId: ctx.firstProject ?? '' };
    case 'focus_task':
      return { kind, taskId: ctx.firstTask ?? 0 };
    case 'lower_autonomy':
      return { kind, level: 'perguntar' };
    case 'voice':
      return { kind, enabled: true };
    case 'brain_say':
      return { kind, text: '' };
    case 'run_skill':
      return { kind, skill: '', projectId: ctx.firstProject ?? '' };
    case 'greet':
      return { kind };
    case 'music':
      return { kind, track: musicDefault.track, seconds: musicDefault.seconds };
    case 'open_sites':
      return { kind, urls: [''] };
    case 'news':
      return { kind, sources: ['jornal_bitcoin', 'gasnow'], items: 2 };
  }
};
const defaultTrigger = (kind: RoutineTrigger['kind']): RoutineTrigger => {
  switch (kind) {
    case 'phrase':
      return { kind, text: '' };
    case 'claps3':
    case 'start':
      return { kind };
    case 'daily':
      return { kind, hour: 8, minute: 0 };
    case 'intervalo':
      return { kind, minutes: 60 };
    case 'chegada':
      return { kind, awayHours: ROUTINE_ARRIVAL_HOURS_DEFAULT };
  }
};

const when = (ts: number): string => new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** One field of the editor: what it is, above the control. */
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="jab-field">
      <span className="jdlg-label">{label}</span>
      {children}
    </label>
  );
}

/** When the routine runs next, if it has a time: the stored one of an interval, the next hh:mm of a daily one. */
function nextRunOf({ enabled, trigger, nextRunAt }: Routine): number | undefined {
  if (!enabled) return undefined;
  if (trigger.kind === 'intervalo') return nextRunAt;
  if (trigger.kind !== 'daily') return undefined;
  const at = new Date();
  const now = at.getTime();
  at.setHours(trigger.hour, trigger.minute, 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

/**
 * Rotinas (spec 3R §7): the list (name, trigger in words, action count, the enable switch, Executar agora, Editar,
 * Apagar with a second click) and the editor (name, trigger, actions as rows). Everything is validated by the protocol's
 * zod and by routineProblems against the current list before one routines_set goes out; the dialog shows only what
 * routines_state says (never an optimistic value) and is held while a click waits for main's answer. Projects, tasks and
 * levels come from the current state. Nothing here reaches the daemon directly.
 */
export function RoutinesDialog({ state, actions, onClose, trustedOnly = true }: RoutinesDialogProps) {
  const ids = { name: useId(), trigger: useId(), phrase: useId(), hour: useId(), minute: useId(), minutes: useId(), away: useId(), what: useId(), every: useId(), where: useId() };
  /** Lote G: the "Novo monitor" shortcut (what to watch, how often, in which folder). */
  const [monitor, setMonitor] = useState<{ what: string; minutes: number; projectRoot: string } | undefined>();
  /**
   * The routines_state a click is waiting past. The dialog is held only while it is still the one shown, so main's
   * answer frees it in the very render that shows it (a passive effect runs later: an Escape in between was swallowed).
   */
  const [heldOn, setHeldOn] = useState<RoutinesState | undefined>();
  const heldRef = useRef<RoutinesState | undefined>(undefined);
  const undo = useUndoDeletes('rotina');
  const [editing, setEditing] = useState<{ draft: RoutineInput; isNew: boolean } | undefined>();
  const [error, setError] = useState<string | undefined>();
  /** The routine whose switch or button the last send came from: a refusal is shown on its card. */
  const [errorAt, setErrorAt] = useState<string | undefined>();
  const sentFrom = useRef<string | undefined>(undefined);
  /** "Criar Modo Jarvis" or a ready routine's "Adicionar" was clicked: it opens in the editor as soon as main lists it. */
  const openAdded = useRef<{ id: string; notice: string } | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>();
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** A save is waiting for main's answer: the next routines_state closes the editor (any other keeps the draft). */
  const saving = useRef(false);
  const routines = state.routines;
  /** The monitor just sent (its form is already closed): a refusal opens it again as it was. */
  const sentMonitor = useRef<typeof monitor>(undefined);
  const seenRefusal = useRef(state.routinesRefused);
  const busy = heldOn !== undefined && heldOn === routines;

  const release = () => {
    clearTimeout(settle.current);
    saving.current = false;
    heldRef.current = undefined;
    setHeldOn(undefined);
  };
  // a new routines_state is main's answer: the dialog shows it and is free again; after a save it leaves the editor
  // (a state that only says a routine started or ended keeps a draft being written)
  useEffect(() => {
    // a click taken on this very state (after it arrived, before this effect ran) is still waiting for its own answer
    if (heldRef.current !== undefined && heldRef.current === routines) return;
    if (saving.current) {
      setEditing(undefined);
      setError(undefined);
      setNotice(undefined);
    }
    release();
    const added = openAdded.current;
    const made = added ? routines?.routines.find((r) => r.id === added.id) : undefined;
    if (added && made) {
      openAdded.current = undefined;
      setNotice(added.notice);
      setEditing({ draft: stripLastRun(made), isNew: false });
    }
  }, [routines]);
  useEffect(() => () => clearTimeout(settle.current), []);

  // main refused the save or delete (a restore is running): free the dialog and say so, keeping what was typed
  useEffect(() => {
    if (state.routinesRefused === seenRefusal.current) return;
    seenRefusal.current = state.routinesRefused;
    release();
    openAdded.current = undefined;
    setErrorAt(sentFrom.current);
    setError(RESTORING_PROBLEM);
    if (sentMonitor.current) setMonitor(sentMonitor.current);
  }, [state.routinesRefused]);

  const hold = (from?: string) => {
    sentMonitor.current = undefined;
    sentFrom.current = from;
    setErrorAt(undefined);
    setError(undefined);
    heldRef.current = routines;
    setHeldOn(routines);
    clearTimeout(settle.current);
    settle.current = setTimeout(release, SETTLE_MS);
  };

  if (!routines) {
    return (
      <Modal title="Rotinas" onClose={onClose}>
        <p className="jdlg-empty">{NO_STATE}</p>
        <div className="jdlg-buttons">
          <button type="button" className="jdlg-btn ghost" onClick={onClose} data-autofocus>
            Fechar
          </button>
        </div>
      </Modal>
    );
  }
  const list = routines.routines.filter((r) => !undo.isHidden(r.id));
  const running = routines.running !== undefined ? list.find((r) => r.id === routines.running) : undefined;
  const projectName = (root: string) => state.projects.find((p) => p.root === root)?.name;
  const taskTitle = (id: number) => state.tasks.find((t) => t.id === id)?.title;
  const openTasks = state.tasks.filter((t) => !isClosedStatus(t.status) && t.archivedAt === null);
  const skillChoices = state.skills.filter((s) => s.disponivelParaSessoes && s.estado === 'ok');
  const skillMissing = (name: string) => !state.skills.some((s) => s.nome === name);
  const ctx = { projectName, taskTitle, skillMissing };

  const toggle = (r: Routine, enabled: boolean) => {
    if (busy) return;
    hold(r.id);
    actions.set({ ...stripLastRun(r), enabled });
  };
  const run = (r: Routine) => {
    if (busy) return;
    hold(r.id);
    actions.run(r.id);
  };
  const remove = (r: Routine) => (e: MouseEvent<HTMLButtonElement>) => {
    // ONE real click: the routine leaves the list now and main deletes it after 30 s unless "Desfazer" comes first
    if (busy || !isRealClick(e, trustedOnly)) return;
    // while it waits out the 30 s the routine must not fire (it is only hidden here; main still has it): it is switched off now
    // and "Desfazer" switches it back on. Closing the app in the window leaves it OFF but present, never firing.
    const wasOn = r.enabled;
    if (wasOn) actions.set({ ...stripLastRun(r), enabled: false });
    undoDeletes.schedule('rotina', r.id, `Rotina “${r.name}” apagada.`, async () => actions.delete(r.id), undefined, wasOn ? () => actions.set({ ...stripLastRun(r), enabled: true }) : undefined);
  };
  const clear = () => {
    openAdded.current = undefined;
    setNotice(undefined);
    setErrorAt(undefined);
    setError(undefined);
  };
  const startEdit = (r: Routine) => {
    clear();
    setEditing({ draft: stripLastRun(r), isNew: false });
  };
  const startNew = () => {
    clear();
    // the whole list, including a routine waiting out its delete: main still has it, so its id is not free yet
    setEditing({ draft: emptyRoutine(newRoutineId(routines.routines)), isNew: true });
  };

  const addReady = (ready: RoutineInput, holder: Routine | undefined) => {
    if (busy) return;
    clear();
    // the phrase is taken: nothing is sent; the editor shows it and Salvar asks for another phrase
    if (holder) {
      setNotice(`A sua rotina “${holder.name}” já usa essa frase: escolha outra frase para salvar esta.`);
      return setEditing({ draft: ready, isNew: true });
    }
    hold();
    openAdded.current = { id: ready.id, notice: `“${ready.name}” criada, desligada. Ligue em “Ligada” e salve quando quiser.` };
    actions.set(ready);
  };

  if (monitor) {
    const m = monitor;
    const choices = state.projects;
    const tooMany = routines.routines.length >= ROUTINES_MAX;
    const create = () => {
      if (busy || tooMany) return;
      const parsed = RoutineInput.safeParse(monitorRoutine({ id: newRoutineId(routines.routines), ...m }));
      if (!parsed.success || m.what.trim() === '' || m.projectRoot === '') return setError(INVALID_ROUTINE);
      const problem = routineProblems([...routines.routines, parsed.data]).find((p) => p.id === parsed.data.id || p.id === undefined);
      if (problem) return setError(ROUTINE_PROBLEM_LABEL[problem.code]);
      setError(undefined);
      hold();
      sentMonitor.current = m;
      actions.set(parsed.data);
      setMonitor(undefined);
    };
    return (
      <Modal title="Rotinas" onClose={onClose} busy={busy} className="jdlg-wide jdlg-routines">
        <h3 className="jdlg-subtitle">Novo monitor</h3>
        <div className="jdlg-form">
          <div className="jdlg-field">
            <label className="jdlg-label" htmlFor={ids.what}>
              O que vigiar
            </label>
            <input id={ids.what} value={m.what} maxLength={120} data-autofocus placeholder="ex.: preço da placa de vídeo em https://…" onChange={(e) => setMonitor({ ...m, what: e.target.value })} />
            <span className="jdlg-hint">uma página, um comando de leitura, uma pasta ou pull requests; uma linha, sem aspas, % ou !</span>
          </div>
          <div className="jdlg-field">
            <label className="jdlg-label" htmlFor={ids.every}>
              De quanto em quanto tempo
            </label>
            <select id={ids.every} value={m.minutes} onChange={(e) => setMonitor({ ...m, minutes: Number(e.target.value) })}>
              {MONITOR_INTERVAL_CHOICES.map((c) => (
                <option key={c.minutes} value={c.minutes}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
          <div className="jdlg-field">
            <label className="jdlg-label" htmlFor={ids.where}>
              Em qual projeto ou pasta
            </label>
            <select id={ids.where} value={m.projectRoot} onChange={(e) => setMonitor({ ...m, projectRoot: e.target.value })}>
              {choices.length === 0 && <option value="">(nenhum projeto registrado)</option>}
              {choices.map((p) => (
                <option key={p.root} value={p.root}>
                  {p.name}
                </option>
              ))}
            </select>
            <span className="jdlg-hint">ele fala só quando algo muda; a pasta “Monitores” já vem pronta</span>
          </div>
          {state.skills.every((s) => s.nome !== MONITOR_SKILL) && <p className="jdlg-hint">A skill “monitor” não está instalada: o monitor não vai rodar até ela voltar (Menu → Capacidades → Skills).</p>}
        </div>
        <div className="jdlg-buttons">
          {error && (
            <div role="alert" className="jdlg-error jab-error">
              {error}
            </div>
          )}
          <button type="button" className="jdlg-btn primary" disabled={busy || tooMany || m.what.trim() === '' || m.projectRoot === ''} onClick={create}>
            Criar monitor
          </button>
          <button type="button" className="jdlg-btn ghost" onClick={() => { setError(undefined); setMonitor(undefined); }}>
            Cancelar
          </button>
        </div>
      </Modal>
    );
  }

  if (editing) {
    const d = editing.draft;
    const update = (patch: Partial<RoutineInput>) => setEditing({ ...editing, draft: { ...d, ...patch } });
    const setAction = (i: number, a: RoutineAction) => update({ actions: d.actions.map((x, k) => (k === i ? a : x)) });
    const save = () => {
      if (busy) return;
      if (d.actions.some((a) => a.kind === 'run_skill' && a.args !== undefined && SKILL_ARGS_UNSAFE.test(a.args))) return setError(SKILL_ARGS_PROBLEM);
      if (d.actions.some((a) => a.kind === 'music' && !SpotifyTrackId.safeParse(a.track).success)) return setError(MUSIC_LINK_PROBLEM);
      if (d.actions.some((a) => a.kind === 'open_sites' && a.urls.some((u) => !isRoutineSite(u.trim())))) return setError(SITES_PROBLEM);
      if (d.actions.some((a) => a.kind === 'news' && a.sources.length === 0)) return setError(NEWS_SOURCES_PROBLEM);
      const parsed = RoutineInput.safeParse({ ...d, actions: d.actions.map((a) => (a.kind === 'open_sites' ? { ...a, urls: a.urls.map((u) => u.trim()) } : a)) });
      if (!parsed.success) return setError(INVALID_ROUTINE);
      const others = list.filter((r) => r.id !== d.id);
      const problem = routineProblems([...others, parsed.data]).find((p) => p.id === d.id || p.id === undefined);
      if (problem) return setError(ROUTINE_PROBLEM_LABEL[problem.code]);
      setError(undefined);
      hold();
      saving.current = true;
      actions.set(parsed.data);
    };
    const title = editing.isNew ? 'Nova rotina' : 'Editar rotina';
    return (
      <Modal title="Rotinas" onClose={onClose} busy={busy} className="jdlg-wide jdlg-routines">
        <h3 className="jdlg-subtitle">{title}</h3>
        {notice && (
          <p role="status" className="jdlg-status">
            {notice}
          </p>
        )}
        <div className="jdlg-form">
          <div className="jdlg-field">
            <label className="jdlg-label" htmlFor={ids.name}>
              Nome
            </label>
            <input id={ids.name} value={d.name} maxLength={ROUTINE_NAME_MAX} disabled={busy} data-autofocus onChange={(e) => update({ name: e.target.value })} />
          </div>
          <label className="jdlg-check">
            <input type="checkbox" checked={d.enabled} disabled={busy} onChange={(e) => update({ enabled: e.target.checked })} />
            Ligada
          </label>
          <fieldset className="jdlg-card jdlg-field" disabled={busy}>
            <label className="jdlg-label" htmlFor={ids.trigger}>
              Gatilho
            </label>
            <select id={ids.trigger} value={d.trigger.kind} onChange={(e) => update({ trigger: defaultTrigger(e.target.value as RoutineTrigger['kind']) })}>
              {ROUTINE_TRIGGER_KINDS.map((k) => (
                <option key={k} value={k}>
                  {TRIGGER_KIND_LABEL[k]}
                </option>
              ))}
            </select>
            {d.trigger.kind === 'phrase' && (
              <>
                <label className="jdlg-label" htmlFor={ids.phrase}>
                  Frase
                </label>
                <input id={ids.phrase} value={d.trigger.text} maxLength={ROUTINE_PHRASE_MAX} onChange={(e) => update({ trigger: { kind: 'phrase', text: e.target.value } })} />
                <span className="jdlg-hint">dita depois de “Jarbas” ou das duas palmas; até 5 palavras; acentos e pontuação não importam</span>
              </>
            )}
            {d.trigger.kind === 'daily' && (
              <div className="jdlg-row">
                <label className="jdlg-label" htmlFor={ids.hour}>
                  Hora
                </label>
                <input id={ids.hour} type="number" min={0} max={23} value={Number.isNaN(d.trigger.hour) ? '' : d.trigger.hour} onChange={(e) => update({ trigger: { kind: 'daily', hour: numberField(e.target.value), minute: (d.trigger as { minute: number }).minute } })} />
                <label className="jdlg-label" htmlFor={ids.minute}>
                  Minuto
                </label>
                <input id={ids.minute} type="number" min={0} max={59} value={Number.isNaN(d.trigger.minute) ? '' : d.trigger.minute} onChange={(e) => update({ trigger: { kind: 'daily', hour: (d.trigger as { hour: number }).hour, minute: numberField(e.target.value) } })} />
              </div>
            )}
            {d.trigger.kind === 'intervalo' && (
              <div className="jdlg-row">
                <label className="jdlg-label" htmlFor={ids.minutes}>
                  Minutos
                </label>
                <input id={ids.minutes} type="number" min={ROUTINE_INTERVAL_MIN} max={ROUTINE_INTERVAL_MAX} value={Number.isNaN(d.trigger.minutes) ? '' : d.trigger.minutes} onChange={(e) => update({ trigger: { kind: 'intervalo', minutes: numberField(e.target.value) } })} />
                <span className="jdlg-hint">{`de ${ROUTINE_INTERVAL_MIN} a ${ROUTINE_INTERVAL_MAX}; com o app aberto; depois de uma pausa roda uma vez só; no máximo ${ROUTINE_INTERVAL_DAILY_CAP} vezes por dia`}</span>
              </div>
            )}
            {d.trigger.kind === 'chegada' && (
              <div className="jdlg-row">
                <label className="jdlg-label" htmlFor={ids.away}>
                  Horas fora
                </label>
                <input id={ids.away} type="number" min={ROUTINE_ARRIVAL_HOURS_MIN} max={ROUTINE_ARRIVAL_HOURS_MAX} value={Number.isNaN(d.trigger.awayHours) ? '' : d.trigger.awayHours} onChange={(e) => update({ trigger: { kind: 'chegada', awayHours: numberField(e.target.value) } })} />
                <span className="jdlg-hint">{`de ${ROUTINE_ARRIVAL_HOURS_MIN} a ${ROUTINE_ARRIVAL_HOURS_MAX}; só funciona com a câmera ligada (Voz → Câmera); no máximo uma vez por dia`}</span>
              </div>
            )}
            {d.trigger.kind === 'claps3' && <span className="jdlg-hint">só uma rotina pode usar três palmas; duas palmas continuam abrindo um turno</span>}
            {d.trigger.kind === 'start' && <span className="jdlg-hint">uma vez, quando o app abre e conecta ao Jarbas</span>}
          </fieldset>
          <fieldset className="jdlg-field" disabled={busy}>
            <legend className="jdlg-label">O que fazer, em ordem</legend>
            {d.actions.map((a, i) => {
              const n = i + 1;
              return (
                <div key={n} className="jdlg-card jab-action">
                  <div className="jab-head">
                    <b>{`Ação ${n}`}</b>
                    <button type="button" className="jdlg-btn ghost jab-end" aria-label={`Remover ação ${n}`} disabled={d.actions.length <= 1} onClick={() => update({ actions: d.actions.filter((_, k) => k !== i) })}>
                      Remover
                    </button>
                  </div>
                  <Field label="Fazer">
                    <select aria-label={`Ação ${n}`} value={a.kind} onChange={(e) => setAction(i, defaultAction(e.target.value as RoutineAction['kind'], { firstProject: state.projects[0]?.root, firstTask: openTasks[0]?.id }))}>
                      {ROUTINE_ACTION_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {ACTION_KIND_LABEL[k]}
                        </option>
                      ))}
                    </select>
                  </Field>
                  {(a.kind === 'speak' || a.kind === 'brain_say') && (
                    <Field label="Texto">
                      <input aria-label={`Texto da ação ${n}`} value={a.text} maxLength={a.kind === 'speak' ? ROUTINE_SPEAK_MAX : ROUTINE_BRAIN_SAY_MAX} onChange={(e) => setAction(i, { kind: a.kind, text: e.target.value })} />
                    </Field>
                  )}
                  {a.kind === 'recap' && (
                    <Field label="O que contar">
                      <select aria-label={`Balanço da ação ${n}`} value={a.since} onChange={(e) => setAction(i, { kind: 'recap', since: e.target.value === 'day' ? 'day' : 'morning' })}>
                        <option value="morning">{RECAP_LABEL.morning}</option>
                        <option value="day">{RECAP_LABEL.day}</option>
                      </select>
                    </Field>
                  )}
                  {a.kind === 'open_project' && (
                    <Field label="Projeto">
                      <select aria-label={`Projeto da ação ${n}`} value={a.projectId} onChange={(e) => setAction(i, { ...a, projectId: e.target.value })}>
                        {/* a stored root no longer registered: shown as such, so what is shown is what Salvar sends */}
                        {a.projectId !== '' && !state.projects.some((p) => p.root === a.projectId) && <option value={a.projectId}>(projeto removido)</option>}
                        {state.projects.length === 0 && a.projectId === '' && <option value="">(nenhum projeto registrado)</option>}
                        {state.projects.map((p) => (
                          <option key={p.root} value={p.root}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                  )}
                  {a.kind === 'open_project' && (
                    <Field label="Tipo de sessão">
                      <select
                        aria-label={`Tipo de sessão da ação ${n}`}
                        value={a.preset ?? 'claude'}
                        onChange={(e) => {
                          // Claude Code is the default: it is stored as no preset at all
                          const { preset: _gone, ...rest } = a;
                          const preset = ROUTINE_PRESETS.find((p) => p === e.target.value);
                          setAction(i, preset === undefined || preset === 'claude' ? rest : { ...rest, preset });
                        }}
                      >
                        {ROUTINE_PRESETS.map((p) => (
                          <option key={p} value={p}>
                            {ROUTINE_PRESET_LABEL[p]}
                          </option>
                        ))}
                      </select>
                    </Field>
                  )}
                  {a.kind === 'run_skill' && (
                    <>
                      <Field label="Skill">
                        <select aria-label={`Skill da ação ${n}`} value={a.skill} onChange={(e) => setAction(i, { ...a, skill: e.target.value })}>
                          {/* a stored skill no longer installed (or off): shown as such, the routine is kept */}
                          {a.skill !== '' && !skillChoices.some((s) => s.nome === a.skill) && <option value={a.skill}>{`${a.skill} (skill removida)`}</option>}
                          {skillChoices.length === 0 && a.skill === '' && <option value="">(nenhuma skill disponível)</option>}
                          {a.skill === '' && skillChoices.length > 0 && <option value="">(escolha a skill)</option>}
                          {skillChoices.map((s) => (
                            <option key={s.nome} value={s.nome}>
                              {s.nome}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label="Projeto">
<select aria-label={`Projeto da ação ${n}`} value={a.projectId} onChange={(e) => setAction(i, { ...a, projectId: e.target.value })}>
                        {a.projectId !== '' && !state.projects.some((p) => p.root === a.projectId) && <option value={a.projectId}>(projeto removido)</option>}
                        {state.projects.length === 0 && a.projectId === '' && <option value="">(nenhum projeto registrado)</option>}
                        {state.projects.map((p) => (
                          <option key={p.root} value={p.root}>
                            {p.name}
                          </option>
                        ))}
                      </select>
</Field>
                      <Field label="Pedido (opcional)">
<input
                        aria-label={`Pedido da ação ${n}`}
                        placeholder="Pedido (opcional)"
                        value={a.args ?? ''}
                        maxLength={SKILL_ARGS_MAX}
                        onChange={(e) => {
                          const { args: _gone, ...rest } = a;
                          setAction(i, e.target.value === '' ? rest : { ...rest, args: e.target.value });
                        }}
                      />
</Field>
                    </>
                  )}
                  {a.kind === 'music' && (
                    <>
                      <MusicPicker n={n} track={a.track} search={actions.search} onChange={(track) => setAction(i, { ...a, track })} />
                      <Field label="Segundos">
<input
                        aria-label={`Segundos da ação ${n}`}
                        type="number"
                        min={ROUTINE_MUSIC_SECONDS_MIN}
                        max={ROUTINE_MUSIC_SECONDS_MAX}
                        value={Number.isNaN(a.seconds) ? '' : a.seconds}
                        onChange={(e) => setAction(i, { ...a, seconds: numberField(e.target.value) })}
                      />
</Field>
                    </>
                  )}
                  {a.kind === 'open_sites' && (
                    <div className="jr-sites">
                      <span className="jdlg-label">Sites</span>
                      {a.urls.map((u, j) => (
                        <div key={j} className="jdlg-row">
                          <input aria-label={`Site ${j + 1} da ação ${n}`} placeholder="https://…" value={u} maxLength={ROUTINE_SITE_URL_MAX} onChange={(e) => setAction(i, { ...a, urls: a.urls.map((x, k) => (k === j ? e.target.value : x)) })} />
                          <button type="button" className="jdlg-btn ghost" aria-label={`Remover site ${j + 1} da ação ${n}`} disabled={a.urls.length <= 1} onClick={() => setAction(i, { ...a, urls: a.urls.filter((_, k) => k !== j) })}>
                            Remover
                          </button>
                        </div>
                      ))}
                      <button type="button" className="jdlg-btn ghost" aria-label={`Adicionar site da ação ${n}`} disabled={a.urls.length >= ROUTINE_SITES_MAX} onClick={() => setAction(i, { ...a, urls: [...a.urls, ''] })}>
                        Adicionar site
                      </button>
                    </div>
                  )}
                  {a.kind === 'news' && (
                    <>
                      {RoutineNewsSource.options.map((src) => (
                        <label key={src} className="jdlg-check">
                          <input
                            type="checkbox"
                            aria-label={`${NEWS_SOURCE_LABEL[src]} da ação ${n}`}
                            checked={a.sources.includes(src)}
                            onChange={(e) => setAction(i, { ...a, sources: RoutineNewsSource.options.filter((o) => (o === src ? e.target.checked : a.sources.includes(o))) })}
                          />
                          {NEWS_SOURCE_LABEL[src]}
                        </label>
                      ))}
                      <Field label="Quantos itens">
<input
                        aria-label={`Quantos itens da ação ${n}`}
                        type="number"
                        min={1}
                        max={ROUTINE_NEWS_ITEMS_MAX}
                        value={Number.isNaN(a.items) ? '' : a.items}
                        onChange={(e) => setAction(i, { ...a, items: numberField(e.target.value) })}
                      />
</Field>
                    </>
                  )}
                  {a.kind === 'focus_task' && (
                    <Field label="Tarefa">
                      <select aria-label={`Tarefa da ação ${n}`} value={String(a.taskId)} onChange={(e) => setAction(i, { kind: 'focus_task', taskId: Number(e.target.value) })}>
                        {/* a stored task that is closed, archived or gone: shown as such, so what is shown is what Salvar sends */}
                        {a.taskId > 0 && !openTasks.some((t) => t.id === a.taskId) && <option value={String(a.taskId)}>{`#${a.taskId} (não encontrada)`}</option>}
                        {openTasks.length === 0 && a.taskId <= 0 && <option value="0">(nenhuma tarefa aberta)</option>}
                        {openTasks.map((t) => (
                          <option key={t.id} value={String(t.id)}>
                            {t.title}
                          </option>
                        ))}
                      </select>
                    </Field>
                  )}
                  {a.kind === 'lower_autonomy' && (
                    <Field label="Autonomia">
                      <select
                        aria-label={`Nível da ação ${n}`}
                        value={a.level}
                        onChange={(e) => {
                          const l = AutonomyLevel.safeParse(e.target.value);
                          if (l.success) setAction(i, { kind: 'lower_autonomy', level: l.data });
                        }}
                      >
                        {AUTONOMY_LEVELS.map((l) => (
                          <option key={l} value={l}>
                            {AUTONOMY_LABEL[l]}
                          </option>
                        ))}
                      </select>
                    </Field>
                  )}
                  {a.kind === 'voice' && (
                    <Field label="Voz">
                      <select aria-label={`Voz da ação ${n}`} value={voiceOptionOf(a)} onChange={(e) => setAction(i, voiceActionOf(e.target.value as VoiceOption))}>
                        {VOICE_ACTION_OPTIONS.map((o) => (
                          <option key={o} value={o}>
                            {VOICE_OPTION_LABEL[o]}
                          </option>
                        ))}
                      </select>
                    </Field>
                  )}
                </div>
              );
            })}
            <button type="button" className="jdlg-btn ghost jab-start" disabled={d.actions.length >= ROUTINE_ACTIONS_MAX} onClick={() => update({ actions: [...d.actions, defaultAction('speak', {})] })}>
              Adicionar ação
            </button>
          </fieldset>
          <p className="jdlg-hint">Uma rotina nunca confirma pedidos.</p>
          <details className="jdlg-more">
            <summary>Como funciona</summary>
            <div className="jdlg-more-body">
              <p className="jdlg-hint">As ações rodam em ordem; se uma falhar, a rotina para. Ela nunca recusa pedidos por você e só consegue baixar a autonomia, nunca subir. “Mandar texto ao Jarbas” vale como um pedido falado. “Rodar skill” abre uma sessão do Claude no projeto e não espera terminar.</p>
            </div>
          </details>
        </div>
        <div className="jdlg-buttons">
          {error && (
            <div role="alert" className="jdlg-error jab-error">
              {error}
            </div>
          )}
          <button type="button" className="jdlg-btn primary" disabled={busy} onClick={save}>
            Salvar
          </button>
          {/* never held: it sends nothing (a save already sent is still answered by the next routines_state) */}
          <button
            type="button"
            className="jdlg-btn ghost"
            onClick={() => {
              saving.current = false;
              clear();
              setEditing(undefined);
            }}
          >
            Cancelar
          </button>
        </div>
      </Modal>
    );
  }

  const full = routines.routines.length >= ROUTINES_MAX;
  const errorCard = errorAt !== undefined && list.some((r) => r.id === errorAt) ? errorAt : undefined;
  return (
    <Modal title="Rotinas" onClose={onClose} busy={busy} className="jdlg-wide jdlg-routines">
      <p className="jdlg-hint">Faça o Jarbas agir sozinho: por frase, palmas ou horário.</p>
      <div className="jab-head">
        <button type="button" className="jdlg-btn primary" disabled={busy || full} onClick={startNew} data-autofocus>
          Nova rotina
        </button>
        <button
          type="button"
          className="jdlg-btn"
          disabled={busy || full}
          onClick={() => {
            clear();
            const monitores = state.projects.find((p) => p.name === 'Monitores') ?? state.projects[0];
            setMonitor({ what: '', minutes: 60, projectRoot: monitores?.root ?? '' });
          }}
        >
          Criar monitor
        </button>
        {!jarvisOf(routines) && (
          <button
            type="button"
            className="jdlg-btn"
            disabled={busy}
            onClick={() => {
              const plan = jarvisPlan(routines, false);
              const problem = jarvisProblem(routines, plan);
              clear();
              if (problem) return setError(problem);
              hold();
              openAdded.current = { id: JARVIS_ID, notice: JARVIS_CREATED };
              sendJarvisPlan(actions, plan);
            }}
          >
            Criar Modo Jarvis
          </button>
        )}
      </div>
      {error && !errorCard && (
        <div role="alert" className="jdlg-error">
          {error}
        </div>
      )}
      {running && (
        <div className="jr-running">
          <p className="jdlg-status">{`rodando: ${running.name}`}</p>
          {/* never held: it sends one message that stops the run, also while another click waits for main */}
          <button type="button" className="jdlg-btn" onClick={() => actions.stop()}>
            Parar
          </button>
        </div>
      )}
      {routines.said !== undefined && routines.said !== '' && (
        <div className="jr-said">
          <span className="jdlg-label">O que o Jarbas disse</span>
          <div className="jr-said-lines" role="log" aria-label="O que o Jarbas disse">
            {routines.said.split('\n').map((l, i) => (
              <div key={i}>{l}</div>
            ))}
          </div>
        </div>
      )}
      {list.length === 0 ? (
        <p className="jdlg-empty">Nenhuma rotina ainda. Comece em “Nova rotina”.</p>
      ) : (
        <ul className="jr-list" aria-label="Rotinas configuradas">
          {list.map((r) => {
            const next = nextRunOf(r);
            return (
              <li key={r.id} className="jdlg-card">
                <div className="jab-head">
                  <b className="jab-name">{r.name}</b>
                  <label className="jdlg-check jab-end">
                    <input type="checkbox" aria-label={`Ligada: ${r.name}`} checked={r.enabled} disabled={busy} onChange={(e) => toggle(r, e.target.checked)} />
                    <span className="jab-state">{r.enabled ? 'Ligada' : 'Desligada'}</span>
                  </label>
                </div>
                <span className="jab-line">{`Quando: ${triggerLabel(r.trigger)}`}</span>
                {/* not a nested list: "Rotinas configuradas" has exactly one listitem per routine */}
                <span className="jab-line">{`Faz: ${r.actions.map((a) => actionLabel(a, ctx)).join(', depois ')}`}</span>
                <span className="jdlg-hint">{`Última execução: ${r.lastRunAt !== undefined ? when(r.lastRunAt) : 'ainda não rodou'} · Próxima: ${next !== undefined ? when(next) : 'sem horário'}`}</span>
                <div className="jab-head">
                  <button type="button" className="jdlg-btn" aria-label={`Executar agora: ${r.name}`} disabled={busy} onClick={() => run(r)}>
                    Executar agora
                  </button>
                  <button type="button" className="jdlg-btn ghost" aria-label={`Editar: ${r.name}`} disabled={busy} onClick={() => startEdit(r)}>
                    Editar
                  </button>
                  <button type="button" className="jdlg-btn danger jab-end" aria-label={`Apagar: ${r.name}`} disabled={busy} onClick={remove(r)}>
                    Apagar
                  </button>
                </div>
                {errorCard === r.id && (
                  <div role="alert" className="jdlg-error">
                    {error}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ReadyRoutines routines={list} busy={busy} onAdd={addReady} onEdit={startEdit} />
      <UndoToasts kind="rotina" />
      <div className="jdlg-buttons">
        <button type="button" className="jdlg-btn ghost" disabled={busy} onClick={onClose}>
          Fechar
        </button>
      </div>
    </Modal>
  );
}
