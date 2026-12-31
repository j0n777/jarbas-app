import { z } from 'zod';
import { BrainModel, BrainRequest, BrainStatus } from './brain';
import { PermissionDecision, StoredEvent } from './events';
import { ConversationChange, DiscardCode, MEMORY_INPUT_MAX, MemoryCategory, MemoryList, MemoryProposal, ProposalResolvedBy, SOUL_MAX } from './memory';
import { AutonomyLevel, AutonomyState, MissionDecider } from './autonomy';
import { CHAT_EXPORT_BATCH_MAX, ChatConversation, ExternalProvider, ExternalRef, HANDOFF_NOTES_MAX, OPAQUE_ID_RE, ResumableProvider } from './external';
import { ExportWindow, TASK_INPUT_MAX, TASK_NOTE_MAX, TaskChange, TaskStatus } from './tasks';
import { AccountProvider, EXTERNAL_INDEX_FOLDERS_MAX, ExternalIndexMode, SESSION_NAME_MAX } from './onboarding';
import { SessionInfo, SessionSpec } from './session';
import { BrainSayOrigin, VoiceEventMessage } from './voice';
import { RouterCatalog, RouterSettingsPatch } from './router';
import { AuditEventMessage } from './backup';
import { MCP_SECRET_MAX, McpServerInput, McpServerPatch } from './mcp';
import { ReflectionRecord, ReflectionSource, VaultSettingsPatch, VaultStatus } from './vault';
import {
  SKILL_ARGS_MAX,
  SKILL_QUERY_MAX,
  Sha12,
  Sha256Hex,
  SkillName,
  SkillProposalDraft,
  SkillSource,
  SkillUpdateReason,
} from './skills';
import { BrainApiKeyField, BrainApiModelPatch, BrainApiProviderId, BrainCustomUrlField, BrainProfile, BrainProviderId } from './brain-provider';
import { GitRequests } from './git-review';
import { OpenScreen, ScreenId } from './screens';
import { BRIDGE_TEXT_MAX, BridgeWait, GrokKeyField, GrokReplyView, GrokSettingsPatch, HERMES_PROFILE_ID_RE, MUSE_THREAD_RE } from './bridges';
import { RemoteMessages } from './remote';
import { BoardMessages, SessionBoardUpdate } from './organizer';
import { AnswerDecision, CardOutcomeWire, LearnedKind, LearnOffer, PermissionCard, PermissionStyle } from './permission-card';

const reqId = z.string().min(1).max(64);

/**
 * What a connection may do: 'control' acts, 'read' only observes (list_sessions, list_projects, replay, health) and may
 * pair (pair_request / pair_confirm); everything brain_* is control-only. 'remote' is the phone's gateway: a closed list of
 * messages and pushes, with stricter rules (see the daemon's remote-access).
 */
export const Capability = z.enum(['control', 'read', 'remote']);
export type Capability = z.infer<typeof Capability>;

export const Project = z.object({ root: z.string(), displayRoot: z.string(), realRoot: z.string(), name: z.string(), createdAt: z.number().int(), /** Additive: the folder is a git repository (the daemon checks it when listing), so "ramo isolado" is offered. */ git: z.boolean().optional() });
export type Project = z.infer<typeof Project>;

const root = z.string().min(1).max(1024);
/** A project's command allowlist (set_rules) and the stored rules the core reads back (RulesRepo validates with it). */
export const AllowCommands = z.array(z.string().min(1).max(200)).max(100);
export const LearnedRuleKind = LearnedKind;
export const LearnedRuleSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{16}$/),
  kind: LearnedRuleKind,
  value: z.string().min(1).max(200),
  createdAt: z.number().int(),
  origin: z.enum(['card', 'suggestion']),
});
/** `learned` is absent from rules saved before the permission cards: it reads as none. */
export const ProjectRulesSchema = z.object({ allowCommands: AllowCommands, learned: z.array(LearnedRuleSchema).max(200).default([]) });
const positiveId = z.number().int().positive();

export const ClientMessage = z.discriminatedUnion('type', [
  ...RemoteMessages,
  ...BoardMessages,
  z.object({ type: z.literal('list_sessions'), reqId }),
  /** origin (Plan 3S-2, additive): the external session a hand-off came from; the daemon resolves it and stores it with the session. */
  z.object({ type: z.literal('spawn_session'), reqId, spec: SessionSpec, origin: ExternalRef.optional(), titleTyped: z.literal(true).optional() }),
  z.object({ type: z.literal('send_input'), reqId, sessionId: z.string(), text: z.string().min(1).max(100_000) }),
  z.object({ type: z.literal('stop_session'), reqId, sessionId: z.string() }),
  /** Removes the isolated branch (git worktree + branch) of a stopped session; refused while it has uncommitted or unmerged work (control only). */
  z.object({ type: z.literal('remove_worktree'), reqId, sessionId: z.string(), /** Only the interface's explicit second confirmation: also deletes the files git ignores (.env, dist, node_modules). */ apagarIgnorados: z.literal(true).optional() }),
  /** "Reabrir" of a terminal lost on restart: the daemon reopens it in its own worktree when it can vouch for it, else in the project (control only; answers `{ id, worktree }`). */
  z.object({ type: z.literal('reopen_session'), reqId, sessionId: z.string() }),
  /** Fase 4: the project diff panel and Commit / Push / PR of the session's folder (control only; push and PR need the card's id). */
  GitRequests.git_status,
  GitRequests.git_diff,
  GitRequests.git_draft_message,
  GitRequests.git_commit,
  GitRequests.git_push,
  GitRequests.git_pr,
  z.object({
    type: z.literal('respond_permission'),
    reqId,
    sessionId: z.string(),
    requestId: z.string(),
    decision: PermissionDecision,
  }),
  z.object({
    type: z.literal('replay'),
    reqId,
    sinceSeq: z.number().int().min(0),
    limit: z.number().int().min(1).max(5000).default(1000),
  }),
  z.object({ type: z.literal('health'), reqId }),
  z.object({ type: z.literal('list_projects'), reqId }),
  z.object({ type: z.literal('register_project'), reqId, root, name: z.string().min(1).max(200) }),
  z.object({ type: z.literal('remove_project'), reqId, root }),
  z.object({ type: z.literal('get_rules'), reqId, projectRoot: root }),
  z.object({
    type: z.literal('set_rules'),
    reqId,
    projectRoot: root,
    allowCommands: AllowCommands,
  }),
  /** Raw bytes for the terminal (no newline added). */
  z.object({ type: z.literal('send_keys'), reqId, sessionId: z.string(), data: z.string().min(1).max(10_000) }),
  /** Graceful daemon shutdown. */
  z.object({ type: z.literal('shutdown'), reqId }),
  /**
   * Brain chat (control only): user message; starts or resumes the brain on demand. origin 'voice' / 'voice_followup' (Plan 3B): the text
   * was transcribed; a spoken `confirmo N` never applies to a request with risk nor to a memory proposal.
   */
  /**
   * routines (additive): the enabled phrase routines the client offers the router (Jev), at most 20; answered by `{ routine: id }` when the
   * router picked one (the client then runs it). skipRouter: the client's own resend of a request the router already looked at (the routine
   * it picked was refused): the daemon does not call Jev again, one request is at most one Jev call.
   */
  z.object({ type: z.literal('brain_say'), reqId, text: z.string().min(1).max(20_000), origin: BrainSayOrigin.optional(), routines: RouterCatalog.optional(), skipRouter: z.literal(true).optional() }),
  /** Stops the brain process (conversation is kept for resumption). */
  z.object({ type: z.literal('brain_stop'), reqId }),
  /** Answers a brain confirmation request (control only). */
  z.object({ type: z.literal('brain_confirm'), reqId, requestId: z.string().min(1).max(200), approve: z.boolean() }),
  /** Pending confirmation requests (control only). */
  z.object({ type: z.literal('list_brain_requests'), reqId }),
  /** Stops the brain and forgets its conversation: the next brain_say starts a new one (control only). */
  z.object({ type: z.literal('brain_reset'), reqId }),
  /** Resizes a terminal session (control only). */
  z.object({
    type: z.literal('resize_session'),
    reqId,
    sessionId: z.string(),
    cols: z.number().int().min(10).max(500),
    rows: z.number().int().min(5).max(200),
  }),
  /**
   * Pairing (allowed to read clients): shows a 6-digit code only in an OS notification on this machine; answers
   * `{ expiresAt }`. The code never travels on the wire.
   */
  z.object({ type: z.literal('pair_request'), reqId }),
  /** Exchanges the code from the notification for a new control credential: answers `{ controlToken }`. */
  z.object({ type: z.literal('pair_confirm'), reqId, code: z.string().regex(/^\d{6}$/) }),
  /** History, newest `limit` messages before message id `before`, oldest first (control only). */
  z.object({ type: z.literal('list_messages'), reqId, before: positiveId.optional(), limit: z.number().int().min(1).max(100).default(50) }),
  /** Literal full-text search over the history (control only). since/until: epoch ms. */
  z.object({
    type: z.literal('search_messages'),
    reqId,
    query: z.string().min(1).max(200),
    limit: z.number().int().min(1).max(20).default(20),
    since: z.number().int().nonnegative().optional(),
    until: z.number().int().nonnegative().optional(),
  }),
  /** Real deletion of one conversation (messages and index); memories stay. */
  z.object({ type: z.literal('delete_conversation'), reqId, id: z.string().min(1).max(64) }),
  z.object({ type: z.literal('delete_all_history'), reqId }),
  /** Closing turn, then the next brain_say opens a new conversation (brain_reset does the same since v5). */
  z.object({ type: z.literal('new_conversation'), reqId }),
  z.object({ type: z.literal('list_memories'), reqId, includeSuperseded: z.boolean().optional() }),
  /** The user writing directly (no proposal): same format and limits; the scan only warns. */
  z.object({ type: z.literal('add_memory'), reqId, category: MemoryCategory, text: z.string().min(1).max(MEMORY_INPUT_MAX) }),
  z.object({ type: z.literal('update_memory'), reqId, id: positiveId, text: z.string().min(1).max(MEMORY_INPUT_MAX), category: MemoryCategory.optional() }),
  z.object({ type: z.literal('delete_memory'), reqId, id: positiveId }),
  z.object({ type: z.literal('list_memory_proposals'), reqId }),
  /** The user's decision on a whole proposal (atomic). */
  z.object({ type: z.literal('resolve_memory_proposal'), reqId, id: positiveId, approve: z.boolean() }),
  z.object({ type: z.literal('get_soul'), reqId }),
  /** The Alma (persona), editable only through the interface. Empty clears it. */
  z.object({ type: z.literal('set_soul'), reqId, text: z.string().max(SOUL_MAX) }),
  /** Tasks (spec 3M §3, control only). Archived ones only with includeArchived. */
  z.object({ type: z.literal('list_tasks'), reqId, includeArchived: z.boolean().optional() }),
  z.object({ type: z.literal('get_task'), reqId, id: positiveId }),
  /** The user creating a task; projectRoot: canonical root of a registered project. notes (Plan 3S-2): the first notes, in order (a hand-off summary split). */
  z.object({
    type: z.literal('create_task'),
    reqId,
    title: z.string().min(1).max(TASK_INPUT_MAX),
    projectRoot: root.optional(),
    notes: z.array(z.string().min(1).max(TASK_NOTE_MAX)).max(HANDOFF_NOTES_MAX).optional(),
    /** Plan 3S-2 (additive): the external session a hand-off came from; the daemon adds an "Origem" note (title + resume key or link). */
    origin: ExternalRef.optional(),
  }),
  /** Rename and/or change the status; the daemon refuses an empty change. Archiving has its own message. */
  z.object({
    type: z.literal('update_task'),
    reqId,
    id: positiveId,
    title: z.string().min(1).max(TASK_INPUT_MAX).optional(),
    status: TaskStatus.optional(),
  }),
  z.object({ type: z.literal('archive_task'), reqId, id: positiveId, archived: z.boolean(), auto: z.boolean().optional() }),
  /** Real deletion of a task, its notes and its links (the sessions stay). */
  z.object({ type: z.literal('delete_task'), reqId, id: positiveId }),
  /** A note the user wrote on the task card (recorded with author `user`). */
  z.object({ type: z.literal('add_task_note'), reqId, id: positiveId, text: z.string().min(1).max(TASK_NOTE_MAX) }),
  z.object({ type: z.literal('link_session'), reqId, taskId: positiveId, sessionId: z.string().min(1).max(200) }),
  /** taskId: the task the user saw the session in (refused if the session moved meanwhile). */
  z.object({ type: z.literal('unlink_session'), reqId, taskId: positiveId, sessionId: z.string().min(1).max(200) }),
  /** One-way export (spec §3.3) into `<folder>/Jarbas/`; folder: picked in the native dialog (the bridge checks it). */
  z.object({ type: z.literal('export_obsidian'), reqId, folder: root, windows: z.array(ExportWindow).max(1000).default([]) }),
  /** Autonomy (spec 3M §5, control only): the global default and the per-project levels. */
  z.object({ type: z.literal('get_autonomy'), reqId }),
  /**
   * The user changing a level through the interface. projectRoot null = the global default; level null = the project
   * follows the global default. Raising (effectively) to autonomo_total needs acknowledgeRisk ("Liberar mesmo assim").
   */
  z.object({
    type: z.literal('set_autonomy'),
    reqId,
    projectRoot: root.nullable(),
    level: AutonomyLevel.nullable(),
    acknowledgeRisk: z.boolean().optional(),
  }),
  /** "Aprovação por missão" for one registered project (control only, the user's click). Answers AutonomyState. */
  z.object({ type: z.literal('set_mission_approval'), reqId, projectRoot: root, enabled: z.boolean() }),
  /** Who decides those requests, for every project (control only, the user's click); null = automatic. Answers AutonomyState. */
  z.object({ type: z.literal('set_mission_decider'), reqId, decider: MissionDecider.nullable() }),
  /** "Aceitar minha voz também em pedido destrutivo" (control only, the user's click). Answers AutonomyState. */
  z.object({ type: z.literal('set_voice_risk'), reqId, enabled: z.boolean() }),
  /**
   * The user's spoken answer to a permission card (control only; the desktop's main process alone sends it): the card's
   * number, yes or no, and how it was said. Never a transcript. Answers BrainSayResult.
   */
  z.object({
    type: z.literal('voice_card_answer'),
    reqId,
    number: z.number().int().positive(),
    yes: z.boolean(),
    form: z.enum(['bound', 'only', 'numbered', 'phrase']),
  }).strict(),
  /** A voice event for the daemon's audit (Plan 3B, control only): codes and counters, never text. Answers null. */
  VoiceEventMessage,
  /** Plan 3S-1 (control only): a consistent copy of jarbas.db under <dataDir>/backups; answers SnapshotResult. */
  z.object({ type: z.literal('snapshot_db'), reqId }).strict(),
  /** Plan 3S-1 (control only): a desktop-originated audit entry (backup/restore): codes and counts only. Answers null. */
  AuditEventMessage,
  /** Plan 3S-2 (control and read): the user's sessions in other tools (read-only scan). Answers ExternalSession[]. */
  z.object({ type: z.literal('list_external_sessions'), reqId, provider: ExternalProvider.optional() }).strict(),
  /** Item 0 (control only): which of claude/codex/opencode are installed and logged in (read-only probes). Answers AccountsState. */
  z.object({ type: z.literal('get_accounts'), reqId, refresh: z.boolean().optional() }).strict(),
  /** Item 0 (control only): opens the Windows terminal with the tool's own login command. The provider is an enum; answers { opened: true }. */
  z.object({ type: z.literal('open_account_login'), reqId, provider: AccountProvider }).strict(),
  /** Item 0 (control only): the persistent index's state. Answers ExternalIndexStatus. */
  z.object({ type: z.literal('get_external_index'), reqId }).strict(),
  /** Item 0 (control only): the index scope (off | all | some folders; `folders` only with mode folders, checked by the daemon). Answers ExternalIndexStatus. */
  z.object({ type: z.literal('set_external_index'), reqId, mode: ExternalIndexMode, folders: z.array(z.string().min(1).max(1024)).max(EXTERNAL_INDEX_FOLDERS_MAX).optional() }).strict(),
  /** Item 0 (control only): renames a Jarbas session. Answers SessionInfo. */
  z.object({ type: z.literal('rename_session'), reqId, sessionId: z.string().min(1).max(200), title: z.string().min(1).max(SESSION_NAME_MAX) }).strict(),
  /** Item 0 (control only): the user's own alias for a session of another tool (empty clears it); never written to the tool's files. Answers ExternalSession. */
  z.object({ type: z.literal('rename_external_session'), reqId, provider: AccountProvider, externalId: z.string().regex(OPAQUE_ID_RE), name: z.string().max(SESSION_NAME_MAX) }).strict(),
  /**
   * Plan 3S-2 (control only): continues an external session as a Jarbas session (resume_state = externalId, the
   * provider's preset, projectRoot = its cwd). The id is validated per provider by the daemon (UUID for claude/codex).
   * Answers SessionInfo.
   */
  z.object({ type: z.literal('import_session'), reqId, provider: ResumableProvider, externalId: z.string().regex(OPAQUE_ID_RE), title: z.string().min(1).max(200).optional() }).strict(),
  /** Plan 3S-2 (control only): a PT-BR hand-off summary of an external session, text only. Answers HandoffSummary. */
  z.object({ type: z.literal('handoff_summary'), reqId, provider: ExternalProvider, externalId: z.string().regex(OPAQUE_ID_RE) }).strict(),
  /**
   * Plan 3S-2 (control only; the desktop's main process only): conversations of a claude.ai export, already parsed by
   * main from the file the user picked. Kept in memory for the daemon's lifetime (≤ CHAT_EXPORT_MAX). Answers
   * ChatExportRegistered.
   */
  z.object({ type: z.literal('register_chat_export'), reqId, replace: z.boolean(), conversations: z.array(ChatConversation).max(CHAT_EXPORT_BATCH_MAX) }).strict(),
  /**
   * Permission cards (control only, a click in the UI): the answer to one card. Only the decision travels: the daemon
   * recomputes what a rule would say and refuses "always" on a card with risk. Answers null.
   */
  z.object({ type: z.literal('answer_permission_card'), reqId, requestId: z.string().min(1).max(200), decision: AnswerDecision }).strict(),
  /** The cards waiting for an answer (control only). Answers PermissionCard[]. */
  z.object({ type: z.literal('list_permission_cards'), reqId }).strict(),
  /** Removes one learned rule of a project (control only). Answers the project's rules. */
  z.object({ type: z.literal('remove_learned_rule'), reqId, projectRoot: root, ruleId: z.string().min(1).max(64) }).strict(),
  /** The user's answer to a "leave it always allowed?" offer (control only). Answers null. */
  z.object({ type: z.literal('answer_rule_suggestion'), reqId, suggestionId: z.string().min(1).max(200), accept: z.boolean() }).strict(),
  /** The usage style that drives the learning offers (control only). Answers PermissionStyle. */
  z.object({ type: z.literal('get_permission_style'), reqId }).strict(),
  z.object({ type: z.literal('set_permission_style'), reqId, style: PermissionStyle }).strict(),
  /** The model the brain runs on (control only). Both answer the BrainModel; a change restarts the brain on its next turn. */
  z.object({ type: z.literal('get_brain_model'), reqId }).strict(),
  z.object({ type: z.literal('set_brain_model'), reqId, model: BrainModel }).strict(),
  /**
   * Which brain runs (control only, additive): the Claude CLI or an OpenAI-compatible API. get/set answer BrainSettings.
   * brain_set_key's value is write-only (an empty value clears it) and never comes back in any answer; brain_test answers
   * BrainTestResult (the daemon calls the provider's model list with the key it holds in memory).
   */
  z.object({ type: z.literal('get_brain_settings'), reqId }).strict(),
  z.object({ type: z.literal('set_brain_settings'), reqId, provider: BrainProviderId.optional(), apiModel: BrainApiModelPatch.optional(), customUrl: BrainCustomUrlField.optional(), profile: BrainProfile.optional() }).strict(),
  z.object({ type: z.literal('brain_set_key'), reqId, provider: BrainApiProviderId, value: BrainApiKeyField }).strict(),
  z.object({ type: z.literal('brain_test'), reqId, provider: BrainApiProviderId }).strict(),
  /** The Jev request router (control only, additive). Both answer RouterSettings; the key is the OpenRouter one set through brain_set_key. */
  z.object({ type: z.literal('get_router_settings'), reqId }).strict(),
  z.object({ type: z.literal('set_router_settings'), reqId, ...RouterSettingsPatch }).strict(),
  /**
   * User-registered MCP servers ("Conexões", control only). All answer McpState except mcp_test (McpTestResult). `id` is the
   * server's slug. mcp_set_secret's value is write-only (an empty value clears it) and never comes back in any answer.
   */
  z.object({ type: z.literal('mcp_list'), reqId }).strict(),
  z.object({ type: z.literal('mcp_add'), reqId, server: McpServerInput }).strict(),
  z.object({ type: z.literal('mcp_update'), reqId, id: z.string().min(1).max(32), patch: McpServerPatch }).strict(),
  z.object({ type: z.literal('mcp_remove'), reqId, id: z.string().min(1).max(32) }).strict(),
  z.object({ type: z.literal('mcp_set_secret'), reqId, id: z.string().min(1).max(32), name: z.string().min(1).max(64), value: z.string().max(MCP_SECRET_MAX) }).strict(),
  z.object({ type: z.literal('mcp_test'), reqId, id: z.string().min(1).max(32) }).strict(),
  /**
   * The desktop's embedded browser (server `navegador`, control only; answers `{ ok: true }`). `url` is the loopback MCP endpoint
   * (the daemon refuses any host but 127.0.0.1) and `token` its Bearer secret: both live only in memory, the token never reaches
   * an answer, the audit or a log.
   */
  z.object({ type: z.literal('browser_endpoint_set'), reqId, url: z.string().url().max(200), token: z.string().regex(/^[0-9a-f]{32}$/) }).strict(),
  /**
   * Front 3 (additive, control only): the vault, the reflection and the automatic-memory undo. Answers: get/set_vault_settings
   * VaultSettings (the folder only ever comes from the native picker; memoriaAuto is a plain switch, on by default),
   * vault_status / vault_refresh_map VaultStatus, list_reflections ReflectionRecord[], reflect_now ReflectionRecord,
   * create_task_from_reflection Task, list_skill_proposals SkillProposal[], dismiss_skill_proposal / undo_memory_auto null.
   */
  z.object({ type: z.literal('get_vault_settings'), reqId }).strict(),
  z.object({ type: z.literal('set_vault_settings'), reqId, settings: VaultSettingsPatch }).strict(),
  z.object({ type: z.literal('vault_status'), reqId }).strict(),
  z.object({ type: z.literal('vault_refresh_map'), reqId }).strict(),
  z.object({ type: z.literal('list_reflections'), reqId, limit: z.number().int().min(1).max(100).optional() }).strict(),
  z.object({ type: z.literal('reflect_now'), reqId, source: ReflectionSource }).strict(),
  z.object({ type: z.literal('create_task_from_reflection'), reqId, id: positiveId }).strict(),
  z.object({ type: z.literal('list_skill_proposals'), reqId }).strict(),
  z.object({ type: z.literal('dismiss_skill_proposal'), reqId, id: positiveId }).strict(),
  z.object({ type: z.literal('undo_memory_auto'), reqId, proposalId: positiveId }).strict(),
  /** The proposals the grounding check did not let in (answer MemoryDiscard[]) and the user's one-click restore (answer MemoryList). */
  z.object({ type: z.literal('list_memory_discards'), reqId }).strict(),
  z.object({ type: z.literal('restore_memory_discard'), reqId, id: positiveId }).strict(),
  /**
   * Front 4 (v9, control only): the skill base, previews, approvals and the allowed sources. Answers: list_skills SkillView[],
   * get_skill SkillDetail, set_skill_flags SkillView, remove_skill / remove_skill_source null, restore_skill_version /
   * preview_skill_proposal / preview_skill_from_source SkillPreview, skill_preview the pending SkillPreview, skill_approve SkillView,
   * list_skill_sources / add_skill_source SkillSourceRecord[] / SkillSourceRecord, browse_skill_source SkillBrowseResult,
   * check_skill_update SkillPreview | { semNovidade: true }, run_skill SessionInfo. None of them is reachable by the brain, a reader or a voice.
   */
  z.object({ type: z.literal('list_skills'), reqId }).strict(),
  z.object({ type: z.literal('get_skill'), reqId, name: SkillName }).strict(),
  z.object({ type: z.literal('set_skill_flags'), reqId, name: SkillName, disponivelParaSessoes: z.boolean().optional(), automatica: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('remove_skill'), reqId, name: SkillName }).strict(),
  z.object({ type: z.literal('restore_skill_version'), reqId, name: SkillName, sha12: Sha12 }).strict(),
  /** The user's "Desfazer" on a skill the Jarbas created or improved by itself (from a reflection): a new one is removed, an improvement goes back to the version before. Answers SkillView | null. */
  z.object({ type: z.literal('undo_skill_auto'), reqId, name: SkillName }).strict(),
  z.object({ type: z.literal('preview_skill_proposal'), reqId, id: positiveId, draft: SkillProposalDraft.optional() }).strict(),
  /** The pending preview again (10 minutes, one at a time); answers the same SkillPreview or an error when it expired. */
  z.object({ type: z.literal('skill_preview'), reqId, previewId: z.string().min(1).max(64) }).strict(),
  /** Installs exactly the previewed package: only the hash the interface showed is accepted (a real click on the UI side). */
  z.object({ type: z.literal('skill_approve'), reqId, previewId: z.string().min(1).max(64), contentSha256: Sha256Hex }).strict(),
  z.object({ type: z.literal('list_skill_sources'), reqId }).strict(),
  z.object({ type: z.literal('add_skill_source'), reqId, source: SkillSource }).strict(),
  z.object({ type: z.literal('remove_skill_source'), reqId, sourceId: positiveId }).strict(),
  z.object({ type: z.literal('browse_skill_source'), reqId, sourceId: positiveId, query: z.string().min(1).max(SKILL_QUERY_MAX).optional() }).strict(),
  z.object({ type: z.literal('preview_skill_from_source'), reqId, sourceId: positiveId, path: z.string().min(1).max(300), commitSha: z.string().regex(/^[0-9a-f]{40}$/) }).strict(),
  z.object({ type: z.literal('check_skill_update'), reqId, name: SkillName }).strict(),
  /** `via` only labels the audit ('rotina' is set by main's routine runner; the renderer cannot send it: absent means the interface). */
  z.object({ type: z.literal('run_skill'), reqId, name: SkillName, projectRoot: root, args: z.string().min(1).max(SKILL_ARGS_MAX).optional(), via: z.enum(['rotina']).optional(), /** the version the card showed: refused when the installed one is another */ versao: Sha12.optional() }).strict(),
  /**
   * Bridges to other agents (control only; the UI's own clicks, never the brain's path). Answers: bridges_state BridgesState,
   * bridge_waits BridgeWaits, bridge_cancel null, hermes_profiles HermesProfiles, hermes_sessions HermesSessions, hermes_ask HermesAskResult.
   * hermes_ask is the user's own click on text the user typed: no card, but the same caps, wait signal and audit as the brain's path.
   */
  z.object({ type: z.literal('bridges_state'), reqId }).strict(),
  z.object({ type: z.literal('bridge_waits'), reqId }).strict(),
  z.object({ type: z.literal('bridge_cancel'), reqId, id: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal('hermes_profiles'), reqId }).strict(),
  z.object({ type: z.literal('hermes_sessions'), reqId, profile: z.string().regex(HERMES_PROFILE_ID_RE), limit: z.number().int().min(1).max(30).optional() }).strict(),
  z.object({ type: z.literal('hermes_ask'), reqId, profile: z.string().regex(HERMES_PROFILE_ID_RE), text: z.string().min(1).max(BRIDGE_TEXT_MAX), sessao: z.string().max(80).optional() }).strict(),
  /**
   * Grok Bot (control only). Answers: grok_settings_set and grok_set_key GrokStatusView (never the key nor the full address), grok_send
   * GrokSendResult, grok_replies GrokReplies (metadata), grok_read GrokReplyText. grok_set_key is stored encrypted by main, like brain_set_key.
   */
  z.object({ type: z.literal('grok_status'), reqId }).strict(),
  z.object({ type: z.literal('grok_settings_set'), reqId, patch: GrokSettingsPatch }).strict(),
  z.object({ type: z.literal('grok_set_key'), reqId, value: GrokKeyField }).strict(),
  z.object({ type: z.literal('grok_send'), reqId, text: z.string().min(1).max(BRIDGE_TEXT_MAX) }).strict(),
  z.object({ type: z.literal('grok_replies'), reqId }).strict(),
  z.object({ type: z.literal('grok_read'), reqId, requestId: z.string().min(1).max(64) }).strict(),
  /** Muse, experimental (control only). Answers: muse_status and muse_set_enabled MuseStatusView, muse_ask MuseAskResult. `thread` continues one, `newThread` starts one; neither = the tool's current one. */
  z.object({ type: z.literal('muse_status'), reqId }).strict(),
  z.object({ type: z.literal('muse_set_enabled'), reqId, enabled: z.boolean() }).strict(),
  z.object({ type: z.literal('muse_ask'), reqId, text: z.string().min(1).max(BRIDGE_TEXT_MAX), thread: z.string().regex(MUSE_THREAD_RE).optional(), newThread: z.boolean().optional() }).strict(),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;
export type ClientMessageInput = z.input<typeof ClientMessage>;

export const ServerMessage = z.discriminatedUnion('type', [
  SessionBoardUpdate,
  z.object({ type: z.literal('hello'), nodeId: z.string(), protocolVersion: z.number().int(), capability: Capability }),
  z.object({ type: z.literal('response'), reqId, result: z.unknown() }),
  z.object({ type: z.literal('error_response'), reqId, error: z.string() }),
  z.object({ type: z.literal('event'), stored: StoredEvent }),
  z.object({ type: z.literal('session_update'), session: SessionInfo }),
  /**
   * `silent` (additive): the final answer of a spoken turn was the silence marker. Nothing is spoken, shown or stored;
   * `text` is empty.
   */
  z.object({
    type: z.literal('brain_message'),
    text: z.string().max(100_000),
    final: z.boolean(),
    silent: z.boolean().optional(),
    /**
     * Voice streaming (additive): `text` is one sentence of a block still being generated, sent only for spoken turns so
     * it can be spoken at once. It is never shown or stored; the whole block follows, as before, carrying `spoken`.
     */
    streamed: z.boolean().optional(),
    /** Leading characters of `text` already delivered as streamed sentences: the speech skips them; display and history keep it whole. */
    spoken: z.number().int().min(0).max(100_000).optional(),
  }),
  /** A tool the brain called (name only; additive push, control clients only like every brain_* push). */
  z.object({ type: z.literal('brain_tool'), name: z.string().min(1).max(128) }),
  z.object({ type: z.literal('brain_request'), request: BrainRequest }),
  z.object({ type: z.literal('brain_request_resolved'), requestId: z.string(), approved: z.boolean(), by: z.enum(['user', 'timeout']) }),
  z.object({ type: z.literal('brain_status'), status: BrainStatus, detail: z.string().max(2000).optional() }),
  /** A client was just paired (got a control credential). Control clients only; additive push (detection only). */
  z.object({ type: z.literal('paired_client'), at: z.number().int().nonnegative() }),
  /** History changes (control only): a stored message, a rotation, a deletion. */
  z.object({ type: z.literal('conversation_update'), change: ConversationChange }),
  /** The active memories changed (control only). */
  z.object({ type: z.literal('memory_update'), list: MemoryList }),
  /** The brain proposed a memory change; only the user approves (control only). */
  z.object({ type: z.literal('memory_proposal'), proposal: MemoryProposal }),
  z.object({
    type: z.literal('memory_proposal_resolved'),
    id: positiveId,
    status: z.enum(['aprovada', 'recusada', 'expirada']),
    by: ProposalResolvedBy,
  }),
  /** A task was created, changed or deleted (control only). */
  z.object({ type: z.literal('task_update'), change: TaskChange }),
  /** The autonomy levels changed (control only). */
  z.object({ type: z.literal('autonomy_update'), state: AutonomyState }),
  /** A Claude permission request waits for a click (control only). */
  z.object({ type: z.literal('permission_card'), card: PermissionCard }).strict(),
  z.object({ type: z.literal('permission_card_resolved'), requestId: z.string().min(1).max(200), outcome: CardOutcomeWire }).strict(),
  /** "Leave it always allowed?" after repeated clicks (control only). `text` is the daemon's own wording. */
  z
    .object({ type: z.literal('rule_suggestion'), id: z.string().min(1).max(200), projectRoot: root, count: z.number().int().positive(), learn: LearnOffer, text: z.string().max(200) })
    .strict(),
  /** Front 3 (control only): the vault's status changed; a reflection was recorded or changed; a memory went in on its own. */
  z.object({ type: z.literal('vault_update'), status: VaultStatus }).strict(),
  z.object({ type: z.literal('reflection_update'), record: ReflectionRecord }).strict(),
  z
    .object({ type: z.literal('memory_auto_saved'), proposalId: positiveId, memoryIds: z.array(positiveId).max(10), texts: z.array(z.string().max(200)).max(10) })
    .strict(),
  /** Control only: the grounding check did not keep a proposal (it is in the "Descartadas" list). No text on the wire. */
  z.object({ type: z.literal('memory_discarded'), id: positiveId, code: DiscardCode, count: z.number().int().nonnegative() }).strict(),
  /** Control only: the Jarbas installed a skill it made from a reflection (or improved one it had made); the toast offers "Desfazer". */
  z.object({ type: z.literal('skill_auto_created'), name: SkillName, kind: z.enum(['nova', 'melhoria']) }).strict(),
  /** Front 4 (control only): the skill base changed (installed, removed, proposals, flags, or a file altered outside the Jarbas). */
  z.object({ type: z.literal('skill_update'), reason: SkillUpdateReason }).strict(),
  /** Lote G (control only): a monitor routine saw a change (or could not finish); main speaks it when the voice is on and the chat shows the line. `text` is untrusted (it comes from a page), plain text only. */
  z.object({ type: z.literal('monitor_notice'), name: z.string().min(1).max(60), text: z.string().min(1).max(400) }).strict(),
  /**
   * Control only, and main delivers it to the main window alone: the brain proposed a commit message for a session (`propor_commit`).
   * It fills the message box of that session's Mudanças panel; it commits nothing. `message` is the brain's text, never trusted.
   */
  z.object({ type: z.literal('git_proposal'), sessionId: z.string().min(1).max(200), message: z.string().min(1).max(2000) }).strict(),
  /**
   * Control only, and main delivers it to the windows that host the dialogs (canvas/island and the dialogs window): the brain asked to open
   * one of Jarbas's own screens (`abrir_tela`; ids from the fixed SCREEN_IDS list). It shows UI and changes nothing.
   */
  z.object({ type: z.literal('open_screen'), screen: ScreenId, connectionId: OpenScreen.shape.connectionId }).strict(),
  /** A bridge wait started or ended (control clients only like every bridge_* push). Codes and ids only, never text. */
  z.object({ type: z.literal('bridge_wait'), wait: BridgeWait }).strict(),
  /** A Grok Bot answer arrived or expired (control only). Metadata; the text is read with grok_read. */
  z.object({ type: z.literal('grok_reply'), reply: GrokReplyView }).strict(),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

export const Health = z.object({
  uptimeMs: z.number().int(),
  activeSessions: z.number().int(),
  lastSeq: z.number().int(),
  protocolVersion: z.number().int(),
  /** Plan 3S-1: the number of schema migrations this daemon knows (a backup with a higher user_version is refused). */
  schemaVersion: z.number().int().nonnegative().optional(),
  /** Bytes of the daemon's log files (`<dataDir>/logs/jarbasd*.log`), which rotate at a fixed cap. */
  logBytes: z.number().int().nonnegative().optional(),
});
export type Health = z.infer<typeof Health>;

export const ReplayPage = z.object({ events: z.array(StoredEvent), hasMore: z.boolean() });
export type ReplayPage = z.infer<typeof ReplayPage>;

/** Result of `pair_request`. */
export const PairStarted = z.object({ expiresAt: z.number().int() });
export type PairStarted = z.infer<typeof PairStarted>;

/** Result of `pair_confirm`: a new control credential (keep it in memory only). */
export const PairConfirmed = z.object({ controlToken: z.string().min(43).max(128) });
export type PairConfirmed = z.infer<typeof PairConfirmed>;

/** Daemon answers to pair_request / pair_confirm that mean "locked out" (clients match them exactly). */
export const PAIR_LOCKED = 'pareamento bloqueado por excesso de tentativas; tente novamente em alguns minutos';
export const PAIR_DISABLED = 'pareamento desativado por excesso de tentativas até o Jarbas reiniciar';
