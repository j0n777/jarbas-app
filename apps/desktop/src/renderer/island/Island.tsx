import { type AnswerDecision, TASK_AUTO_ARCHIVE_MS } from '@jarbas/protocol';
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { OUTCOME_TEXT, proposalItems, proposalsNextTick, proposalsTimed } from '../memory/model';
import { AutoSavedToasts } from '../memory/AutoSavedToasts';
import { ProposalCard } from '../memory/ProposalCard';
import { useProposalDecisions } from '../memory/useProposalDecisions';
import { isRealClick } from '../real-click';
import { errMsg, type Rpc } from '../rpc';
import { selectWorkerSessions } from '../state/selectors';
import type { DialogKind, SessionView, UiState } from '../state/types';
import { statusBadge } from '../canvas/status';
import { openTasks, staleTasks, taskCounts } from '../tasks/model';
import { BridgeWaitStatus } from '../bridge-wait/BridgeWaitStatus';
import { ACTION_LABEL, ApprovalCard, OUTCOME_LABEL } from './ApprovalCard';
import { approvalItems, countSessions, needsAttention, permissionItems, permissionsTimed, visibleAsks } from './model';
import { PermissionSection } from './PermissionCardView';
import { SessionList } from './SessionList';
import { TaskList } from './TaskList';
import { useIdActions } from './useIdActions';
import { useNow } from './useNow';
import type { VoiceActions } from '../voice/actions';
import { CameraIndicator } from '../voice/CameraIndicator';
import { requestCameraTab } from '../voice/VisionSection';
import { MicIndicator } from '../voice/MicIndicator';
import { runningRoutineName } from '../routines/model';
import { collapseItem, mapItem, MenuButton, MenuPopover, menuGroups, quitItem, useQuickMenu, VOICE_BADGE } from '../quick-menu/QuickMenu';
import { SHOW_PENDING_EVENT } from '../dialogs/pending-cards';
import { useOpenMenuEvent } from '../quick-menu/open-menu';
import { micView } from '../voice/model';
import { AutonomyStatusChip, CountsText } from './CountsText';
import './island.css';
import type { JarbasApi } from '../../shared/ipc';
import { ArcReactor } from '../hud-kit/ArcReactor';
import { DeskHub, HubButton } from '../hud-kit/DeskHub';
import { useHidden, useHubTab, useMinute } from '../hud-kit/Hub';
import { useIdleMotion } from '../hud-kit/useIdleMotion';
import { useOrbView } from '../orb/OrbDock';
import { useSavedEffects3d } from '../orb/effects3d';
import { useReducedMotion } from '../orb/hooks';
import { clockLabel } from '../pages/hud/model';
import { islandTone } from '../pages/island/model';

const DAY_MS = TASK_AUTO_ARCHIVE_MS / 14;

/** The pointer may leave the island for this long (e.g. crossing a gap) before it collapses. */
const COLLAPSE_DELAY_MS = 300;

/** The capsule sits on the full-size canvas window, where each repaint costs more GPU: the rings step four times less often. */
const CANVAS_TURN_MS = 2000;

export interface IslandProps {
  state: UiState;
  /** Minimized windows ("⤢ name" chips in the island's top row). */
  minimized: readonly { id: string; title: string; status?: SessionView['status'] }[];
  /** Focuses a session's window, restoring it when minimized and bringing it into view. */
  onFocusSession(id: string): void;
  /** Answers a Jarbas confirmation request (`brain_confirm`). */
  confirm(requestId: string, approve: boolean): Promise<unknown>;
  /** "Cancelar" on a bridge wait (`bridge_cancel`). */
  cancelWait?(id: string): Promise<unknown>;
  /** "Cancelar" on a bridge wait (`bridge_cancel`). */
  cancelWait?(id: string): Promise<unknown>;
  /** Answers a memory proposal (`resolve_memory_proposal`). */
  resolveProposal(id: number, approve: boolean): Promise<unknown>;
  /** "Desfazer" on a memory the Jarbas saved on its own (Front 3), and the toast leaving afterwards. Absent: no toast. */
  undoAuto?(proposalId: number, skill?: string): Promise<unknown>;
  dismissAutoSaved?(proposalId: number): void;
  /** Answers a Claude permission card (`answer_permission_card`): the decision only, never a rule's text. */
  answerPermission?(requestId: string, decision: AnswerDecision): Promise<unknown>;
  /** Answers a "leave it always allowed?" offer (`answer_rule_suggestion`). */
  answerSuggestion?(id: string, accept: boolean): Promise<unknown>;
  /** "Nova sessão" and the Menu's items: asks the dialogs layer to open a dialog. */
  openDialog(kind: DialogKind): void;
  /** The user acknowledged the paired-client alert. */
  dismissPairedAlert?(): void;
  /** A task in the list: centre its frame, or open its card when it has no window on screen. */
  onFocusTask?(taskId: number): void;
  /** Archives, on its own, a task in progress without activity for 14 days (no question). */
  archiveTask?(taskId: number): Promise<unknown>;
  /** "Desfazer" of that archiving. */
  unarchiveTask?(taskId: number): Promise<unknown>;
  /** Wall clock (injectable for tests). */
  clock?: () => number;
  /** Only trusted (browser-generated) events can confirm; default true. Tests set false (jsdom events are untrusted). */
  trustedOnly?: boolean;
  /** Plan 3B: the mic indicator's mute (voice_set). The indicator itself opens the "Voz" dialog. */
  voice?: VoiceActions;
  /** Plan 3E: "Modo sistema" (mode_set system), the last item of the Menu; absent → no item. */
  onModeSystem?(): void;
  /** "Sair do Jarbas" (app_quit), in the Menu's Sistema group; absent → no item. */
  onQuit?(): void;
  /** Menu → Capacidades → "Mapa ao vivo"; absent → no item. */
  onOpenMap?(): void;
  /** "Recolher para a ilha" (the whole app, not this panel); absent → no item. */
  onCollapse?(): void;
  /** For the hub's Mundo (watched only while open) and Rotinas. */
  api?: JarbasApi;
}

/** `confirm` for the island over the request channel. */
export const brainConfirm =
  (rpc: Rpc) =>
  (requestId: string, approve: boolean): Promise<unknown> =>
    rpc.request({ type: 'brain_confirm', requestId, approve });

/** Known daemon answers in PT-BR; anything else is shown as-is (already plain text). */
const KNOWN_ERRORS: [RegExp, string][] = [[/unknown or expired brain request/i, 'pedido expirou ou já foi respondido']];
export function errText(e: unknown): string {
  const msg = errMsg(e);
  for (const [re, pt] of KNOWN_ERRORS) if (re.test(msg)) return pt;
  return msg;
}

/**
 * Notification island (Dynamic-Island style) at the top centre. Compact: counters, an amber pulse when something
 * needs the user, minimized windows, and ＋ (Nova sessão) and ☰ (Menu), which never move: the island has one width.
 * Hover or keyboard focus expands it below that row: Jarbas requests, Claude's permission notices, the session list.
 * Every text is React text from the sanitized store.
 */
/** Shown while a `paired_client` alert is pending (the daemon's own OS notification says the same). */
export const PAIRED_ALERT_TEXT = 'Um cliente foi pareado com o Jarbas agora. Se não foi você, feche o Jarbas e reinicie.';

export function Island({ state, minimized, onFocusSession, confirm, cancelWait, resolveProposal, undoAuto, dismissAutoSaved, answerPermission, answerSuggestion, openDialog, dismissPairedAlert, onFocusTask, archiveTask, unarchiveTask, clock = Date.now, trustedOnly = true, voice, onModeSystem, onQuit, onOpenMap, onCollapse, api }: IslandProps) {
  // The clock only ticks while something time-dependent is shown (countdowns, feedback that has to go away; pending
  // proposals included: a card must stop being actionable at its expiry, then go away after the feedback).
  const now = useNow(
    (n) =>
      state.approvals.length > 0 ||
      state.resolutions.some((r) => n - r.at < 60_000) ||
      proposalsTimed(state.proposals, state.proposalResolutions, n) ||
      permissionsTimed(state.permissionCards, state.permissionResolutions, n, 60_000),
    clock,
    (n) => proposalsNextTick(state.proposals, n),
  );
  const [hover, setHover] = useState(false);
  const [focusIn, setFocusIn] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [inflight, setInflight] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const root = useRef<HTMLDivElement>(null);
  const pointerFocus = useRef(false);

  const sessions = useMemo(() => selectWorkerSessions(state), [state.sessions]); // eslint-disable-line react-hooks/exhaustive-deps
  const counts = useMemo(() => countSessions(sessions), [sessions]);
  // Tasks: the counts and the stale suggestions read the wall clock at render (they change on the scale of days: no
  // ticking of their own; useNow above already re-renders every second while a Jarbas request, which can make a task
  // wait until it expires, is live).
  const wall = clock();
  const tcounts = taskCounts(state, wall);
  const openList = useMemo(() => openTasks(state.tasks), [state.tasks]);
  const autonomy = state.autonomy;
  // A task in progress without activity for 14 days is archived on its own, once per task per run (the daemon checks the
  // 14 days again); a non-blocking notice says so and offers "Desfazer". Nothing is asked.
  const stale = staleTasks(state.tasks, wall);
  const tried = useRef<Set<number>>(new Set());
  const [autoArchived, setAutoArchived] = useState<readonly { id: number; title: string; days: number }[]>([]);
  const staleKey = stale.map((t) => t.id).join(',');
  useEffect(() => {
    if (!archiveTask) return;
    for (const t of staleTasks(state.tasks, clock())) {
      if (tried.current.has(t.id)) continue;
      tried.current.add(t.id);
      const days = Math.floor((clock() - t.lastActivityAt) / DAY_MS);
      archiveTask(t.id).then(
        () => setAutoArchived((xs) => [...xs, { id: t.id, title: t.title, days }]),
        () => undefined, // not archived: it stays listed, nothing to undo
      );
    }
  }, [staleKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const unarchiving = useIdActions(
    async (taskId: number) => {
      await unarchiveTask?.(taskId);
      setAutoArchived((xs) => xs.filter((x) => x.id !== taskId));
    },
    autoArchived.map((x) => x.id),
    errText,
  );
  const undoArchiveClick = (taskId: number) => (e: MouseEvent<HTMLButtonElement>) => {
    if (!isRealClick(e, trustedOnly) || !unarchiveTask || unarchiving.inflight.has(taskId)) return;
    unarchiving.run(taskId);
  };
  // bumped when "Ver" lifts the island over a dialog: the cards just moved under the pointer, so they re-arm
  const [liftEpoch, setLiftEpoch] = useState(0);
  const items = approvalItems(state.approvals, state.resolutions, now);
  const pitems = proposalItems(state.proposals, state.proposalResolutions, now);
  const permItems = permissionItems(state.permissionCards, state.permissionResolutions, now);
  // Any change of ids/phases may move the cards: they re-arm their confirm buttons on it.
  const layoutEpoch = [
    ...items.map((i) => `${i.request.id}:${i.phase}`),
    ...pitems.map((i) => `m${i.proposal.id}:${i.phase}`),
    ...permItems.map((i) => `p${i.card.id}:${i.phase}`),
    ...state.ruleSuggestions.map((s) => `g${s.id}`),
    `lift${liftEpoch}`,
  ].join('|');
  const [announce, setAnnounce] = useState('');
  const phases = useRef(new Map<string, string>());

  // Forget in-flight/error state of Jarbas requests no longer listed (resolved, expired, dropped by a re-list); the
  // proposals' own are kept by useProposalDecisions.
  useEffect(() => {
    const live = new Set(items.map((i) => i.request.id));
    setInflight((s) => ([...s].every((id) => live.has(id)) ? s : new Set([...s].filter((id) => live.has(id)))));
    setErrors((e) => (Object.keys(e).every((id) => live.has(id)) ? e : Object.fromEntries(Object.entries(e).filter(([id]) => live.has(id)))));
    // Screen readers: announce new requests and every resolution/expiry (polite live region, present while collapsed).
    const said: string[] = [];
    const next = new Map<string, string>();
    for (const it of items) {
      next.set(it.request.id, it.phase);
      if (phases.current.get(it.request.id) === it.phase) continue;
      const what = ACTION_LABEL[it.request.action] ?? it.request.action;
      said.push(it.phase === 'pending' ? `Jarbas pede confirmação${it.request.risk ? (it.request.risk.kind === 'conexao' ? ' (só pelo clique)' : ' (destrutivo)') : it.request.reviewOnly ? ' (só pelo clique)' : ''}: ${what}` : `Pedido do Jarbas ${OUTCOME_LABEL[it.phase]}: ${what}`);
    }
    for (const it of pitems) {
      const key = `memory:${it.proposal.id}`;
      next.set(key, it.phase);
      if (phases.current.get(key) === it.phase) continue;
      said.push(it.phase === 'pending' ? `Jarbas propõe a memória #${it.proposal.id}` : `Proposta de memória #${it.proposal.id}: ${OUTCOME_TEXT[it.phase]}`);
    }
    phases.current = next;
    if (said.length > 0) setAnnounce(said.join('. '));
  }, [layoutEpoch]); // eslint-disable-line react-hooks/exhaustive-deps
  const attention = needsAttention(state, now);
  const minimizedIds = useMemo(() => new Set(minimized.map((m) => m.id)), [minimized]);

  useEffect(() => () => clearTimeout(leaveTimer.current), []);

  // A pending Jarbas request opens the island by itself (its card holds the only button that confirms a destructive
  // one); Esc still closes it, until a new request arrives.
  // (a Claude permission card the same: the island must not hide it behind a hover)
  const pendingIds = [...items.filter((i) => i.phase === 'pending').map((i) => i.request.id), ...permItems.filter((i) => i.phase === 'pending').map((i) => `p:${i.card.id}`)].join('|');
  const seenPending = useRef('');
  useEffect(() => {
    const fresh = pendingIds.split('|').some((id) => id !== '' && !seenPending.current.split('|').includes(id));
    const cleared = pendingIds === '' && seenPending.current !== '';
    seenPending.current = pendingIds;
    if (fresh || cleared) setDismissed(false);
  }, [pendingIds]);
  // "Ver" in a dialog's banner: the waiting card must be on screen, even if Esc had closed the island
  useEffect(() => {
    const show = () => {
      setDismissed(false);
      setLiftEpoch((n) => n + 1);
    };
    window.addEventListener(SHOW_PENDING_EVENT, show);
    return () => window.removeEventListener(SHOW_PENDING_EVENT, show);
  }, []);
  const expanded = (hover || focusIn || pendingIds !== '') && !dismissed;
  // open only because something waits for an answer (nobody is pointing at it): just the cards, so it stays short
  const cardsOnly = expanded && !hover && !focusIn;
  // while a card waits, the conversation panel starts below the island (dock.css reads this)
  useEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => document.documentElement.style.setProperty('--j-island-bottom', `${el.offsetTop + el.offsetHeight}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const menu = useQuickMenu();
  const closeMenu = menu.close;
  // a collapsed island never comes back with the menu open
  useEffect(() => {
    if (!expanded) closeMenu();
  }, [expanded, closeMenu]);
  // The island kept open under a modal (onBlur below) — any aria-modal: the store's dialogs, the pairing, a drop
  // confirmation. It lets go once the focus is neither back here nor in a modal (that modal closed and gave the focus
  // to the page, or none at all); checked on every focus move and on a short tick, since a removed dialog moves the
  // focus to the body without any event.
  const [heldBy, setHeldBy] = useState<Element | null>(null);
  useEffect(() => {
    if (!heldBy) return;
    const settle = () => {
      const a = document.activeElement;
      if (a && root.current?.contains(a)) return setHeldBy(null); // back home: the focus keeps it open as usual
      if (a?.closest('[aria-modal="true"]')) return; // still in a dialog (this one or one it opened)
      setHeldBy(null);
      setFocusIn(false);
      setDismissed(false);
    };
    document.addEventListener('focusin', settle);
    const tick = setInterval(settle, 250);
    return () => {
      document.removeEventListener('focusin', settle);
      clearInterval(tick);
    };
  }, [heldBy]);
  const voiceMissing =micView(state.voice)?.unavailable === true;
  const groups = useMemo(
    () =>
      menuGroups(
        openDialog,
        onModeSystem ? { key: 'mode', icon: 'mode', label: 'Modo sistema', title: 'Dock no topo, aura e uma janela por sessão', onSelect: onModeSystem } : undefined,
        voiceMissing ? { voice: VOICE_BADGE } : {},
        onQuit ? quitItem(onQuit) : undefined,
        onOpenMap ? mapItem(onOpenMap) : undefined,
        onCollapse ? collapseItem(onCollapse) : undefined,
      ),
    [openDialog, onModeSystem, onQuit, onOpenMap, onCollapse, voiceMissing],
  );
  // the Menu's global shortcut opens the island and the Menu at once
  const showMenu = menu.show;
  const [tab, setTab] = useHubTab('jarbas.canvas.tab', 'sessoes');
  const orb = useOrbView(state);
  const muted = state.voice?.muted === true;
  const tone = islandTone({ attention, voice: orb.state === 'idle' && state.voice?.phase === 'thinking' ? 'thinking' : orb.state, waiting: counts.waiting, muted });
  const still = useSavedEffects3d() === 'desligado';
  const hidden = useHidden();
  const reduced = useReducedMotion();
  useIdleMotion(root, !still && !hidden && !reduced && tone !== 'muted', CANVAS_TURN_MS);
  const minute = useMinute(clock);
  const openMenuNow = useCallback(() => {
    setDismissed(false);
    setFocusIn(true);
    showMenu(null);
  }, [showMenu]);
  useOpenMenuEvent(openMenuNow);

  const track = useCallback((key: string, act: () => Promise<unknown>) => {
    setInflight((s) => (s.has(key) ? s : new Set(s).add(key)));
    setErrors((e) => {
      if (!(key in e)) return e;
      const { [key]: _, ...rest } = e;
      return rest;
    });
    const done = () =>
      setInflight((s) => {
        if (!s.has(key)) return s;
        const n = new Set(s);
        n.delete(key);
        return n;
      });
    // On success the button stays disabled: the daemon's push removes the card with feedback.
    act().then(
      () => undefined,
      (e: unknown) => {
        done();
        setErrors((x) => ({ ...x, [key]: errText(e) }));
      },
    );
  }, []);
  const decide = useCallback((requestId: string, approve: boolean) => track(requestId, () => confirm(requestId, approve)), [track, confirm]);
  const proposalDecisions = useProposalDecisions(resolveProposal, pitems);

  // the asks a card already covers are not repeated as "responda na janela"
  const asks = visibleAsks(state.claudeAsks, state.permissionCards);
  const titleOf = (id: string | undefined) => (id ? state.sessions[id]?.title : undefined);
  const folderOf = (id: string | undefined) => (id ? state.sessions[id]?.projectRoot : undefined);
  const presetOf = (id: string) => state.sessions[id]?.preset;

  return (
    <div
      ref={root}
      data-ui="island"
      data-tone={tone}
      data-still={still ? '' : undefined}
      data-hidden={hidden ? '' : undefined}
      className={`ji-island ip-kit ip-glass${expanded ? ' is-expanded' : ''}${attention ? ' has-attention' : ''}`}
      onMouseEnter={() => {
        clearTimeout(leaveTimer.current);
        setHover(true);
      }}
      onMouseLeave={() => {
        clearTimeout(leaveTimer.current);
        leaveTimer.current = setTimeout(() => {
          setHover(false);
          // closed with Esc while a request was pending: it stays closed until a new request arrives
          if (seenPending.current === '') setDismissed(false);
        }, COLLAPSE_DELAY_MS);
      }}
      // Focus expands only when it comes from the keyboard: after a click inside, the pointer alone decides (so the
      // island still collapses when the mouse leaves, even though the clicked button keeps the focus).
      onPointerDown={() => {
        pointerFocus.current = true;
        // focus (if any) follows within this same dispatch; a press on non-focusable text must not swallow a later Tab
        setTimeout(() => {
          pointerFocus.current = false;
        }, 0);
      }}
      onFocus={() => {
        if (pointerFocus.current) pointerFocus.current = false;
        else setFocusIn(true);
      }}
      onBlur={(e) => {
        const to = e.relatedTarget as Element | null;
        // a dialog the island opened (Menu → item from the keyboard) takes the focus: the island stays open under it,
        // so closing the dialog gives the focus back to the Menu button instead of the page
        const modal = to?.closest?.('[aria-modal="true"]');
        if (modal) {
          if (focusIn) setHeldBy(modal);
          return;
        }
        if (!root.current?.contains(to)) {
          setFocusIn(false);
          if (seenPending.current === '') setDismissed(false);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && expanded) {
          e.stopPropagation();
          setDismissed(true);
        }
      }}
    >
      <div className="ji-sr" role="status" aria-live="polite">
        {announce}
      </div>
      <div className="ji-compact">
        <div className="ji-status">
          <span className="ip-core ji-reactor" aria-hidden="true">
            <ArcReactor size={24} />
          </span>
          <span className="ip-clock">{clockLabel(new Date(minute)).time}</span>
          <button
            type="button"
            className="ji-pill"
            aria-expanded={expanded}
            aria-label={`Sessões: ${counts.running} rodando, ${counts.waiting} aguardando, ${counts.idle} ociosa${attention ? '. Há algo pedindo sua atenção' : ''}`}
            title="Mostrar ou esconder as sessões"
            onClick={() => setDismissed((d) => !d && expanded)}
          >
            {attention && <span className="ji-attn" aria-hidden="true" />}
            <CountsText counts={counts} />
          </button>
          {tcounts.open > 0 && (
            <button
              type="button"
              className={`ji-taskpill${tcounts.waiting > 0 ? ' is-waiting' : ''}`}
              aria-label={`Tarefas: ${tcounts.open} ${tcounts.open === 1 ? 'aberta' : 'abertas'}, ${tcounts.waiting} aguardando você`}
              onClick={() => openDialog('tasks')}
            >
              {`● ${tcounts.open} ${tcounts.open === 1 ? 'tarefa' : 'tarefas'} · ${tcounts.waiting} aguardando`}
            </button>
          )}
          {autonomy && <AutonomyStatusChip autonomy={autonomy} onOpen={() => openDialog('autonomy')} />}
          {state.voice && (
            <MicIndicator
              voice={state.voice}
              onToggleMute={(muted) => voice?.set({ muted })}
              onOpen={() => openDialog('voice')}
              {...(runningRoutineName(state.routines) !== undefined ? { routine: runningRoutineName(state.routines) } : {})}
            />
          )}
          <CameraIndicator
            vision={state.vision}
            onOpen={() => {
              requestCameraTab();
              openDialog('voice');
            }}
          />
          {minimized.map((m) => (
            <button key={m.id} type="button" className="ji-mini" title="Restaurar a janela" aria-label={`Restaurar ${m.title}`} onClick={() => onFocusSession(m.id)}>
              <span className={`ji-dot tone-${statusBadge(m.status ?? 'running').tone}`} aria-hidden="true" />
              <span aria-hidden="true">⤢</span>
              <span className="ji-mini-name">{m.title}</span>
            </button>
          ))}
        </div>
        <div className="ji-tools">
          <button type="button" className="ji-action ji-tool" aria-label="Nova sessão" title="Nova sessão (Ctrl+N)" onClick={() => openDialog('new_session')}>
            ＋
          </button>
          {/* a press on ☰ of a closed island opens it first: a closed island never shows the menu */}
          <div
            className="jq-anchor"
            onClickCapture={() => {
              if (expanded) return;
              setDismissed(false);
              setFocusIn(true);
            }}
          >
            <MenuButton menu={menu} className="ji-action ji-tool ji-menu-btn" />
            <MenuPopover menu={menu} groups={groups} className="ji-menu" fit />
          </div>
        </div>
      </div>

      {/* outside the panel: the wait shows without opening the island */}
      <BridgeWaitStatus waits={state.bridgeWaits} {...(cancelWait ? { onCancel: cancelWait } : {})} clock={clock} />

      {expanded && (
        <div className="ji-panel">
          {state.pairedAlert !== undefined && (
            <section className="ji-paired" role="alert" aria-label="Aviso de pareamento">
              <span className="ji-paired-text">
                {PAIRED_ALERT_TEXT} ({new Date(state.pairedAlert).toLocaleTimeString('pt-BR')})
              </span>
              <button type="button" className="ji-action" onClick={() => dismissPairedAlert?.()}>
                Entendi
              </button>
            </section>
          )}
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
            suggestions={state.ruleSuggestions}
            titleOf={titleOf}
            folderOf={folderOf}
            presetOf={presetOf}
            now={now}
            clock={clock}
            layoutEpoch={layoutEpoch}
            trustedOnly={trustedOnly}
            answerCard={answerPermission}
            answerSuggestion={answerSuggestion}
          />
          {undoAuto && dismissAutoSaved && <AutoSavedToasts items={state.autoSaved} onUndo={undoAuto} onDone={dismissAutoSaved} clock={clock} trustedOnly={trustedOnly} />}
          {pitems.length > 0 && (
            <section className="ji-proposals" aria-label="Propostas de memória">
              {pitems.map((it) => {
                const key = `memory:${it.proposal.id}`;
                return (
                  <ProposalCard
                    key={key}
                    proposal={it.proposal}
                    phase={it.phase}
                    clock={clock}
                    busy={proposalDecisions.inflight.has(it.proposal.id)}
                    error={proposalDecisions.errors[it.proposal.id]}
                    onDecide={(approve) => proposalDecisions.decide(it.proposal.id, approve)}
                    layoutEpoch={layoutEpoch}
                    trustedOnly={trustedOnly}
                  />
                );
              })}
            </section>
          )}
          {asks.length > 0 && (
            <section className="ji-asks" aria-label="Avisos do Claude">
              {asks.map((a) => (
                <button key={a.requestId} type="button" className="ji-ask" onClick={() => onFocusSession(a.sessionId)}>
                  <span className="ji-ask-head">{titleOf(a.sessionId) ?? a.sessionId.slice(0, 8)} · claude</span>
                  <span>
                    Pediu permissão para <b>{a.tool}</b> —{' '}
                    {minimizedIds.has(a.sessionId) ? 'a janela está minimizada: clique aqui para abrir e responder.' : 'responda na janela.'}
                  </span>
                </button>
              ))}
            </section>
          )}
          {autoArchived.length > 0 && (
            <section className="ji-stale" aria-label="Tarefas arquivadas sozinhas" aria-live="polite">
              {autoArchived.map((t) => (
                <div key={t.id} className="ji-stale-row">
                  <span>
                    Arquivei “{t.title}” (parada há {t.days} dias)
                  </span>
                  <button
                    type="button"
                    className="ji-action"
                    aria-label={`Desfazer: ${t.title}`}
                    disabled={!unarchiveTask || unarchiving.inflight.has(t.id)}
                    onClick={undoArchiveClick(t.id)}
                  >
                    Desfazer
                  </button>
                  <button type="button" className="ji-action" aria-label={`Fechar aviso: ${t.title}`} onClick={() => setAutoArchived((xs) => xs.filter((x) => x.id !== t.id))}>
                    ok
                  </button>
                  {unarchiving.errors[t.id] && <span className="ji-error">Falhou: {unarchiving.errors[t.id]}</span>}
                </div>
              ))}
            </section>
          )}
          {!cardsOnly && (
            <DeskHub
              state={state}
              tab={tab}
              onTab={setTab}
              tone={tone}
              now={minute}
              counts={counts}
              api={api}
              hidden={hidden}
              trustedOnly={trustedOnly}
              clock={clock}
              controls={
                <>
                  <HubButton icon="voice" label={muted ? 'Ativar mic' : 'Silenciar'} pressed={muted} disabled={!state.voice?.enabled} onClick={() => voice?.set({ muted: !muted })} />
                  <HubButton label="Tarefas" onClick={() => openDialog('tasks')} />
                  <HubButton label="Painel" onClick={() => openDialog('hud')} />
                  {onCollapse && <HubButton label="Recolher" onClick={onCollapse} />}
                </>
              }
              sessions={
                <section aria-label="Sessões">
                  <SessionList sessions={sessions} minimized={minimizedIds} onFocusSession={onFocusSession} />
                </section>
              }
              tasks={
                openList.length > 0 ? (
                  <section aria-label="Tarefas">
                    <TaskList tasks={openList} state={state} now={wall} onOpen={(id) => onFocusTask?.(id)} />
                  </section>
                ) : (
                  <p className="ip-empty">Nenhuma tarefa ativa</p>
                )
              }
            />
          )}
        </div>
      )}
      <span className="ip-glint" aria-hidden="true" />
    </div>
  );
}
