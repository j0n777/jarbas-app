import type {
  ExternalRef,
  AutonomyState,
  BridgeWait,
  BackupState,
  BrainRequest,
  BrainStatus,
  ConversationEndReason,
  ExternalState,
  FirstRunStatus,
  Memory,
  MemoryList,
  MemoryProposal,
  MemoryUsage,
  MessagePage,
  PermissionCard,
  Project,
  ReflectionRecord,
  RoutinesState,
  SessionInfo,
  SkillProposal,
  SkillView,
  Task,
  VaultSettings,
  VaultStatus,
  VoiceState,
} from '@jarbas/protocol';
import type { VisionState } from '../../shared/vision-ipc';
import type { ConnState, DialogKind, MainToRenderer } from '../../shared/ipc';

/** A session as the UI shows it: daemon info (text fields sanitized) plus UI flags. */
export interface SessionView extends SessionInfo {
  /** True while the daemon reports `waiting_user`. */
  askingUser: boolean;
  /** Wall-clock ms of the last output seen (throttled; set by `ui:output_tick`, never per byte). */
  lastOutputAt?: number;
  /** Last error message of the session, sanitized. */
  lastError?: string;
}

/** A memory the Jarbas saved on its own, shown for AUTO_UNDO_VISIBLE_MS with an undo button. Texts sanitized. */
export interface AutoSavedView {
  /** The memory proposal's id; for a skill the Jarbas created, a negative key (never sent to the daemon). */
  proposalId: number;
  texts: string[];
  /** Set for a skill the Jarbas created or improved by itself: the toast says so and the undo is the skill's. */
  skill?: string;
  /** Stamped wall-clock ms. */
  at: number;
}
/** The toast stays this long (the daemon lets the undo run for 24 h; the toast is the quick path). */
export const AUTO_UNDO_VISIBLE_MS = 30_000;
export const MAX_AUTO_SAVED = 5;
/** Sessions whose proposed commit message waits for their Mudanças panel; the oldest go first. */
export const MAX_GIT_PROPOSALS = 20;
export const MAX_REFLECTIONS = 100;

export type BrainRequestView = BrainRequest;
export type ProjectView = Project;

/** "Claude is asking for permission in its terminal window" notice. Cleared when the request is resolved. */
export interface ClaudeAsk {
  requestId: string;
  sessionId: string;
  tool: string;
  at: number;
}

/** How a Jarbas confirmation request ended (shown briefly in the island before it disappears). */
export type ApprovalOutcome = 'approved' | 'rejected' | 'expired';
export interface ApprovalResolution {
  requestId: string;
  /** Copy of the request as it was shown (sanitized). */
  request: BrainRequestView;
  outcome: ApprovalOutcome;
  /** Stamped wall-clock ms of the resolution. */
  at: number;
}

/** A permission card as the UI keeps it: the session's texts (title, summary) are UNTRUSTED and shown only as plain text. */
export type PermissionCardView = PermissionCard;
/** How a permission card ended (shown briefly in the island before it disappears). */
export type PermissionOutcome = 'allow' | 'deny' | 'timeout' | 'cancelled';
export interface PermissionResolution {
  requestId: string;
  /** Copy of the card as it was shown. */
  card: PermissionCardView;
  outcome: PermissionOutcome;
  at: number;
}
/** "You approved X three times: leave it always allowed?" (the text is the daemon's, but it holds the command: untrusted). */
export interface RuleSuggestionView {
  id: string;
  projectRoot: string;
  count: number;
  text: string;
}

/** Dialogs opened from the island's/dock's quick actions, Ctrl+N or another dialog (rendered by the dialogs layer). Plan 3E: the enum lives in shared/ipc (the dock asks main for one). */
export type { DialogKind };

export type ConversationItem =
  /**
   * `ref` ties the line to its brain_say (set by the dock); `failed` once that send was rejected; `local` when the
   * daemon answered it itself (typed "confirmo N"); `messageId` once the stored message arrived (conversation_update);
   * `origin: 'voice'` when it was spoken (Plan 3B: a final transcript sent by main's VoiceService).
   */
  | {
      id: number;
      kind: 'user';
      text: string;
      at: number;
      ref?: string;
      failed?: boolean;
      local?: boolean;
      messageId?: number;
      conversationId?: string;
      origin?: 'voice';
    }
  /** `partial`: intermediate text of a turn (brain_message final:false); otherwise the turn's answer. */
  | { id: number; kind: 'jarbas'; text: string; at: number; partial?: boolean; messageId?: number; conversationId?: string }
  /** Only from `brain_tool` (a trustworthy tool name), never from brain text. */
  | { id: number; kind: 'tool-note'; text: string; at: number }
  | { id: number; kind: 'system'; text: string; at: number }
  /** A brain failure (`brain_status error`); `text` is its PT-BR detail (may be empty). The UI adds the hint. */
  | { id: number; kind: 'error'; text: string; at: number }
  /** The end of a conversation (rotation): when, why and its summary (collapsed in the panel; '' = no summary). */
  | { id: number; kind: 'divider'; text: string; at: number; conversationId: string; reason: ConversationEndReason | null };

/** Where the persisted history stands in the panel. */
export interface HistoryState {
  /** A first page arrived (after each (re)connection). */
  loaded: boolean;
  /** Older messages exist before `oldestId`. */
  hasMore: boolean;
  oldestId?: number;
  /** The open conversation ("Apagar esta conversa"). */
  currentConversationId?: string;
}

export type ProposalOutcome = 'aprovada' | 'recusada' | 'expirada';
export interface ProposalResolutionView {
  /** Copy of the proposal as it was shown (sanitized). */
  proposal: MemoryProposal;
  outcome: ProposalOutcome;
  /** Stamped wall-clock ms of the resolution. */
  at: number;
}

/** The dock's caption: last user utterance, last final answer, who spoke last, brain status and its detail. */
export interface Caption {
  user?: string;
  jarbas?: string;
  /** Which of `user` / `jarbas` is the most recent. */
  last?: 'user' | 'jarbas';
  status: BrainStatus;
  /** Detail of the last brain_status (an error text or a notice), single line. */
  detail?: string;
}

export interface UiState {
  conn: ConnState;
  /** True once the connection has been open at least once (a later `open` is a reconnection). */
  everOpen: boolean;
  sessions: Record<string, SessionView>;
  approvals: BrainRequestView[];
  /** Recently resolved requests, for the island's feedback (bounded; old ones dropped). */
  resolutions: ApprovalResolution[];
  /** Dialog requested by a quick action, if any. */
  dialog?: { kind: DialogKind; projectRoot?: string; taskId?: number; /** the Conexões dialog highlights this connection (the brain's abrir_tela) */ connectionId?: string; /** the Sessões externas dialog opens on this session (the session list's click) */ externalRef?: ExternalRef };
  claudeAsks: ClaudeAsk[];
  /** Claude Code permission requests waiting for a click (plan permissoes; daemon pushes + list_permission_cards). */
  permissionCards: PermissionCardView[];
  /** Recently resolved cards, for the island's feedback (bounded). */
  permissionResolutions: PermissionResolution[];
  /** Open "always allow this?" offers, oldest first (bounded). */
  ruleSuggestions: RuleSuggestionView[];
  conversation: ConversationItem[];
  /** One pinned notice at the top of the chat: a send failed for a CONFIGURATION reason (the brain is misconfigured or cannot start). Cleared by a send that works. */
  sendBlock?: { detail: string; at: number };
  caption: Caption;
  projects: ProjectView[];
  /** Highest event seq applied per session (events at or below it are replays and ignored). */
  lastSeq: Record<string, number>;
  nextItemId: number;
  /** True while a (re-)list request failed and is being retried with backoff. */
  syncError: boolean;
  /** True once a full session list arrived (before that, absent sessions may simply not be known yet). */
  listed: boolean;
  /** When the daemon last reported a newly paired client (`paired_client`), until the user dismisses it. */
  pairedAlert?: number;
  history: HistoryState;
  /** Active memories (sanitized). */
  memories: Memory[];
  memoryUsage: MemoryUsage;
  /** Pending memory proposals (sanitized). */
  proposals: MemoryProposal[];
  proposalResolutions: ProposalResolutionView[];
  /** Non-archived tasks (sanitized), most recent activity first. */
  tasks: Task[];
  /** A task list arrived (the canvas arranges windows only for links made after it). */
  tasksLoaded: boolean;
  /** Autonomy levels as the daemon reports them (absent until the first list); shown only, the daemon decides. */
  autonomy?: AutonomyState;
  /** Front 3: the vault's settings and status as the daemon reports them (absent until the first answer); shown only, the daemon decides. */
  vaultSettings?: VaultSettings;
  vaultStatus?: VaultStatus;
  /** Front 3: the reflections, newest first. Titles and summaries come from a model reading untrusted text: sanitized, plain text only. */
  reflections: ReflectionRecord[];
  /** Front 3: the pending skill drafts (the skills front installs them; here they are shown as text and dismissed). */
  skillProposals: SkillProposal[];
  /** Front 4: the installed skills (names and descriptions are text from the user's base, shown as plain text). */
  skills: SkillView[];
  /** Front 3: memories that went in on their own (the "Guardei ... Desfazer" toasts), newest last. */
  autoSaved: AutoSavedView[];
  /** Commit messages the brain proposed (`propor_commit`), by session id: the Mudanças panel of that session fills its box from here, then clears it. Never committed by itself. */
  gitProposals: Readonly<Record<string, string>>;
  /** Bridge waits still open ("Esperando o Hermes…"), oldest first. Ids, codes and a sanitized profile id only. */
  bridgeWaits: BridgeWait[];
  /** Ids already ended on this connection (newest last): a late 'waiting' for one of them is ignored. */
  bridgeEnded: string[];
  /** The voice as main reports it (Plan 3B; absent until the first voice_state; texts sanitized); shown only, main decides. */
  voice?: VoiceState;
  /** Camera vision as main reports it (absent until the first vision_state): the opt-in, the camera, the model download, the last gesture notice. Shown only, main decides. */
  vision?: VisionState;
  /** Item 0: the guided first run as main holds it (absent until the first first_run_state); main decides. */
  firstRun?: FirstRunStatus;
  /** Item 0: the first run already opened by itself on this page (at most once). */
  firstRunPrompted?: boolean;
  /** Plan 3R: the routines as main reports them (absent until the first routines_state; texts sanitized); shown only, main decides. */
  routines?: RoutinesState;
  /** How many saves or deletes of a routine main refused (a restore was running): the dialog says so on each new one. */
  routinesRefused?: number;
  /** Plan 3S-1: backup/restore as main reports it (absent until the first backup_state; folders sanitized); shown only, main decides. */
  backup?: BackupState;
  /** Plan 3S-2: the chat import as main reports it (absent until the first external_state); shown only, main decides. */
  external?: ExternalState;
}

/** Actions that do not come from main: local UI input and answers to the re-list requests. */
export type UiLocalAction =
  /** The Store stamps the wall-clock time here so reducers never read the clock. Unstamped actions use at = 0. */
  | { type: 'ui:at'; at: number; action: UiAction }
  | { type: 'ui:close_session'; sessionId: string }
  /** `projectRoot`: canonical root of a registered project to preselect. */
  | { type: 'ui:open_dialog'; kind: DialogKind; projectRoot?: string; taskId?: number; connectionId?: string; externalRef?: ExternalRef }
  | { type: 'ui:close_dialog' }
  | { type: 'ui:sync_error'; error: boolean }
  | { type: 'ui:seq_reset' }
  /** The user acknowledged the paired-client alert. */
  | { type: 'ui:dismiss_paired_alert' }
  /** Recorded optimistically, before brain_say is answered, so it precedes the brain's output. */
  | { type: 'ui:user_say'; text: string; at: number; ref?: string; origin?: 'voice' }
  /** The brain_say of that line was rejected. */
  | { type: 'ui:user_say_failed'; ref: string }
  /** The brain_say was rejected for a configuration reason: no bubble for it, one pinned notice (the text stays in the draft). */
  | { type: 'ui:user_say_blocked'; ref: string; detail: string }
  /** A send worked: the pinned configuration notice goes away. */
  | { type: 'ui:send_ok' }
  | { type: 'ui:output_tick'; sessionId: string; at: number }
  | { type: 'ui:sessions_loaded'; sessions: SessionInfo[] }
  | { type: 'ui:projects_loaded'; projects: Project[] }
  | { type: 'ui:brain_requests_loaded'; requests: BrainRequest[] }
  | { type: 'ui:permission_cards_loaded'; cards: PermissionCard[] }
  /** The offer was answered (accepted or not): it leaves the list. */
  | { type: 'ui:rule_suggestion_done'; id: string }
  /** The newest page of the stored history (after each (re)connection, or a deletion): replaces the panel's items. */
  | { type: 'ui:history_loaded'; page: MessagePage }
  /** An older page ("carregar anteriores"): goes on top. */
  | { type: 'ui:history_prepended'; page: MessagePage }
  | { type: 'ui:memories_loaded'; list: MemoryList }
  | { type: 'ui:proposals_loaded'; proposals: MemoryProposal[] }
  | { type: 'ui:tasks_loaded'; tasks: Task[] }
  | { type: 'ui:autonomy_loaded'; state: AutonomyState }
  | { type: 'ui:vault_settings_loaded'; settings: VaultSettings }
  | { type: 'ui:vault_status_loaded'; status: VaultStatus }
  | { type: 'ui:reflections_loaded'; records: ReflectionRecord[] }
  | { type: 'ui:skill_proposals_loaded'; proposals: SkillProposal[] }
  | { type: 'ui:skills_loaded'; skills: SkillView[] }
  | { type: 'ui:bridge_waits_loaded'; waits: BridgeWait[] }
  /** The store's own clock: a wait past its limit whose final push never arrived. */
  | { type: 'ui:bridge_wait_expired'; id: string }
  /** The toast was undone or dismissed. */
  | { type: 'ui:auto_saved_dismiss'; proposalId: number }
  /** The Mudanças panel of this session took the brain's proposed message (or the session went away). */
  | { type: 'ui:git_proposal_clear'; sessionId: string }
  /** A system notice for the panel (the daemon's answer to a typed "confirmo N"); `ref` marks that line as local. */
  | { type: 'ui:notice'; text: string; ref?: string };

export type UiAction = MainToRenderer | UiLocalAction;

/** Requests the store asks its host to send (kept out of the reducer so it stays pure). */
export type UiEffect =
  | { type: 'list_sessions' }
  | { type: 'list_projects' }
  | { type: 'list_brain_requests' }
  | { type: 'list_permission_cards' }
  | { type: 'health' }
  | { type: 'list_messages' }
  | { type: 'list_memories' }
  | { type: 'list_memory_proposals' }
  | { type: 'list_tasks' }
  | { type: 'get_autonomy' }
  | { type: 'get_vault_settings' }
  | { type: 'vault_status' }
  | { type: 'list_reflections' }
  | { type: 'list_skill_proposals' }
  | { type: 'list_skills' }
  | { type: 'bridge_waits' };

export const MAX_CONVERSATION = 1000;
export const MAX_BRIDGE_WAITS = 100;
export const MAX_PROPOSALS = 50;
export const MAX_TASKS = 500;
export const MAX_PROPOSAL_RESOLUTIONS = 20;
export const MAX_APPROVALS = 100;
export const MAX_CLAUDE_ASKS = 100;
export const MAX_PERMISSION_CARDS = 100;
export const MAX_RULE_SUGGESTIONS = 10;
export const MAX_RESOLUTIONS = 20;
/** Resolutions older than this are dropped when a new one arrives. */
export const RESOLUTION_KEEP_MS = 60_000;
export const MAX_SEQ_TRACKED = 2000;
