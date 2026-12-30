import type { AnswerDecision } from '@jarbas/protocol';
import { type FocusEvent, type PointerEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { brainConfirm, errText } from '../../island/Island';
import { ApprovalCard } from '../../island/ApprovalCard';
import { approvalItems, countSessions, permissionItems, permissionsTimed } from '../../island/model';
import { PermissionSection } from '../../island/PermissionCardView';
import { useNow } from '../../island/useNow';
import { useOrbView } from '../../orb/OrbDock';
import { permissionActions } from '../../permission/actions';
import { runningRoutineName } from '../../routines/model';
import { selectWorkerSessions } from '../../state/selectors';
import { Icon } from '../../ui/Icon';
import { voiceActions } from '../../voice/actions';
import type { PageHost } from '../page-host';
import { islandView } from './model';
import '../../island/island.css';
import './island-pill.css';

/** A pointer moving less than this is a click, not a drag. */
const DRAG_SLOP_PX = 4;
/** What the window needs beyond the content: the pill's padding and border, and room under it for the shadow. */
const SHADOW_PX = 20;

export interface IslandAppProps {
  host: PageHost;
  /** Only browser-generated events confirm a card. Tests turn it off: jsdom events are never trusted. */
  trustedOnly?: boolean;
  clock?: () => number;
}

/**
 * Island mode's page: a pill at the top of the screen. At rest a living core and the running sessions; bigger with the
 * live caption while Jarbas listens or speaks, with the routine that runs, and with the cards that wait for the user
 * (the island's and the dock's own card components, with their arming and trusted-click rules).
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
  const counts = countSessions(selectWorkerSessions(state));
  const routine = runningRoutineName(state.routines);
  const transcribing = state.voice?.phase === 'thinking';
  const active = view.expanded || transcribing;
  const attention = items.length > 0 || permItems.length > 0 || notice !== undefined;
  const island = islandView({ attention, routine, active, hover: hover || focused });
  const orb = view.state === 'idle' && transcribing ? 'thinking' : view.state;
  const muted = state.voice?.muted === true;
  const tone = attention ? 'attention' : orb === 'idle' && counts.waiting > 0 ? 'attention' : orb === 'idle' && muted ? 'muted' : orb;

  // the window is click-through except over the pill: main is told when the pointer reaches it and leaves it
  const hit = useRef(false);
  useEffect(() => {
    const set = (on: boolean) => {
      if (on !== hit.current) {
        hit.current = on;
        host.api.send({ type: 'island_hit', on });
      }
      setHover(on);
    };
    const move = (e: MouseEvent) => set(e.target instanceof Element && e.target.closest('[data-hit]') !== null);
    const out = () => set(false);
    window.addEventListener('mousemove', move);
    document.documentElement.addEventListener('mouseleave', out);
    return () => {
      window.removeEventListener('mousemove', move);
      document.documentElement.removeEventListener('mouseleave', out);
    };
  }, [host]);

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
  const level = view.level ?? 0;

  return (
    <div className="ip-root">
      <div
        className="ip-pill"
        data-hit=""
        data-ui="island-pill"
        data-mode={island.mode}
        data-tone={tone}
        role="region"
        aria-label="Ilha do Jarbas"
        tabIndex={0}
        style={{ width: island.width, ...(island.height !== undefined ? { height: island.height } : {}) }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onFocus={() => setFocused(true)}
        onBlur={onBlur}
      >
        <div ref={content} className="ip-content">
          {island.mode !== 'controls' && (
            <div className="ip-row">
              <span className="ip-core" aria-hidden="true" />
              {island.mode === 'rest' && counts.running > 0 && (
                <span className="ip-count" aria-label={`${counts.running} ${counts.running === 1 ? 'sessão rodando' : 'sessões rodando'}`}>
                  {counts.running}
                </span>
              )}
              {island.mode === 'active' && (
                <>
                  <span className="ip-level" data-state={orb} aria-hidden="true">
                    {[0.55, 0.85, 1, 0.75, 0.5].map((k, i) => (
                      <i key={i} style={orb === 'listening' ? { transform: `scaleY(${Math.max(0.15, level * k).toFixed(2)})` } : undefined} />
                    ))}
                  </span>
                  <span className="ip-caption" role="status">
                    {line ? (
                      <>
                        {line.text}
                        {line.who === 'user' && line.partial ? <span className="ip-partial"> {line.partial}</span> : null}
                      </>
                    ) : (
                      STATE_LABEL[orb]
                    )}
                  </span>
                </>
              )}
              {island.mode === 'routine' && (
                <>
                  <span className="ip-caption" role="status">
                    {`Rotina: ${routine}`}
                  </span>
                  <button type="button" className="ip-btn ip-stop" onClick={() => host.api.send({ type: 'routines_stop' })}>
                    Parar
                  </button>
                </>
              )}
              {card && <span className="ip-caption">{notice ?? 'O Jarbas precisa de você'}</span>}
              {card && (
                <button type="button" className="ip-btn" onClick={open()}>
                  Abrir Jarbas
                </button>
              )}
            </div>
          )}
          {island.controls && (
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
    </div>
  );
}

const STATE_LABEL = { idle: 'pronto', listening: 'ouvindo…', thinking: 'pensando…', speaking: 'falando', error: 'erro na voz' } as const;
