import type { PermissionDecision, SessionEvent, SessionInfo } from '@jarbas/protocol';

/**
 * Bridge between the SessionManager and one running agent/process.
 *
 * Permissions: adapters never self-approve. Every tool permission must be surfaced as a
 * `permission_request` event and the adapter must wait for `respondPermission()`. Only the manager
 * produces `permission_resolved`; an adapter that emits it is treated as faulty and its session fails.
 */
export interface SessionAdapter {
  start(): Promise<void>;
  /** Optional: re-attach to a previous run using state from `resumeState()`. */
  resume?(state: string, opts?: { initialPrompt?: string }): Promise<void>;
  send(text: string): Promise<void>;
  /** Optional: raw keystrokes for terminal-backed sessions (no newline added). */
  sendRaw?(data: string): Promise<void>;
  /** Optional: resizes the terminal of terminal-backed sessions. */
  resize?(cols: number, rows: number): void | Promise<void>;
  /** Delivers the manager's decision (by deterministic rule or by the user) for a `permission_request`. */
  respondPermission(requestId: string, decision: PermissionDecision): Promise<void>;
  /** Must be idempotent and safe to call after the adapter has already exited (the manager may call it again on terminal transitions). */
  stop(reason: string): Promise<void>;
  onEvent(listener: (e: SessionEvent) => void): () => void;
  /** Opaque state persisted by the manager to allow resume after a daemon restart. */
  resumeState(): string | undefined;
  /**
   * Optional: the manager installs a guard the adapter must consult right before submitting typed input
   * (e.g. the delayed Enter of a terminal). It returns false while a permission ask is open: an Enter
   * typed then could answer the agent's own approval prompt, and only the user may approve.
   */
  setSubmitGuard?(canSubmit: () => boolean): void;
  /** True when the adapter already delivers `SessionInfo.initialPrompt` at launch (e.g. as a CLI argument); the manager then does not send it. */
  readonly deliversInitialPrompt?: boolean;
  /** Optional: the agent's own session id (e.g. Claude's, reported by its hooks), typically used as resume state. */
  noteExternalSessionId?(id: string): void;
}

export interface AdapterFactory {
  create(info: SessionInfo): SessionAdapter;
  /**
   * Optional, checked before a NEW session's row exists: a PT-BR sentence saying why this preset cannot start on this
   * machine (its program is not installed), or undefined when it can. The manager refuses the spawn with that sentence
   * instead of opening a session that only fails.
   */
  preflight?(info: Pick<SessionInfo, 'kind' | 'preset'>): Promise<string | undefined>;
}
