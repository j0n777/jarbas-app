import { sanitize, sanitizeBlock } from '@jarbas/client';
import { ROUTINE_BRAIN_SAY_MAX, ROUTINE_NAME_MAX, ROUTINE_PHRASE_MAX, ROUTINE_SPEAK_MAX, VOICE_TEXT_MAX } from '@jarbas/protocol';
import { isBrainConfigFailure } from '../dock/model';
import { toolLabel } from './tool-labels';
import type {
  BackupState,
  BridgeWait,
  BrainRequest,
  ConversationInfo,
  ConversationMessage,
  Memory,
  MemoryList,
  MemoryProposal,
  MessagePage,
  PermissionCard,
  Project,
  ProposalOp,
  ReflectionRecord,
  RoutinesState,
  SessionInfo,
  SkillProposal,
  SkillView,
  StoredEvent,
  Task,
  VoiceState,
} from '@jarbas/protocol';
import {
  type ConversationItem,
  MAX_AUTO_SAVED,
  MAX_BRIDGE_WAITS,
  MAX_GIT_PROPOSALS,
  MAX_REFLECTIONS,
  MAX_APPROVALS,
  MAX_CLAUDE_ASKS,
  MAX_CONVERSATION,
  MAX_PERMISSION_CARDS,
  MAX_RULE_SUGGESTIONS,
  MAX_PROPOSAL_RESOLUTIONS,
  MAX_PROPOSALS,
  MAX_RESOLUTIONS,
  MAX_TASKS,
  RESOLUTION_KEEP_MS,
  MAX_SEQ_TRACKED,
  type HistoryState,
  type SessionView,
  type UiAction,
  type UiEffect,
  type UiState,
} from './types';

export const initialState: UiState = {
  conn: 'starting',
  everOpen: false,
  sessions: {},
  approvals: [],
  resolutions: [],
  claudeAsks: [],
  permissionCards: [],
  permissionResolutions: [],
  ruleSuggestions: [],
  conversation: [],
  caption: { status: 'idle' },
  projects: [],
  lastSeq: {},
  nextItemId: 1,
  syncError: false,
  listed: false,
  history: { loaded: false, hasMore: false },
  memories: [],
  memoryUsage: { chars: 0, maxChars: 20000, count: 0, maxCount: 100 },
  proposals: [],
  proposalResolutions: [],
  tasks: [],
  tasksLoaded: false,
  reflections: [],
  skillProposals: [],
  skills: [],
  autoSaved: [],
  gitProposals: {},
  bridgeWaits: [],
  bridgeEnded: [],
};

const TERMINAL = new Set(['done', 'error', 'stopped']);
const CAPTION_MAX = 500;
const NO_EFFECTS: UiEffect[] = [];

function cleanSession(info: SessionInfo, prev?: SessionView): SessionView {
  return {
    ...info,
    preset: sanitize(info.preset, 64),
    projectRoot: sanitize(info.projectRoot, 1024),
    title: sanitize(info.title, 200),
    ...(info.worktree ? { worktree: { path: sanitize(info.worktree.path, 1024), branch: sanitize(info.worktree.branch, 200) } } : {}),
    // The initial prompt is never displayed; do not keep it in UI state.
    initialPrompt: undefined,
    askingUser: info.status === 'waiting_user',
    lastOutputAt: prev?.lastOutputAt,
    lastError: prev?.lastError,
  };
}

/** The summary is the exact text being approved: control characters go, line structure stays (shown line by line). */
function cleanRequest(r: BrainRequest): BrainRequest {
  // Tabs become a visible marker here (approval text only; the shared sanitizeBlock keeps turning them into spaces).
  const summary = sanitizeBlock(r.summary.replace(/\t/g, '⇥'));
  // the objective is the brain's text: one sanitized line, capped; an empty one is dropped
  const objetivo = r.objetivo === undefined ? '' : sanitize(r.objetivo, 160);
  // the long text goes through the same cleaning as the summary: plain text, line breaks kept, tabs visible
  const body = r.body === undefined ? undefined : sanitizeBlock(r.body.replace(/\t/g, '⇥'));
  const withObjective = { ...r, summary, ...(body !== undefined ? { body } : {}), ...(objetivo !== '' ? { objetivo } : { objetivo: undefined }) };
  if (!r.risk) return withObjective;
  const does = r.risk.does === undefined ? '' : sanitize(r.risk.does, 200);
  const may = r.risk.may === undefined ? '' : sanitize(r.risk.may, 200);
  return {
    ...withObjective,
    risk: {
      ...r.risk,
      reasons: r.risk.reasons.map((x) => sanitize(x, 200)),
      ...(does !== '' ? { does } : { does: undefined }),
      ...(may !== '' ? { may } : { may: undefined }),
    },
  };
}

/**
 * A permission card: the session's `summary` is the exact thing being approved, so it is NOT stripped here: the card
 * shows every control/invisible character as <U+XXXX> (visibleCommand) instead of hiding it. The title and the
 * classifier's sentences are one sanitized line each.
 */
function cleanCard(c: PermissionCard): PermissionCard {
  const title = c.title === undefined ? '' : sanitize(c.title, 200);
  const { title: _t, risk, learn, ...rest } = c;
  const clean: PermissionCard = { ...rest, tool: sanitize(c.tool, 128) };
  if (title !== '') clean.title = title;
  if (risk) {
    const does = risk.does === undefined ? '' : sanitize(risk.does, 200);
    const may = risk.may === undefined ? '' : sanitize(risk.may, 200);
    clean.risk = { ...risk, reasons: risk.reasons.map((x) => sanitize(x, 200)), ...(does !== '' ? { does } : { does: undefined }), ...(may !== '' ? { may } : { may: undefined }) };
  }
  if (learn) {
    clean.learn = {
      exact: { ...learn.exact, label: sanitize(learn.exact.label, 200) },
      ...(learn.prefix ? { prefix: { ...learn.prefix, label: sanitize(learn.prefix.label, 200) } } : {}),
    };
  }
  return clean;
}

function cleanProject(p: Project): Project {
  return { ...p, displayRoot: sanitize(p.displayRoot, 1024), name: sanitize(p.name, 200) };
}

/** Display caps of the live transcript (heard / partial) and of the voice's own texts (Plan 3B). */
const VOICE_LIVE_MAX = 500;
const VOICE_DETAIL_MAX = 500;

/**
 * The voice as the UI keeps it: every text main reports is sanitized and capped here (the preload already validated the
 * shape). `detail` is kept for reference only: the UI shows fixed PT-BR labels of codes and states, never this text.
 */
function cleanVoice(v: VoiceState): VoiceState {
  const { heard, partial, partialText, detail, ...rest } = v;
  const h = heard === undefined ? undefined : sanitize(heard, VOICE_LIVE_MAX);
  const p = partial === undefined ? undefined : sanitize(partial, VOICE_LIVE_MAX);
  const pt = partialText === undefined ? undefined : sanitize(partialText, VOICE_LIVE_MAX);
  const d = detail === undefined ? undefined : sanitize(detail, VOICE_DETAIL_MAX);
  return {
    ...rest,
    ...(h ? { heard: h } : {}),
    ...(p ? { partial: p } : {}),
    ...(pt ? { partialText: pt } : {}),
    ...(d ? { detail: d } : {}),
    items: v.items.map((i) => ({ ...i, label: sanitize(i.label, 120) })),
    devices: {
      inputs: v.devices.inputs.map((d) => ({ ...d, label: sanitize(d.label, 200) })),
      outputs: v.devices.outputs.map((d) => ({ ...d, label: sanitize(d.label, 200) })),
    },
  };
}

/** Plan 3R: the routines' texts are the user's own, but they still go through the one sanitizer before React sees them. */
function cleanRoutines(s: RoutinesState): RoutinesState {
  return {
    routines: s.routines.map((r) => ({
      ...r,
      name: sanitize(r.name, ROUTINE_NAME_MAX),
      trigger: r.trigger.kind === 'phrase' ? { ...r.trigger, text: sanitize(r.trigger.text, ROUTINE_PHRASE_MAX) } : r.trigger,
      actions: r.actions.map((a) => (a.kind === 'speak' ? { ...a, text: sanitize(a.text, ROUTINE_SPEAK_MAX) } : a.kind === 'brain_say' ? { ...a, text: sanitize(a.text, ROUTINE_BRAIN_SAY_MAX) } : a)),
    })),
    ...(s.running !== undefined ? { running: s.running } : {}),
  };
}

/** Plan 3S-1: the folders the user picked (and the app version read from a backup) go through the one sanitizer before React sees them. */
function cleanBackup(s: BackupState): BackupState {
  const folder = (f: string | undefined) => (f === undefined ? {} : { folder: sanitize(f, 1024) });
  return {
    ...s,
    auto: { ...s.auto, ...folder(s.auto.folder) },
    ...(s.lastBackup ? { lastBackup: { ...s.lastBackup, ...folder(s.lastBackup.folder) } } : {}),
    ...(s.pending ? { pending: { ...s.pending, ...folder(s.pending.folder), appVersion: sanitize(s.pending.appVersion, 64) } } : {}),
  };
}

/**
 * Item 0: the guided first run (first-run.json, main's) opens by itself, once per page, only while main says `pending`,
 * with the connection open and no other dialog. Evaluated on `first_run_state`, on the connection opening and when a
 * dialog closes (main's state is sent at page load, usually before the daemon connection opens). The reducer only opens
 * the dialog; finishing or skipping it is a click inside, which main saves. The voice assistant no longer opens by
 * itself: the tutorial offers it at its last step (and Menu → Voz e autonomia → Voz → Configurar… still opens it).
 */
function promptFirstRun(state: UiState): UiState {
  if (state.firstRunPrompted || state.firstRun !== 'pending' || state.conn !== 'open' || state.dialog) return state;
  return { ...state, firstRunPrompted: true, dialog: { kind: 'first_run' } };
}

/** The spoken line (origin voice) a voice_utterance_result refers to, if it is shown. */
const voiceLineIndex = (state: UiState, ref: string): number => state.conversation.findIndex((i) => i.kind === 'user' && i.origin === 'voice' && i.ref === ref);

function addItem(
  state: UiState,
  kind: ConversationItem['kind'],
  text: string,
  at: number,
  extra: { partial?: boolean; ref?: string; origin?: 'voice' } = {},
): UiState {
  const item = { id: state.nextItemId, kind, text, at, ...extra } as ConversationItem;
  const conversation = [...state.conversation, item];
  if (conversation.length > MAX_CONVERSATION) conversation.splice(0, conversation.length - MAX_CONVERSATION);
  return { ...state, conversation, nextItemId: state.nextItemId + 1 };
}

/** Inserts `item` at `index` (default: the end), keeping the newest MAX_CONVERSATION items. */
function insertItem(state: UiState, item: ConversationItem, index = state.conversation.length): UiState {
  const conversation = state.conversation.slice();
  conversation.splice(index, 0, item);
  if (conversation.length > MAX_CONVERSATION) conversation.splice(0, conversation.length - MAX_CONVERSATION);
  return { ...state, conversation, nextItemId: Math.max(state.nextItemId, item.id + 1) };
}

function messageItem(m: ConversationMessage, id: number): ConversationItem {
  const text = sanitizeBlock(m.text);
  return m.role === 'user'
    ? { id, kind: 'user', text, at: m.ts, messageId: m.id, conversationId: m.conversationId }
    : { id, kind: 'jarbas', text, at: m.ts, messageId: m.id, conversationId: m.conversationId };
}

function dividerItem(c: ConversationInfo, id: number): ConversationItem {
  return { id, kind: 'divider', text: c.summary ? sanitizeBlock(c.summary) : '', at: c.endedAt ?? c.startedAt, conversationId: c.id, reason: c.endReason };
}

/** Stored messages as items, with a divider after each conversation that ended (its summary). */
function pageItems(page: MessagePage, firstId: number, nextConversationId?: string): ConversationItem[] {
  const info = new Map(page.conversations.map((c) => [c.id, c]));
  const items: ConversationItem[] = [];
  let id = firstId;
  page.messages.forEach((m, i) => {
    items.push(messageItem(m, id++));
    const next = page.messages[i + 1]?.conversationId ?? nextConversationId;
    const c = info.get(m.conversationId);
    if (c && c.endedAt !== null && next !== m.conversationId) items.push(dividerItem(c, id++));
  });
  return items;
}

const persistedId = (i: ConversationItem): number | undefined => (i.kind === 'user' || i.kind === 'jarbas' ? i.messageId : undefined);

/** A line the dock recorded optimistically whose stored message is still due (never for a failed or local one). */
const awaitingStored = (i: ConversationItem): boolean => i.kind === 'user' && i.messageId === undefined && !i.failed && !i.local;

function historyOf(page: MessagePage): HistoryState {
  return {
    loaded: true,
    hasMore: page.hasMore,
    ...(page.messages[0] ? { oldestId: page.messages[0].id } : {}),
    ...(page.current ? { currentConversationId: page.current.id } : {}),
  };
}

/**
 * A stored message (conversation_update): it confirms the oldest unconfirmed optimistic user line (never a failed or
 * locally answered one), or the newest unconfirmed final Jarbas bubble; the stored (redacted) text wins. Otherwise
 * (another client, a missed push) it is appended. A known id is ignored.
 */
function reconcileMessage(state: UiState, m: ConversationMessage): UiState {
  if (state.conversation.some((i) => persistedId(i) === m.id)) return state;
  const history = { ...state.history, currentConversationId: m.conversationId };
  const idx =
    m.role === 'user'
      ? state.conversation.findIndex(awaitingStored)
      : state.conversation.findLastIndex((i) => i.kind === 'jarbas' && !i.partial && i.messageId === undefined);
  if (idx < 0) return { ...insertItem(state, messageItem(m, state.nextItemId)), history };
  const conversation = state.conversation.slice();
  const prev = conversation[idx] as Extract<ConversationItem, { kind: 'user' | 'jarbas' }>;
  conversation[idx] = { ...prev, text: sanitizeBlock(m.text), messageId: m.id, conversationId: m.conversationId };
  return { ...state, conversation, history };
}

/**
 * A rotation closed a conversation. The daemon pushes it before storing the line that triggered it (and after the
 * closing turn's own status lines), so the divider goes above the oldest optimistic line still waiting for its stored
 * message after the last stored item or divider (that line opens the new conversation); transient items in between
 * (status notices, tool notes, partial bubbles) do not move it. With no such line it goes at the end.
 */
function addDivider(state: UiState, closed: ConversationInfo): UiState {
  const items = state.conversation;
  let anchor = items.length - 1;
  while (anchor >= 0 && persistedId(items[anchor]!) === undefined && items[anchor]!.kind !== 'divider') anchor--;
  const waiting = items.findIndex((i, k) => k > anchor && awaitingStored(i));
  const index = waiting < 0 ? items.length : waiting;
  const next = insertItem(state, dividerItem(closed, state.nextItemId), index);
  const { currentConversationId: _closed, ...history } = next.history;
  return { ...next, history };
}

const cleanMemory = (m: Memory): Memory => ({ ...m, text: sanitize(m.text, 200) });

/** The memory list as the UI keeps it: only the active ones, sanitized, plus the usage. */
const withMemories = (state: UiState, list: MemoryList): UiState => ({
  ...state,
  memories: list.memories.filter((m) => m.status === 'ativa').map(cleanMemory),
  memoryUsage: list.usage,
});

function cleanOp(op: ProposalOp): ProposalOp {
  switch (op.tipo) {
    case 'adicionar':
      return { ...op, texto: sanitize(op.texto, 200) };
    case 'substituir':
      return { ...op, texto: sanitize(op.texto, 200), anterior: { ...op.anterior, texto: sanitize(op.anterior.texto, 200) } };
    case 'remover':
      return { ...op, anterior: { ...op.anterior, texto: sanitize(op.anterior.texto, 200) } };
  }
}

const cleanProposal = (p: MemoryProposal): MemoryProposal => ({ ...p, reason: sanitize(p.reason, 200), operations: p.operations.map(cleanOp) });

/** A reflection as the UI keeps it: a model wrote the title and summary after reading untrusted text. */
const cleanReflection = (r: ReflectionRecord): ReflectionRecord => ({
  ...r,
  code: r.code === null ? null : sanitize(r.code, 40),
  title: r.title === null ? null : sanitize(r.title, 100),
  summary: r.summary === null ? null : sanitize(r.summary, 600),
  notePath: r.notePath === null ? null : sanitize(r.notePath, 300),
});
const cleanSkillView = (v: SkillView): SkillView => ({ ...v, descricao: sanitize(v.descricao, 1000), fonte: v.fonte === null ? null : { ...v.fonte, rotulo: sanitize(v.fonte.rotulo, 200) } });
const cleanSkill = (p: SkillProposal): SkillProposal => ({
  ...p,
  name: sanitize(p.name, 40),
  description: sanitize(p.description, 200),
  body: sanitizeBlock(p.body).slice(0, 4000),
  reason: sanitize(p.reason, 200),
});
/** Newest first by id; one entry per id (an update replaces it). */
const mergeReflections = (list: readonly ReflectionRecord[], r: ReflectionRecord): ReflectionRecord[] =>
  [cleanReflection(r), ...list.filter((x) => x.id !== r.id)].sort((a, b) => b.id - a.id).slice(0, MAX_REFLECTIONS);

const cardField = (s: string) => sanitizeBlock(s).slice(0, 400);
/** Task text as the UI keeps it (titles, summaries, branches and cards come from the brain or sessions: untrusted). */
export function cleanTask(t: Task): Task {
  return {
    ...t,
    title: sanitize(t.title, 120),
    summary: sanitize(t.summary, 200),
    branch: t.branch === null ? null : sanitize(t.branch, 200) || null,
    card:
      t.card === null
        ? null
        : { objetivo: cardField(t.card.objetivo), decisoes: cardField(t.card.decisoes), progresso: cardField(t.card.progresso), proximos_passos: cardField(t.card.proximos_passos) },
  };
}
const byActivity = (a: Task, b: Task) => b.lastActivityAt - a.lastActivityAt || b.id - a.id;
const withoutTask = (tasks: readonly Task[], id: number): Task[] => tasks.filter((t) => t.id !== id);
/**
 * `kept` (already clean) plus `incoming` from the daemon: archived ones leave the state (the Tarefas dialog lists them on
 * demand), the rest is sanitized; most recent activity first, bounded. The one place the task list is shaped.
 */
const mergeTasks = (kept: readonly Task[], incoming: readonly Task[]): Task[] =>
  [...kept, ...incoming.filter((t) => t.archivedAt === null).map(cleanTask)].sort(byActivity).slice(0, MAX_TASKS);

function withSession(state: UiState, sessionId: string, patch: (s: SessionView) => SessionView): UiState {
  const s = state.sessions[sessionId];
  if (!s) return state;
  return { ...state, sessions: { ...state.sessions, [sessionId]: patch(s) } };
}

function trackSeq(state: UiState, sessionId: string, seq: number): UiState {
  // delete-then-set keeps insertion order = recency, so eviction below drops the least recently used session.
  const lastSeq = { ...state.lastSeq };
  delete lastSeq[sessionId];
  lastSeq[sessionId] = seq;
  const ids = Object.keys(lastSeq);
  if (ids.length > MAX_SEQ_TRACKED) for (const id of ids.slice(0, ids.length - MAX_SEQ_TRACKED)) delete lastSeq[id];
  return { ...state, lastSeq };
}

function dropAsks(state: UiState, sessionId: string): UiState {
  return state.claudeAsks.some((a) => a.sessionId === sessionId)
    ? { ...state, claudeAsks: state.claudeAsks.filter((a) => a.sessionId !== sessionId) }
    : state;
}

function reduceEvent(state: UiState, stored: StoredEvent): UiState {
  const ev = stored.event;
  // Output goes straight to the terminal subscription, never into React state.
  if (ev.type === 'output') return state;
  if ((state.lastSeq[stored.sessionId] ?? 0) >= stored.seq) return state;
  const next = trackSeq(state, stored.sessionId, stored.seq);
  switch (ev.type) {
    case 'permission_request': {
      if (next.claudeAsks.some((a) => a.requestId === ev.request.id)) return next;
      const asks = [...next.claudeAsks, { requestId: ev.request.id, sessionId: stored.sessionId, tool: sanitize(ev.request.tool, 128), at: stored.ts }];
      if (asks.length > MAX_CLAUDE_ASKS) asks.splice(0, asks.length - MAX_CLAUDE_ASKS);
      return { ...next, claudeAsks: asks };
    }
    case 'permission_resolved':
      return { ...next, claudeAsks: next.claudeAsks.filter((a) => a.requestId !== ev.requestId) };
    case 'status': {
      const updated = withSession(next, stored.sessionId, (s) => ({ ...s, status: ev.status, askingUser: ev.status === 'waiting_user' }));
      return TERMINAL.has(ev.status) ? dropAsks(updated, stored.sessionId) : updated;
    }
    case 'error':
      return withSession(next, stored.sessionId, (s) => ({ ...s, lastError: sanitize(ev.message, 500) }));
    case 'done':
      return dropAsks(next, stored.sessionId);
    default:
      return next;
  }
}

/** Pure reducer plus the requests the host should send as a consequence (re-list after the connection opens). */
export function reduceWithEffects(state: UiState, action: UiAction): { state: UiState; effects: UiEffect[] } {
  if (action.type === 'ui:at') return step(state, action.action, action.at);
  return step(state, action, 0);
}

const RELIST: UiEffect[] = [
  { type: 'list_sessions' },
  { type: 'list_projects' },
  { type: 'list_brain_requests' },
  { type: 'list_permission_cards' },
  { type: 'health' },
  { type: 'list_messages' },
  { type: 'list_memories' },
  { type: 'list_memory_proposals' },
  { type: 'list_tasks' },
  { type: 'get_autonomy' },
  { type: 'get_vault_settings' },
  { type: 'vault_status' },
  { type: 'list_reflections' },
  { type: 'list_skill_proposals' },
  { type: 'list_skills' },
  { type: 'bridge_waits' },
];

/** The target is a profile id from another program: one sanitized line. */
const cleanWait = (w: BridgeWait): BridgeWait => (w.target === undefined ? w : { ...w, target: sanitize(w.target, 80) });

/** A wait ended (final state or local expiry): it leaves the list and its id is remembered. */
function endWait(state: UiState, id: string): UiState {
  return {
    ...state,
    bridgeWaits: state.bridgeWaits.some((w) => w.id === id) ? state.bridgeWaits.filter((w) => w.id !== id) : state.bridgeWaits,
    bridgeEnded: state.bridgeEnded.includes(id) ? state.bridgeEnded : [...state.bridgeEnded, id].slice(-MAX_BRIDGE_WAITS),
  };
}

function step(state: UiState, action: UiAction, at: number): { state: UiState; effects: UiEffect[] } {
  switch (action.type) {
    case 'ui:at':
      return step(state, action.action, action.at);
    case 'ui:close_session': {
      // the session's stored commit-message proposal goes with it (even when the state no longer holds the session)
      const { [action.sessionId]: _proposal, ...proposals } = state.gitProposals;
      state = action.sessionId in state.gitProposals ? { ...state, gitProposals: proposals } : state;
      if (!(action.sessionId in state.sessions)) return { state, effects: NO_EFFECTS };
      const sessions = { ...state.sessions };
      delete sessions[action.sessionId];
      return { state: dropAsks({ ...state, sessions }, action.sessionId), effects: NO_EFFECTS };
    }
    case 'ui:open_dialog':
      return {
        state: {
          ...state,
          // a manual open (Menu → Sistema → Ajuda e tutorial (Primeiros passos)) counts as the first-run prompt (closing it must not auto-reopen it)
          ...(action.kind === 'first_run' ? { firstRunPrompted: true } : {}),
          dialog: {
            kind: action.kind,
            ...(action.projectRoot !== undefined ? { projectRoot: action.projectRoot } : {}),
            ...(action.taskId !== undefined ? { taskId: action.taskId } : {}),
            ...(action.connectionId !== undefined ? { connectionId: action.connectionId } : {}),
            ...(action.externalRef !== undefined ? { externalRef: action.externalRef } : {}),
          },
        },
        effects: NO_EFFECTS,
      };
    case 'ui:close_dialog':
      // a first-run prompt that waited behind another dialog opens now (its own close never reopens it)
      return { state: state.dialog ? promptFirstRun({ ...state, dialog: undefined }) : state, effects: NO_EFFECTS };
    case 'ui:sync_error':
      return { state: state.syncError === action.error ? state : { ...state, syncError: action.error }, effects: NO_EFFECTS };
    case 'ui:dismiss_paired_alert': {
      if (state.pairedAlert === undefined) return { state, effects: NO_EFFECTS };
      const { pairedAlert: _gone, ...rest } = state;
      return { state: rest, effects: NO_EFFECTS };
    }
    case 'ui:seq_reset':
      return { state: { ...state, lastSeq: {} }, effects: NO_EFFECTS };
    case 'conn': {
      const opened = action.state === 'open' && state.conn !== 'open';
      const next = { ...state, conn: action.state, everOpen: state.everOpen || action.state === 'open', syncError: opened ? false : state.syncError };
      // the first_run_state usually arrives before the daemon connection opens (and is not re-sent): check it now
      // the daemon is gone: no wait can be trusted any more (`bridge_waits` lists the live ones again on reconnect)
      if (action.state !== 'open' && (next.bridgeWaits.length > 0 || next.bridgeEnded.length > 0)) Object.assign(next, { bridgeWaits: [], bridgeEnded: [] });
      return { state: opened ? promptFirstRun(next) : next, effects: opened ? RELIST : NO_EFFECTS };
    }
    case 'push': {
      const msg = action.msg;
      switch (msg.type) {
        case 'event':
          return { state: reduceEvent(state, msg.stored), effects: NO_EFFECTS };
        case 'session_update': {
          const prev = state.sessions[msg.session.id];
          const next: UiState = { ...state, sessions: { ...state.sessions, [msg.session.id]: cleanSession(msg.session, prev) } };
          return { state: TERMINAL.has(msg.session.status) ? dropAsks(next, msg.session.id) : next, effects: NO_EFFECTS };
        }
        case 'brain_message': {
          // the silence marker answering a spoken turn: nothing is shown (the daemon did not store it either)
          if (msg.silent === true) return { state, effects: NO_EFFECTS };
          // a sentence of a block still being written, sent only so the voice can start: the whole block follows and is shown then
          if (msg.streamed === true) return { state, effects: NO_EFFECTS };
          const text = sanitizeBlock(msg.text);
          // final:false is a whole intermediate block (not a delta): a partial Jarbas bubble, never a tool note (its
          // text is the brain's, so it could look like anything). final:true is the answer, sent once.
          if (!msg.final) return { state: addItem(state, 'jarbas', text, at, { partial: true }), effects: NO_EFFECTS };
          const next = addItem(state, 'jarbas', text, at);
          return { state: { ...next, caption: { ...next.caption, jarbas: sanitize(text, CAPTION_MAX), last: 'jarbas' } }, effects: NO_EFFECTS };
        }
        case 'bridge_wait': {
          const w = msg.wait;
          if (w.state !== 'waiting') return { state: endWait(state, w.id), effects: NO_EFFECTS };
          if (state.bridgeEnded.includes(w.id) || state.bridgeWaits.some((x) => x.id === w.id)) return { state, effects: NO_EFFECTS };
          return { state: { ...state, bridgeWaits: [...state.bridgeWaits, cleanWait(w)].slice(-MAX_BRIDGE_WAITS) }, effects: NO_EFFECTS };
        }
        case 'brain_tool':
          return { state: addItem(state, 'tool-note', toolLabel(msg.name), at), effects: NO_EFFECTS };
        case 'brain_status': {
          const detail = msg.detail === undefined ? undefined : sanitize(msg.detail, CAPTION_MAX) || undefined;
          // Errors always go into the history (the panel adds the hint); other statuses only when they carry a notice.
          let next = state;
          if (msg.status === 'error') next = addItem(state, 'error', msg.detail === undefined ? '' : sanitizeBlock(msg.detail), at);
          else if (detail !== undefined) next = addItem(state, 'system', sanitizeBlock(msg.detail!), at);
          const { detail: _old, ...rest } = next.caption;
          if (msg.status === 'thinking' && next.sendBlock !== undefined) {
            const { sendBlock: _block, ...noBlock } = next;
            next = noBlock;
          }
          return { state: { ...next, caption: { ...rest, status: msg.status, ...(detail !== undefined ? { detail } : {}) } }, effects: NO_EFFECTS };
        }
        case 'brain_request': {
          if (state.approvals.some((r) => r.id === msg.request.id)) return { state, effects: NO_EFFECTS };
          // Drop expired ones first so a burst of stale requests cannot evict live ones.
          const approvals = [...(at > 0 ? state.approvals.filter((r) => r.expiresAt > at) : state.approvals), cleanRequest(msg.request)];
          if (approvals.length > MAX_APPROVALS) approvals.splice(0, approvals.length - MAX_APPROVALS);
          return { state: { ...state, approvals }, effects: NO_EFFECTS };
        }
        case 'permission_card': {
          if (state.permissionCards.some((c) => c.id === msg.card.id)) return { state, effects: NO_EFFECTS };
          const permissionCards = [...state.permissionCards, cleanCard(msg.card)];
          if (permissionCards.length > MAX_PERMISSION_CARDS) permissionCards.splice(0, permissionCards.length - MAX_PERMISSION_CARDS);
          return { state: { ...state, permissionCards }, effects: NO_EFFECTS };
        }
        case 'permission_card_resolved': {
          const card = state.permissionCards.find((c) => c.id === msg.requestId);
          if (!card) return { state, effects: NO_EFFECTS };
          const permissionResolutions = [
            ...state.permissionResolutions.filter((r) => r.at >= at - RESOLUTION_KEEP_MS && r.requestId !== msg.requestId),
            { requestId: msg.requestId, card, outcome: msg.outcome, at },
          ].slice(-MAX_RESOLUTIONS);
          return { state: { ...state, permissionCards: state.permissionCards.filter((c) => c.id !== msg.requestId), permissionResolutions }, effects: NO_EFFECTS };
        }
        case 'rule_suggestion': {
          if (state.ruleSuggestions.some((s) => s.id === msg.id)) return { state, effects: NO_EFFECTS };
          const ruleSuggestions = [...state.ruleSuggestions, { id: msg.id, projectRoot: msg.projectRoot, count: msg.count, text: sanitize(msg.text, 200) }].slice(-MAX_RULE_SUGGESTIONS);
          return { state: { ...state, ruleSuggestions }, effects: NO_EFFECTS };
        }
        case 'paired_client':
          return { state: { ...state, pairedAlert: msg.at }, effects: NO_EFFECTS };
        case 'brain_request_resolved': {
          const request = state.approvals.find((r) => r.id === msg.requestId);
          if (!request) return { state, effects: NO_EFFECTS };
          const outcome = msg.by === 'timeout' ? 'expired' : msg.approved ? 'approved' : 'rejected';
          const resolutions = [...state.resolutions.filter((r) => r.at >= at - RESOLUTION_KEEP_MS && r.requestId !== msg.requestId), { requestId: msg.requestId, request, outcome, at } as const];
          if (resolutions.length > MAX_RESOLUTIONS) resolutions.splice(0, resolutions.length - MAX_RESOLUTIONS);
          return { state: { ...state, approvals: state.approvals.filter((r) => r.id !== msg.requestId), resolutions }, effects: NO_EFFECTS };
        }
        case 'conversation_update': {
          const ch = msg.change;
          if (ch.kind === 'message') return { state: reconcileMessage(state, ch.message), effects: NO_EFFECTS };
          if (ch.kind === 'rotated') return { state: addDivider(state, ch.closed), effects: NO_EFFECTS };
          // deleted / cleared: the daemon's history is the truth
          return { state, effects: [{ type: 'list_messages' }] };
        }
        case 'memory_update':
          return { state: withMemories(state, msg.list), effects: NO_EFFECTS };
        case 'memory_proposal': {
          if (state.proposals.some((p) => p.id === msg.proposal.id)) return { state, effects: NO_EFFECTS };
          return { state: { ...state, proposals: [...state.proposals, cleanProposal(msg.proposal)].slice(-MAX_PROPOSALS) }, effects: NO_EFFECTS };
        }
        case 'memory_proposal_resolved': {
          const p = state.proposals.find((x) => x.id === msg.id);
          if (!p) return { state, effects: NO_EFFECTS };
          const proposalResolutions = [
            ...state.proposalResolutions.filter((r) => r.at >= at - RESOLUTION_KEEP_MS && r.proposal.id !== msg.id),
            { proposal: p, outcome: msg.status, at },
          ].slice(-MAX_PROPOSAL_RESOLUTIONS);
          return { state: { ...state, proposals: state.proposals.filter((x) => x.id !== msg.id), proposalResolutions }, effects: NO_EFFECTS };
        }
        case 'task_update': {
          const change = msg.change;
          const tasks = change.kind === 'upsert' ? mergeTasks(withoutTask(state.tasks, change.task.id), [change.task]) : withoutTask(state.tasks, change.id);
          return { state: { ...state, tasks }, effects: NO_EFFECTS };
        }
        case 'autonomy_update':
          return { state: { ...state, autonomy: msg.state }, effects: NO_EFFECTS };
        case 'vault_update':
          return { state: { ...state, vaultStatus: msg.status }, effects: NO_EFFECTS };
        case 'reflection_update':
          return { state: { ...state, reflections: mergeReflections(state.reflections, msg.record) }, effects: NO_EFFECTS };
        case 'skill_update':
          // installed, removed, proposals, flags or tampered: the daemon's lists are the truth
          return { state, effects: [{ type: 'list_skills' }, { type: 'list_skill_proposals' }] };
        case 'memory_auto_saved': {
          // the memory went in on its own: the toast offers the undo (texts are the brain's own words: plain text)
          const item = { proposalId: msg.proposalId, texts: msg.texts.map((t) => sanitize(t, 200)), at };
          return { state: { ...state, autoSaved: [...state.autoSaved.filter((a) => a.proposalId !== msg.proposalId), item].slice(-MAX_AUTO_SAVED) }, effects: NO_EFFECTS };
        }
        case 'open_screen':
          // the brain asked to open one of Jarbas's own screens (abrir_tela): it only shows UI. The id was validated against the fixed list by the protocol.
          return {
            state: {
              ...state,
              ...(msg.screen === 'first_run' ? { firstRunPrompted: true } : {}),
              dialog: { kind: msg.screen, ...(msg.connectionId !== undefined ? { connectionId: msg.connectionId } : {}) },
            },
            effects: NO_EFFECTS,
          };
        case 'git_proposal': {
          // the brain's proposed commit message: kept as plain text for that session's Mudanças panel to take; nothing is sent or committed
          const text = sanitizeBlock(msg.message).trim();
          if (text === '') return { state, effects: NO_EFFECTS };
          const { [msg.sessionId]: _old, ...rest } = state.gitProposals;
          const kept = Object.entries({ ...rest, [msg.sessionId]: text }).slice(-MAX_GIT_PROPOSALS);
          return { state: { ...state, gitProposals: Object.fromEntries(kept) }, effects: NO_EFFECTS };
        }
        case 'monitor_notice':
          // Lote G: a monitor routine saw a change (the text came from a page: plain text, capped)
          return { state: addItem(state, 'system', sanitizeBlock(`Monitor ${msg.name}: ${msg.text}`), at), effects: NO_EFFECTS };
        case 'skill_auto_created': {
          // the Jarbas made (or improved) a skill of its own: the toast offers the undo (the name is a validated slug)
          const item = { proposalId: -Math.max(1, Math.floor(at)), texts: [msg.kind === 'melhoria' ? `Atualizei a skill ${sanitize(msg.name, 60)} (uso automático desligado até você religar)` : `Criei a skill ${sanitize(msg.name, 60)}`], skill: msg.name, at };
          return { state: { ...state, autoSaved: [...state.autoSaved, item].slice(-MAX_AUTO_SAVED) }, effects: NO_EFFECTS };
        }
        default:
          return { state, effects: NO_EFFECTS };
      }
    }
    case 'voice_state':
      return { state: { ...state, voice: cleanVoice(action.state) }, effects: NO_EFFECTS };
    case 'first_run_state':
      return { state: promptFirstRun({ ...state, firstRun: action.state.status }), effects: NO_EFFECTS };
    case 'voice_utterance':
      // A final transcript main just sent as brain_say {origin:'voice'}: recorded exactly like a typed line (spec §3),
      // with the typed path's cap; a repeated ref is not recorded twice.
      if (voiceLineIndex(state, action.ref) >= 0) return { state, effects: NO_EFFECTS };
      return step(state, { type: 'ui:user_say', text: action.text.slice(0, VOICE_TEXT_MAX), at, ref: action.ref, origin: 'voice' }, at);
    case 'voice_utterance_result': {
      // Only for a spoken line that is shown; main's raw error text never goes into the history (the line says
      // "não enviado", the dock's caption the fixed label of the code).
      // The line found here is the one updated (by index): never another line that happens to carry the same ref.
      const i = voiceLineIndex(state, action.ref);
      if (i < 0) return { state, effects: NO_EFFECTS };
      const line = state.conversation[i] as Extract<ConversationItem, { kind: 'user' }>;
      const conversation = state.conversation.slice();
      // a spoken line the brain could not take for a CONFIGURATION reason (no key, no model…): no bubble, the one pinned notice
      if (!action.ok && action.error !== undefined && isBrainConfigFailure(action.error)) {
        return { state: { ...state, conversation: state.conversation.filter((_, n) => n !== i), sendBlock: { detail: sanitize(action.error, 300), at } }, effects: NO_EFFECTS };
      }
      if (!action.ok) conversation[i] = { ...line, failed: true };
      // a daemon notice on a delivered line: the line was answered locally (never a stored message)
      else if (action.notice !== undefined) conversation[i] = { ...line, local: true };
      let next: UiState = { ...state, conversation };
      if (action.notice !== undefined) next = addItem(next, 'system', sanitizeBlock(action.notice), at);
      return { state: next, effects: NO_EFFECTS };
    }
    case 'vision_state':
      return { state: { ...state, vision: action.state }, effects: NO_EFFECTS };
    case 'notice':
      return { state: addItem(state, 'system', sanitizeBlock(action.text), at), effects: NO_EFFECTS };
    case 'routines_refused':
      return { state: { ...state, routinesRefused: (state.routinesRefused ?? 0) + 1 }, effects: NO_EFFECTS };
    case 'routines_state':
      return { state: { ...state, routines: cleanRoutines(action.state) }, effects: NO_EFFECTS };
    case 'focus_task':
      // Plan 3R: the canvas brings the task's frame or card to the front (Canvas listens to the channel); no state here
      return { state, effects: NO_EFFECTS };
    case 'backup_state':
      return { state: { ...state, backup: cleanBackup(action.state) }, effects: NO_EFFECTS };
    case 'external_state':
      // counts, flags and a code only: nothing to sanitize
      return { state: { ...state, external: action.state }, effects: NO_EFFECTS };
    case 'ui:user_say': {
      const text = sanitizeBlock(action.text);
      // Resending a typed line that failed replaces its "não enviado" bubble (the dock keeps the draft after a failure,
      // so a resend is the same text): the history never shows the failed copy beside the new one.
      const base =
        action.origin === undefined && state.conversation.some((c) => c.kind === 'user' && c.failed && c.origin === undefined && c.text === text)
          ? { ...state, conversation: state.conversation.filter((c) => !(c.kind === 'user' && c.failed && c.origin === undefined && c.text === text)) }
          : state;
      const next = addItem(base, 'user', text, action.at, {
        ...(action.ref !== undefined ? { ref: action.ref } : {}),
        ...(action.origin !== undefined ? { origin: action.origin } : {}),
      });
      return { state: { ...next, caption: { ...next.caption, user: sanitize(text, CAPTION_MAX), last: 'user' } }, effects: NO_EFFECTS };
    }
    case 'ui:user_say_failed': {
      const i = state.conversation.findIndex((c) => c.kind === 'user' && c.ref === action.ref);
      if (i < 0) return { state, effects: NO_EFFECTS };
      const conversation = state.conversation.slice();
      conversation[i] = { ...(conversation[i] as Extract<ConversationItem, { kind: 'user' }>), failed: true };
      return { state: { ...state, conversation }, effects: NO_EFFECTS };
    }
    case 'ui:user_say_blocked': {
      const conversation = state.conversation.filter((c) => !(c.kind === 'user' && c.ref === action.ref));
      return { state: { ...state, conversation, sendBlock: { detail: sanitize(action.detail, 300), at } }, effects: NO_EFFECTS };
    }
    case 'ui:send_ok': {
      if (state.sendBlock === undefined) return { state, effects: NO_EFFECTS };
      const { sendBlock: _gone, ...rest } = state;
      return { state: rest, effects: NO_EFFECTS };
    }
    case 'ui:output_tick':
      return { state: withSession(state, action.sessionId, (s) => ({ ...s, lastOutputAt: action.at })), effects: NO_EFFECTS };
    case 'ui:bridge_waits_loaded':
      // the daemon's list replaces ours, minus what already ended here (a final push may have crossed the answer)
      return { state: { ...state, bridgeWaits: action.waits.filter((w) => w.state === 'waiting' && !state.bridgeEnded.includes(w.id)).map(cleanWait) }, effects: NO_EFFECTS };
    case 'ui:bridge_wait_expired':
      return { state: endWait(state, action.id), effects: NO_EFFECTS };
    case 'ui:sessions_loaded': {
      const sessions: Record<string, SessionView> = {};
      for (const info of action.sessions) sessions[info.id] = cleanSession(info, state.sessions[info.id]);
      // A re-list is where terminal sessions that are gone from the daemon leave the state (otherwise only an
      // explicit ui:close_session removes them).
      const asks = state.claudeAsks.filter((a) => {
        const s = sessions[a.sessionId];
        return s !== undefined && !TERMINAL.has(s.status);
      });
      // a session that left the daemon's list takes its stored commit-message proposal with it
      const gitProposals = Object.fromEntries(Object.entries(state.gitProposals).filter(([id]) => id in sessions));
      return { state: { ...state, sessions, claudeAsks: asks, gitProposals, listed: true }, effects: NO_EFFECTS };
    }
    case 'ui:projects_loaded':
      return { state: { ...state, projects: action.projects.map(cleanProject) }, effects: NO_EFFECTS };
    case 'ui:brain_requests_loaded':
      return { state: { ...state, approvals: action.requests.slice(-MAX_APPROVALS).map(cleanRequest) }, effects: NO_EFFECTS };
    case 'ui:permission_cards_loaded':
      return { state: { ...state, permissionCards: action.cards.slice(-MAX_PERMISSION_CARDS).map(cleanCard) }, effects: NO_EFFECTS };
    case 'ui:rule_suggestion_done':
      return { state: { ...state, ruleSuggestions: state.ruleSuggestions.filter((s) => s.id !== action.id) }, effects: NO_EFFECTS };
    case 'ui:history_loaded': {
      const items = pageItems(action.page, state.nextItemId);
      return {
        state: { ...state, conversation: items.slice(-MAX_CONVERSATION), nextItemId: state.nextItemId + items.length, history: historyOf(action.page) },
        effects: NO_EFFECTS,
      };
    }
    case 'ui:history_prepended': {
      // Only what is older than the oldest message shown: a stale or out-of-order page (a reload happened meanwhile,
      // or an answer to an older request) brings nothing older and is dropped; an overlapping one is trimmed.
      const shownFrom = state.history.oldestId;
      if (shownFrom === undefined) return { state, effects: NO_EFFECTS };
      const older = action.page.messages.filter((m) => m.id < shownFrom);
      if (older.length === 0) return { state, effects: NO_EFFECTS };
      const first = state.conversation.find((i): i is Extract<ConversationItem, { kind: 'user' | 'jarbas' }> => persistedId(i) !== undefined);
      const items = pageItems({ ...action.page, messages: older }, state.nextItemId, first?.conversationId);
      // A boundary already shown (its divider) is never added twice.
      const shownDividers = new Set(state.conversation.flatMap((i) => (i.kind === 'divider' ? [i.conversationId] : [])));
      const fresh = items.filter((i) => i.kind !== 'divider' || !shownDividers.has(i.conversationId));
      const room = Math.max(0, MAX_CONVERSATION - state.conversation.length);
      const kept = fresh.slice(Math.max(0, fresh.length - room));
      const oldest = older[0]!.id;
      return {
        state: {
          ...state,
          conversation: [...kept, ...state.conversation],
          nextItemId: state.nextItemId + items.length,
          history: { ...state.history, hasMore: action.page.hasMore && kept.length === fresh.length, oldestId: oldest },
        },
        effects: NO_EFFECTS,
      };
    }
    case 'ui:memories_loaded':
      return { state: withMemories(state, action.list), effects: NO_EFFECTS };
    case 'ui:proposals_loaded':
      return { state: { ...state, proposals: action.proposals.slice(-MAX_PROPOSALS).map(cleanProposal) }, effects: NO_EFFECTS };
    case 'ui:notice': {
      const conversation =
        action.ref === undefined
          ? state.conversation
          : state.conversation.map((i) => (i.kind === 'user' && i.ref === action.ref ? { ...i, local: true } : i));
      return { state: addItem({ ...state, conversation }, 'system', sanitizeBlock(action.text), at), effects: NO_EFFECTS };
    }
    case 'ui:tasks_loaded':
      return { state: { ...state, tasks: mergeTasks([], action.tasks), tasksLoaded: true }, effects: NO_EFFECTS };
    case 'ui:autonomy_loaded':
      return { state: { ...state, autonomy: action.state }, effects: NO_EFFECTS };
    case 'ui:vault_settings_loaded':
      return { state: { ...state, vaultSettings: action.settings }, effects: NO_EFFECTS };
    case 'ui:vault_status_loaded':
      return { state: { ...state, vaultStatus: action.status }, effects: NO_EFFECTS };
    case 'ui:reflections_loaded':
      return { state: { ...state, reflections: action.records.map(cleanReflection).sort((a, b) => b.id - a.id).slice(0, MAX_REFLECTIONS) }, effects: NO_EFFECTS };
    case 'ui:skills_loaded':
      return { state: { ...state, skills: action.skills.map(cleanSkillView).slice(0, 200) }, effects: NO_EFFECTS };
    case 'ui:skill_proposals_loaded':
      return { state: { ...state, skillProposals: action.proposals.map(cleanSkill) }, effects: NO_EFFECTS };
    case 'ui:git_proposal_clear': {
      const { [action.sessionId]: _taken, ...rest } = state.gitProposals;
      return { state: { ...state, gitProposals: rest }, effects: NO_EFFECTS };
    }
    case 'ui:auto_saved_dismiss':
      return { state: { ...state, autoSaved: state.autoSaved.filter((a) => a.proposalId !== action.proposalId) }, effects: NO_EFFECTS };
    default:
      // layout, pairing and request responses belong to other owners, not to this store.
      return { state, effects: NO_EFFECTS };
  }
}

export function reduce(state: UiState, action: UiAction): UiState {
  return reduceWithEffects(state, action).state;
}
