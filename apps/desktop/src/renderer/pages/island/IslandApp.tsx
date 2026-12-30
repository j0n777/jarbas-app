import type { AnswerDecision } from '@jarbas/protocol';
import { type FocusEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { brainConfirm, errText } from '../../island/Island';
import { ApprovalCard } from '../../island/ApprovalCard';
import { approvalItems, countSessions, permissionItems, permissionsTimed } from '../../island/model';
import { PermissionSection } from '../../island/PermissionCardView';
import { useNow } from '../../island/useNow';
import { useOrbView } from '../../orb/OrbDock';
import { useSavedEffects3d } from '../../orb/effects3d';
import { useReducedMotion } from '../../orb/hooks';
import { permissionActions } from '../../permission/actions';
import { runningRoutineName } from '../../routines/model';
import { selectWorkerSessions } from '../../state/selectors';
import { Icon } from '../../ui/Icon';
import { clockLabel } from '../hud/model';
import { voiceActions } from '../../voice/actions';
import { ArcReactor } from './ArcReactor';
import type { IslandHost } from './host';
import { NowView, RoutinesView, SessionsView, TasksView, WorldView } from './HubViews';
import { HUB_TABS, type HubTab, TONE_LABEL, isHubTab, islandTone, islandView, tabForKey, tasksInProgress } from './model';
import { useIdleMotion } from './useIdleMotion';
import { Wave } from './Wave';
import '../../island/island.css';
import './island-pill.css';

/** A pointer moving less than this is a click, not a drag. */
const DRAG_SLOP_PX = 4;
/** What the window needs beyond the content: the pill's border and room under it for the glow. */
const SHADOW_PX = 24;
/** The pointer may leave the pill this long before it closes. */
export const LEAVE_GRACE_MS = 250;
/** A routine's play button ignores clicks this long after the hub opens: it can open under a click meant for something else. */
export const PLAY_ARM_MS = 400;
const TAB_KEY = 'jarbas.island.tab';
const NO_WORLD = { subscribe: () => () => {}, get: () => undefined };

function savedTab(): HubTab {
  try {
    const v = localStorage.getItem(TAB_KEY);
    return isHubTab(v) ? v : 'agora';
  } catch {
    return 'agora';
  }
}

/** The wall clock, refreshed often enough for HH:MM and "há N min". */
function useMinute(clock: () => number): number {
  const [now, setNow] = useState(clock);
  useEffect(() => {
    const t = setInterval(() => setNow(clock()), 5_000);
    return () => clearInterval(t);
  }, [clock]);
  return now;
}

export interface IslandAppProps {
  host: IslandHost;
  /** Only browser-generated events confirm a card. Tests turn it off: jsdom events are never trusted. */
  trustedOnly?: boolean;
  clock?: () => number;
}

/**
 * Island mode's page: a capsule at the top of the screen. At rest an arc reactor, the clock and what is going on; on hover,
 * focus or a click on the reactor it opens into a hub with one view per tab; bigger with the live caption while Jarbas
 * listens or speaks, with the routine that runs, and with the cards that wait for the user (the island's and the dock's own
 * card components, with their arming and trusted-click rules).
 */
export function IslandApp({ host, trustedOnly = true, clock = Date.now }: IslandAppProps) {
  const state = useSyncExternalStore(host.store.subscribe, host.store.getState);
  const confirm = useMemo(() => brainConfirm(host.rpc), [host]);
  const permission = useMemo(() => permissionActions(host.rpc, (a) => host.store.dispatch(a)), [host]);
  const voice = useMemo(() => voiceActions(host.api), [host]);
  const view = useOrbView(state);
  const now = useNow((n) => state.approvals.length > 0 || state.resolutions.some((r) => n - r.at < 60_000) || permissionsTimed(state.permissionCards, state.permissionResolutions, n, 60_000), clock);
  const items = approvalItems(state.approvals, state.resolutions, now);
  const permItems = permissionItems(state.permissionCards, state.permissionResolutions, now);
  const layoutEpoch = [...items.map((i) => `${i.request.id}:${i.phase}`), ...permItems.map((i) => `p${i.card.id}:${i.phase}`)].join('|');

  // what needs the user but is answered in the app itself
  const notice =
    state.pairedAlert !== undefined
      ? 'Um novo aparelho foi pareado'
      : state.proposals.some((p) => p.expiresAt > now)
          ? 'O Jarbas quer guardar uma memória'
          : undefined;

  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [tab, setTab] = useState<HubTab>(savedTab);
  const minute = useMinute(clock);
  const world = useSyncExternalStore((host.world ?? NO_WORLD).subscribe, (host.world ?? NO_WORLD).get);
  // "Efeitos 3D" off: nothing loops ("reduzir movimento" is the stylesheet's); a hidden window: nothing moves
  const still = useSavedEffects3d() === 'desligado';
  const [hidden, setHidden] = useState(() => document.visibilityState === 'hidden');
  useEffect(() => {
    const onVisibility = () => setHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  const counts = countSessions(selectWorkerSessions(state));
  const routine = runningRoutineName(state.routines);
  const transcribing = state.voice?.phase === 'thinking';
  const active = view.expanded || transcribing;
  const attention = items.length > 0 || permItems.length > 0 || notice !== undefined;
  const island = islandView({ attention, routine, active, hover: hover || focused, pinned });
  const orb = view.state === 'idle' && transcribing ? 'thinking' : view.state;
  const muted = state.voice?.muted === true;
  const tone = islandTone({ attention, voice: orb, waiting: counts.waiting, muted });

  const root = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  // listening and routines turn smoothly in the stylesheet; everything else steps slowly
  useIdleMotion(root, !still && !hidden && !reduced && tone !== 'muted' && island.mode !== 'active' && island.mode !== 'routine');

  // the window is click-through except over the pill: main is told when the pointer reaches it and leaves it
  const hit = useRef(false);
  const leave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // after Esc the pill stays shut until the pointer leaves it
  const dismissed = useRef(false);
  useEffect(() => {
    const set = (on: boolean) => {
      if (on !== hit.current) {
        hit.current = on;
        host.api.send({ type: 'island_hit', on });
      }
      if (on) {
        clearTimeout(leave.current);
        leave.current = undefined;
        if (!dismissed.current) setHover(true);
      } else {
        dismissed.current = false;
        leave.current ??= setTimeout(() => {
          leave.current = undefined;
          setHover(false);
        }, LEAVE_GRACE_MS);
      }
    };
    const move = (e: MouseEvent) => set(e.target instanceof Element && e.target.closest('[data-hit]') !== null);
    const out = () => set(false);
    window.addEventListener('mousemove', move);
    document.documentElement.addEventListener('mouseleave', out);
    return () => {
      clearTimeout(leave.current);
      leave.current = undefined;
      window.removeEventListener('mousemove', move);
      document.documentElement.removeEventListener('mouseleave', out);
    };
  }, [host]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      dismissed.current = hit.current;
      clearTimeout(leave.current);
      leave.current = undefined;
      setPinned(false);
      setHover(false);
      setFocused(false);
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const openedAt = useRef(0);
  const hubOpen = island.mode === 'hub';
  useLayoutEffect(() => {
    if (hubOpen) openedAt.current = clock();
  }, [hubOpen, clock]);

  // the height of the content, so main grows the window for a tall card (and shrinks it back)
  const content = useRef<HTMLDivElement>(null);
  const lastHeight = useRef(0);
  const report = useCallback(() => {
    const el = content.current;
    if (!el) return;
    const height = Math.min(4000, Math.max(1, Math.ceil(el.offsetHeight) + SHADOW_PX));
    if (height === lastHeight.current) return;
    lastHeight.current = height;
    host.api.send({ type: 'island_size', height });
  }, [host]);
  useLayoutEffect(report);
  useEffect(() => {
    const el = content.current;
    if (!el) return;
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [report]);

  // drag along the top: screenX stays true while the window moves under the pointer
  const drag = useRef<{ x: number; moved: boolean } | undefined>(undefined);
  // a click focuses what it hits: only the keyboard's focus holds the hub open
  const byPointer = useRef(false);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as Element).closest('button, .ji-approval') !== null) return;
    drag.current = { x: e.screenX, moved: false };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.screenX - d.x;
    if (!d.moved && Math.abs(dx) < DRAG_SLOP_PX) return;
    drag.current = { x: e.screenX, moved: true };
    host.api.send({ type: 'island_drag', dx, done: false });
  };
  const onPointerUp = () => {
    byPointer.current = false;
    if (drag.current?.moved) host.api.send({ type: 'island_drag', dx: 0, done: true });
    drag.current = undefined;
  };
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
  };

  const [inflight, setInflight] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const decide = (requestId: string, approve: boolean) => {
    setInflight((s) => new Set(s).add(requestId));
    setErrors(({ [requestId]: _, ...rest }) => rest);
    // on success the button stays disabled: the daemon's push removes the card with feedback
    confirm(requestId, approve).catch((e: unknown) => {
      setInflight((s) => new Set([...s].filter((id) => id !== requestId)));
      setErrors((x) => ({ ...x, [requestId]: errText(e) }));
    });
  };
  const answer = useCallback((requestId: string, decision: AnswerDecision) => permission.answerCard(requestId, decision), [permission]);
  const titleOf = (id: string | undefined) => (id ? state.sessions[id]?.title : undefined);
  const folderOf = (id: string | undefined) => (id ? state.sessions[id]?.projectRoot : undefined);

  const open = (then?: 'menu' | 'hud') => () => host.api.send({ type: 'island_restore', ...(then ? { then } : {}) });
  const card = island.mode === 'attention';
  const line = view.line.who === 'none' ? undefined : view.line;
  const pending = items.filter((i) => i.phase === 'pending').length + permItems.filter((i) => i.phase === 'pending').length;
  const inProgress = tasksInProgress(state.tasks);
  const sessions = Object.values(state.sessions);

  const select = (next: HubTab) => {
    setTab(next);
    try {
      localStorage.setItem(TAB_KEY, next);
    } catch {
      // not remembered
    }
  };
  const onTabKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = tabForKey(tab, e.key);
    if (!next) return;
    e.preventDefault();
    select(next);
    e.currentTarget.querySelector<HTMLElement>(`#ip-tab-${next}`)?.focus();
  };

  const reactor = (size: number) => (
    <button type="button" className="ip-core" aria-label={pinned ? 'Soltar o painel da ilha' : 'Fixar o painel da ilha'} aria-pressed={pinned} onClick={() => setPinned((p) => !p)}>
      <ArcReactor size={size} />
    </button>
  );

  const controls = (
    <div className="ip-controls" role="group" aria-label="Controles rápidos">
      <button type="button" className="ip-btn" aria-pressed={muted} disabled={!state.voice?.enabled} onClick={() => voice.set({ muted: !muted })}>
        <Icon name="voice" />
        {muted ? 'Ativar mic' : 'Silenciar'}
      </button>
      <button type="button" className="ip-btn ip-open" onClick={open()}>
        Abrir Jarbas
      </button>
      <button type="button" className="ip-btn" onClick={open('hud')}>
        Painel
      </button>
      <button type="button" className="ip-btn" onClick={open('menu')}>
        Menu
      </button>
    </div>
  );

  return (
    <div ref={root} className="ip-root" data-still={still ? '' : undefined} data-hidden={hidden ? '' : undefined}>
      <div className="ip-shell" data-tone={tone} data-mode={island.mode}>
        <span className="ip-ear ip-ear-left" aria-hidden="true" />
        <span className="ip-ear ip-ear-right" aria-hidden="true" />
        <div
          className="ip-pill"
          data-hit=""
          data-ui="island-pill"
          data-mode={island.mode}
          data-tone={tone}
          data-pinned={pinned ? '' : undefined}
          role="region"
          aria-label="Ilha do Jarbas"
          tabIndex={0}
          style={{ width: island.width, ...(island.height !== undefined ? { height: island.height } : {}) }}
          onPointerDown={onPointerDown}
          onPointerDownCapture={() => (byPointer.current = true)}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onKeyDownCapture={() => (byPointer.current = false)}
          onFocus={() => {
            if (!byPointer.current) setFocused(true);
          }}
          onBlur={onBlur}
        >
          <div ref={content} className="ip-content">
            <div key={island.mode} className="ip-view">
              {island.mode === 'rest' && (
                <div className="ip-row ip-rest">
                  {reactor(26)}
                  <span className="ip-clock">{clockLabel(new Date(minute)).time}</span>
                  {counts.running > 0 && (
                    <span className="ip-badge ip-count" title="Sessões rodando" aria-label={`${counts.running} ${counts.running === 1 ? 'sessão rodando' : 'sessões rodando'}`}>
                      <Icon name="agents" size={11} />
                      {counts.running}
                    </span>
                  )}
                  {counts.waiting > 0 && (
                    <span className="ip-badge ip-waiting" title="Sessões aguardando você" aria-label={`${counts.waiting} ${counts.waiting === 1 ? 'sessão aguardando' : 'sessões aguardando'}`}>
                      <Icon name="help" size={11} />
                      {counts.waiting}
                    </span>
                  )}
                  {inProgress > 0 && (
                    <span className="ip-badge ip-tasks" title="Tarefas em andamento" aria-label={`${inProgress} ${inProgress === 1 ? 'tarefa em andamento' : 'tarefas em andamento'}`}>
                      <Icon name="tasks" size={11} />
                      {inProgress}
                    </span>
                  )}
                </div>
              )}
              {island.mode === 'active' && (
                <div className="ip-row ip-voice">
                  {reactor(52)}
                  <div className="ip-voice-body">
                    <div className="ip-voice-head">
                      <span className="ip-label ip-state">{TONE_LABEL[tone]}</span>
                      <Wave state={orb} level={view.level} />
                    </div>
                    <span className="ip-caption" role="status">
                      {line ? (
                        <>
                          {line.text}
                          {line.who === 'user' && line.partial ? <span className="ip-partial"> {line.partial}</span> : null}
                        </>
                      ) : null}
                    </span>
                  </div>
                </div>
              )}
              {island.mode === 'routine' && (
                <div className="ip-row ip-routine">
                  {reactor(32)}
                  <span className="ip-caption" role="status">
                    {`Rotina: ${routine}`}
                  </span>
                  <button type="button" className="ip-btn ip-stop" onClick={() => host.api.send({ type: 'routines_stop' })}>
                    Parar
                  </button>
                </div>
              )}
              {island.controls && controls}
              {island.mode === 'hub' && (
                <div className="ip-hub">
                  <div className="ip-rail">
                    {reactor(68)}
                    <span className="ip-label" data-ui="island-state">{TONE_LABEL[tone]}</span>
                  </div>
                  <div className="ip-main">
                    <div className="ip-tabs" role="tablist" aria-label="Painéis da ilha" onKeyDown={onTabKey}>
                      {HUB_TABS.map((t) => (
                        <button key={t.id} id={`ip-tab-${t.id}`} type="button" role="tab" className="ip-tab" aria-selected={tab === t.id} aria-controls="ip-panel" title={t.label} onClick={() => select(t.id)}>
                          <Icon name={t.icon} size={14} />
                          <span>{t.label}</span>
                        </button>
                      ))}
                    </div>
                    <div key={tab} id="ip-panel" className="ip-panel" role="tabpanel" aria-labelledby={`ip-tab-${tab}`} data-ui={`island-view-${tab}`}>
                      {tab === 'agora' && (
                        <NowView
                          now={minute}
                          running={counts.running}
                          waiting={counts.waiting}
                          tasks={state.tasks}
                          routines={state.routines}
                          muted={muted}
                          micEnabled={state.voice?.enabled === true}
                          onMute={() => voice.set({ muted: !muted })}
                          onOpen={(then) => open(then)()}
                        />
                      )}
                      {tab === 'sessoes' && <SessionsView sessions={sessions} now={minute} onFocus={(sessionId) => host.api.send({ type: 'session_focus', sessionId })} />}
                      {tab === 'tarefas' && <TasksView tasks={state.tasks} />}
                      {tab === 'mundo' && <WorldView world={world} now={minute} />}
                      {tab === 'rotinas' && (
                        <RoutinesView
                          routines={state.routines}
                          now={minute}
                          trustedOnly={trustedOnly}
                          onRun={(id) => {
                            if (clock() - openedAt.current >= PLAY_ARM_MS) host.api.send({ type: 'routines_run', id });
                          }}
                          onStop={() => host.api.send({ type: 'routines_stop' })}
                        />
                      )}
                    </div>
                  </div>
                </div>
              )}
              {card && (
                <div className="ip-row ip-head">
                  <span className="ip-core" aria-hidden="true">
                    <ArcReactor size={30} />
                  </span>
                  <span className="ip-caption">{notice ?? 'O Jarbas precisa de você'}</span>
                  {pending > 0 && <span className="ip-badge ip-waiting ip-pending">{`${pending} ${pending === 1 ? 'pedido' : 'pedidos'}`}</span>}
                  <button type="button" className="ip-btn" onClick={open()}>
                    Abrir Jarbas
                  </button>
                </div>
              )}
              {card && (
                <div className="ip-cards">
                  {items.length > 0 && (
                    <section className="ji-approvals" aria-label="Pedidos do Jarbas">
                      {items.map((it) => (
                        <ApprovalCard
                          key={it.request.id}
                          request={it.request}
                          phase={it.phase}
                          sessionTitle={titleOf(it.request.sessionId)}
                          sessionFolder={it.request.risk ? folderOf(it.request.sessionId) : undefined}
                          now={now}
                          clock={clock}
                          busy={inflight.has(it.request.id)}
                          error={errors[it.request.id]}
                          onDecide={(approve) => decide(it.request.id, approve)}
                          layoutEpoch={layoutEpoch}
                          trustedOnly={trustedOnly}
                        />
                      ))}
                    </section>
                  )}
                  <PermissionSection
                    items={permItems}
                    suggestions={[]}
                    titleOf={titleOf}
                    folderOf={folderOf}
                    presetOf={(id) => state.sessions[id]?.preset}
                    now={now}
                    clock={clock}
                    layoutEpoch={layoutEpoch}
                    trustedOnly={trustedOnly}
                    answerCard={answer}
                  />
                </div>
              )}
            </div>
          </div>
          <span className="ip-glint" aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}
