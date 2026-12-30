import type { AnswerDecision } from '@jarbas/protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DialogKind, DialogTab } from '../../../shared/ipc';
import { BridgeWaitAnnouncer, BridgeWaitRows } from '../../bridge-wait/BridgeWaitStatus';
import { ApprovalCard } from '../../island/ApprovalCard';
import { PAIRED_ALERT_TEXT, errText } from '../../island/Island';
import { approvalItems, countSessions, needsAttention, permissionItems, permissionsTimed, visibleAsks } from '../../island/model';
import { PermissionSection } from '../../island/PermissionCardView';
import { useNow } from '../../island/useNow';
import { proposalItems, proposalsNextTick, proposalsTimed } from '../../memory/model';
import { AutoSavedToasts } from '../../memory/AutoSavedToasts';
import { ProposalCard } from '../../memory/ProposalCard';
import { useProposalDecisions } from '../../memory/useProposalDecisions';
import { runningRoutineName } from '../../routines/model';
import { selectWorkerSessions } from '../../state/selectors';
import type { UiState } from '../../state/types';
import { taskCounts, taskCountsLabel } from '../../tasks/model';
import type { VoiceActions } from '../../voice/actions';
import { CameraIndicator } from '../../voice/CameraIndicator';
import { MicIndicator } from '../../voice/MicIndicator';
import { Icon } from '../../ui/Icon';
import { collapseItem, MenuButton, MenuPopover, menuGroups, quitItem, useQuickMenu, VOICE_BADGE } from '../../quick-menu/QuickMenu';
import { useOpenMenuEvent } from '../../quick-menu/open-menu';
import { micView } from '../../voice/model';
import { OrbMini, OrbPanel, useOrbView } from '../../orb/OrbDock';
import { PcBar, type PcBarState } from '../../dock/PcBar';
import { AutonomyStatusChip, CountsText } from '../../island/CountsText';
import { CONN_LABEL, type ConnInfo } from '../page-host';
import { DeskHub, HubButton } from '../../hud-kit/DeskHub';
import { useHidden, useHubTab, useMinute } from '../../hud-kit/Hub';
import { useIdleMotion } from '../../hud-kit/useIdleMotion';
import { useSavedEffects3d } from '../../orb/effects3d';
import { useReducedMotion } from '../../orb/hooks';
import type { JarbasApi } from '../../../shared/ipc';
import { clockLabel } from '../hud/model';
import { SessionsView, TasksView } from '../island/HubViews';
import { islandTone } from '../island/model';
import '../../island/island.css';
import '../../appearance/appearance.css';
import './dock-bar.css';

export interface DockBarProps {
  state: UiState;
  conn: ConnInfo;
  confirm(requestId: string, approve: boolean): Promise<unknown>;
  /** "Cancelar" on a bridge wait (`bridge_cancel`). */
  cancelWait?(id: string): Promise<unknown>;
  resolveProposal(id: number, approve: boolean): Promise<unknown>;
  /** "Desfazer" on a memory the Jarbas saved on its own (Front 3), and the toast leaving afterwards. Absent: no toast. */
  undoAuto?(proposalId: number, skill?: string): Promise<unknown>;
  dismissAutoSaved?(proposalId: number): void;
  answerPermission?(requestId: string, decision: AnswerDecision): Promise<unknown>;
  answerSuggestion?(id: string, accept: boolean): Promise<unknown>;
  /** Asks main to open a dialog in the dialogs window (dialog_open: the kind only). */
  openDialog(kind: DialogKind, tab?: DialogTab): void;
  /** Asks main to bring a session's window to the front (session_focus). */
  focusSession(id: string): void;
  dismissPairedAlert(): void;
  /** "Canvas" (the Menu's last item): back to the canvas mode (mode_set). */
  onCanvasMode(): void;
  /** "Recolher para a ilha": the bar's button and the Menu's item; absent → neither. */
  onCollapse?(): void;
  /** "Sair do Jarbas" (app_quit), in the Menu's Sistema group; absent → no item. */
  onQuit?(): void;
  /** "Tentar novamente" after the supervisor gave up (conn error): daemon:retry. */
  onRetry(): void;
  voice?: VoiceActions;
  /** The "Computador" bar's state (pc_state) and its sends (pc_decision / pc_stop). */
  pc?: PcBarState;
  onPcDecision?(id: string, click: boolean): void;
  onPcStop?(): void;
  clock?: () => number;
  trustedOnly?: boolean;
  /** For the hub's Mundo (watched only while open) and Rotinas. */
  api?: JarbasApi;
}

/**
 * The system mode's dock (spec §2): a thin bar — grip, counters, task pill, autonomy, mic, "Nova sessão" and the
 * "Menu" (the island's grouped quick actions, with "Canvas" last) — with the menu, when open, and the island's cards
 * (Jarbas requests, memory proposals, Claude's notices, the paired alert) dropping below it. Every text is React text
 * from the sanitized store. The window's size follows the content (DockApp measures and sends dock_resize).
 */
export function DockBar({ state, conn, confirm, cancelWait, resolveProposal, undoAuto, dismissAutoSaved, answerPermission, answerSuggestion, openDialog, focusSession, dismissPairedAlert, onCanvasMode, onCollapse, onQuit, onRetry, voice, pc, onPcDecision, onPcStop, clock = Date.now, trustedOnly = true, api }: DockBarProps) {
  const now = useNow(
    (n) =>
      state.approvals.length > 0 ||
      state.resolutions.some((r) => n - r.at < 60_000) ||
      proposalsTimed(state.proposals, state.proposalResolutions, n) ||
      permissionsTimed(state.permissionCards, state.permissionResolutions, n, 60_000),
    clock,
    (n) => proposalsNextTick(state.proposals, n),
  );
  const sessions = useMemo(() => selectWorkerSessions(state), [state.sessions]); // eslint-disable-line react-hooks/exhaustive-deps
  const counts = useMemo(() => countSessions(sessions), [sessions]);
  const wall = clock();
  const tcounts = taskCounts(state, wall);
  const autonomy = state.autonomy;
  const items = approvalItems(state.approvals, state.resolutions, now);
  const pitems = proposalItems(state.proposals, state.proposalResolutions, now);
  const permItems = permissionItems(state.permissionCards, state.permissionResolutions, now);
  const layoutEpoch = [
    ...items.map((i) => `${i.request.id}:${i.phase}`),
    ...pitems.map((i) => `m${i.proposal.id}:${i.phase}`),
    ...permItems.map((i) => `p${i.card.id}:${i.phase}`),
    ...state.ruleSuggestions.map((s) => `g${s.id}`),
  ].join('|');
  const shownAsks = visibleAsks(state.claudeAsks, state.permissionCards);
  const attention = needsAttention(state, now);
  const [inflight, setInflight] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  useEffect(() => {
    const live = new Set(items.map((i) => i.request.id));
    setInflight((s) => ([...s].every((id) => live.has(id)) ? s : new Set([...s].filter((id) => live.has(id)))));
    setErrors((e) => (Object.keys(e).every((id) => live.has(id)) ? e : Object.fromEntries(Object.entries(e).filter(([id]) => live.has(id)))));
  }, [layoutEpoch]); // eslint-disable-line react-hooks/exhaustive-deps
  const decide = useCallback(
    (requestId: string, approve: boolean) => {
      setInflight((s) => (s.has(requestId) ? s : new Set(s).add(requestId)));
      setErrors((e) => {
        if (!(requestId in e)) return e;
        const { [requestId]: _, ...rest } = e;
        return rest;
      });
      // On success the button stays disabled: the daemon's push removes the card with feedback.
      confirm(requestId, approve).then(
        () => undefined,
        (e: unknown) => {
          if (!mounted.current) return;
          setInflight((s) => {
            if (!s.has(requestId)) return s;
            const n = new Set(s);
            n.delete(requestId);
            return n;
          });
          setErrors((x) => ({ ...x, [requestId]: errText(e) }));
        },
      );
    },
    [confirm],
  );
  const proposalDecisions = useProposalDecisions(resolveProposal, pitems);
  const titleOf = (id: string | undefined) => (id ? state.sessions[id]?.title : undefined);
  const folderOf = (id: string | undefined) => (id ? state.sessions[id]?.projectRoot : undefined);
  const connected = conn.state === 'open';
  /** The counts pill brings a session to the front: the first one waiting for the user, else the first one. */
  const pillTarget = sessions.find((s) => s.askingUser || s.status === 'waiting_user') ?? sessions[0];
  const routine = runningRoutineName(state.routines);
  const menu = useQuickMenu();
  const orb = useOrbView(state);
  const voiceMissing = micView(state.voice)?.unavailable === true;
  const groups = useMemo(
    () => menuGroups(openDialog, { key: 'mode', icon: 'mode', label: 'Canvas', title: 'Voltar ao modo canvas', onSelect: onCanvasMode }, voiceMissing ? { voice: VOICE_BADGE } : {}, onQuit ? quitItem(onQuit) : undefined, undefined, onCollapse ? collapseItem(onCollapse) : undefined),
    [openDialog, onCanvasMode, onCollapse, onQuit, voiceMissing],
  );
  // the Menu's global shortcut
  const showMenu = menu.show;
  useOpenMenuEvent(useCallback(() => showMenu('first'), [showMenu]));
  // the cards below an open menu get only the room the menu leaves (--jk-menu-h; dock-bar.css)
  const rootRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const area = root.querySelector<HTMLElement>('.jk-menu-area');
    root.style.setProperty('--jk-menu-h', `${area ? area.offsetHeight : 0}px`);
  }, [menu.open]);

  // the quick panel: opened and closed only by a click (or Esc), so nothing moves on hover
  const [hubOpen, setHubOpen] = useState(false);
  const [tab, setTab] = useHubTab('jarbas.dock.tab', 'sessoes');
  // a card waits for an answer: it takes the panel's place
  const cardsFirst = state.pairedAlert !== undefined || items.length > 0 || pitems.length > 0 || permItems.length > 0;
  const muted = state.voice?.muted === true;
  const tone = islandTone({ attention, voice: orb.state === 'idle' && state.voice?.phase === 'thinking' ? 'thinking' : orb.state, waiting: counts.waiting, muted });
  const still = useSavedEffects3d() === 'desligado';
  const hidden = useHidden();
  const reduced = useReducedMotion();
  useIdleMotion(rootRef, !still && !hidden && !reduced && tone !== 'muted');
  const minute = useMinute(clock);
  const time = clockLabel(new Date(minute)).time;

  return (
    <div
      ref={rootRef}
      className={`jk-root ip-kit${attention ? ' has-attention' : ''}`}
      data-ui="dock-bar"
      data-tone={tone}
      data-still={still ? '' : undefined}
      data-hidden={hidden ? '' : undefined}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && hubOpen) setHubOpen(false);
      }}
    >
      <BridgeWaitAnnouncer waits={state.bridgeWaits} />
      <div className="jk-bar ip-glass">
        <div className="jx-grip" title="Arrastar o dock" aria-hidden="true" />
        <OrbMini view={orb} onOpen={onCanvasMode} />
        <button
          type="button"
          className="jk-clock ip-clock"
          aria-label={`${time}. ${hubOpen ? 'Fechar' : 'Abrir'} o painel rápido`}
          aria-expanded={hubOpen && !cardsFirst && !menu.open}
          aria-disabled={cardsFirst || undefined}
          title={cardsFirst ? 'Há um pedido esperando resposta' : 'Painel rápido'}
          onClick={() => {
            if (!cardsFirst) setHubOpen((o) => !o);
          }}
        >
          {time}
        </button>
        {connected ? (
          <button
            type="button"
            className="jk-pill"
            aria-label={`Sessões: ${counts.running} rodando, ${counts.waiting} aguardando, ${counts.idle} ociosa${attention ? '. Há algo pedindo sua atenção' : ''}`}
            aria-disabled={pillTarget === undefined || undefined}
            title={pillTarget ? 'Trazer a sessão para a frente' : undefined}
            onClick={() => {
              if (pillTarget) focusSession(pillTarget.id);
            }}
          >
            {attention && <span className="jk-attn" aria-hidden="true" />}
            <CountsText counts={counts} />
          </button>
        ) : (
          <span className="jk-conn" role="status">
            <span className="jk-conn-dot" data-state={conn.state} aria-hidden="true" />
            <span>{CONN_LABEL[conn.state]}</span>
            {conn.detail && <span className="jk-conn-detail">{conn.detail}</span>}
            {conn.state === 'error' && (
              <button type="button" className="jk-action" onClick={onRetry}>
                Tentar novamente
              </button>
            )}
          </span>
        )}
        {tcounts.open > 0 && (
          <button
            type="button"
            className={`ji-taskpill${tcounts.waiting > 0 ? ' is-waiting' : ''}`}
            aria-label={`Tarefas: ${tcounts.open} ${tcounts.open === 1 ? 'aberta' : 'abertas'}, ${tcounts.waiting} aguardando você`}
            onClick={() => openDialog('tasks')}
          >
            {taskCountsLabel(tcounts)}
          </button>
        )}
        {autonomy && <AutonomyStatusChip autonomy={autonomy} onOpen={() => openDialog('autonomy')} />}
        {state.voice && <MicIndicator voice={state.voice} onToggleMute={(muted) => voice?.set({ muted })} onOpen={() => openDialog('voice')} {...(routine !== undefined ? { routine } : {})} />}
        <CameraIndicator vision={state.vision} onOpen={() => openDialog('voice', 'camera')} />
        <button type="button" className="jk-action jk-primary" aria-label="Nova sessão" title="Nova sessão" onClick={() => openDialog('new_session')}>
          <span aria-hidden="true">＋ </span>Nova sessão
        </button>
        {onCollapse && (
          <button type="button" className="jk-action" aria-label="Recolher para a ilha" title="Recolher para a ilha (Ctrl+Alt+J)" onClick={onCollapse}>
            <Icon name="island" />
          </button>
        )}
        <MenuButton menu={menu} className="jk-action jk-menu-btn" />
      </div>
      {pc && <PcBar pc={pc} onDecision={(id, click) => onPcDecision?.(id, click)} onStop={() => onPcStop?.()} />}
      <BridgeWaitRows waits={state.bridgeWaits} {...(cancelWait ? { onCancel: cancelWait } : {})} clock={clock} />
      <OrbPanel view={orb} onOpen={onCanvasMode} />
      {hubOpen && !cardsFirst && !menu.open && (
        <div className="jk-hub ip-glass">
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
                <HubButton label="Canvas" onClick={onCanvasMode} />
                <HubButton label="Painel" onClick={() => openDialog('hud')} />
                {onCollapse && <HubButton label="Recolher" onClick={onCollapse} />}
              </>
            }
            sessions={<SessionsView sessions={Object.values(state.sessions)} now={minute} onFocus={focusSession} />}
            tasks={<TasksView tasks={state.tasks} onOpen={() => openDialog('tasks')} />}
          />
        </div>
      )}
      {menu.open && (
        <div className="jk-menu-area">
          <MenuPopover menu={menu} groups={groups} className="jk-menu" />
        </div>
      )}
      {(state.pairedAlert !== undefined || items.length > 0 || pitems.length > 0 || permItems.length > 0 || state.ruleSuggestions.length > 0 || shownAsks.length > 0 || (undoAuto && dismissAutoSaved && state.autoSaved.length > 0)) && (
        <div className="jk-cards">
          {state.pairedAlert !== undefined && (
            <section className="ji-paired" role="alert" aria-label="Aviso de pareamento">
              <span className="ji-paired-text">
                {PAIRED_ALERT_TEXT} ({new Date(state.pairedAlert).toLocaleTimeString('pt-BR')})
              </span>
              <button type="button" className="ji-action" onClick={dismissPairedAlert}>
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
            titleOf={(id) => titleOf(id)}
            folderOf={(id) => folderOf(id)}
            presetOf={(id) => state.sessions[id]?.preset}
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
              {pitems.map((it) => (
                <ProposalCard
                  key={`memory:${it.proposal.id}`}
                  proposal={it.proposal}
                  phase={it.phase}
                  clock={clock}
                  busy={proposalDecisions.inflight.has(it.proposal.id)}
                  error={proposalDecisions.errors[it.proposal.id]}
                  onDecide={(approve) => proposalDecisions.decide(it.proposal.id, approve)}
                  layoutEpoch={layoutEpoch}
                  trustedOnly={trustedOnly}
                />
              ))}
            </section>
          )}
          {shownAsks.length > 0 && (
            <section className="ji-asks" aria-label="Avisos do Claude">
              {shownAsks.map((a) => (
                <button key={a.requestId} type="button" className="ji-ask" onClick={() => focusSession(a.sessionId)}>
                  <span className="ji-ask-head">{titleOf(a.sessionId) ?? a.sessionId.slice(0, 8)} · claude</span>
                  <span>
                    Pediu permissão para <b>{a.tool}</b> — responda na janela.
                  </span>
                </button>
              ))}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
