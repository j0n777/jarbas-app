/**
 * `text` with `final: false` is intermediate narration of a turn (e.g. before a tool call); only
 * `final: true` (the turn's answer) should be spoken. A trailing intermediate text identical to the
 * final one is not emitted.
 */
export type BrainEvent =
  /**
   * `streamed: true` (only with `partialMessages`): one sentence of a text block still being generated, in order; the
   * sentences of a block concatenate to the start of the whole block, which is still emitted afterwards exactly as
   * before (`final` or not). A host that cannot use them just drops them.
   */
  | { type: 'text'; text: string; final: boolean; streamed?: true }
  | { type: 'tool'; name: string }
  /** Context size after a successful turn: input + cache tokens of the turn's `result` (rotation trigger, spec 3M §2.2). */
  | { type: 'usage'; contextTokens: number; /** The model the brain reported (init/assistant), when known: sizes the context window. */ model?: string }
  | { type: 'status'; status: 'idle' | 'thinking' | 'stopped' | 'error'; detail?: string; reason?: BrainErrorReason };

/**
 * Why a status `error` happened (set on every error status; never on the others). Hosts act on this, never on
 * the PT-BR detail text:
 * - `exited_before_init`: the process ended before a verified `system/init` (e.g. `--resume` of a conversation
 *   that no longer exists: the CLI prints "No conversation found" and exits);
 * - `exited`: the process ended after a verified init;
 * - `turn_failed`: a turn ended in error (API error, max turns…); the process is still running;
 * - `confinement`: the fail-closed confinement check did not pass (the provider stops itself);
 * - `spawn_failed`, `write_failed` (stdin), `stop_failed` (killing the tree failed).
 */
export type BrainErrorReason =
  | 'exited_before_init'
  | 'exited'
  | 'turn_failed'
  | 'confinement'
  | 'spawn_failed'
  | 'write_failed'
  | 'stop_failed';

/** Thrown by `start()` with the structured reason (hosts act on `reason`, never on the message). */
export class BrainStartError extends Error {
  constructor(
    message: string,
    readonly reason: BrainErrorReason,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'BrainStartError';
  }
}

/** A conversational brain process. Implementations must never receive tools other than the jarbas MCP ones. */
export interface BrainProvider {
  start(opts: { resumeId?: string }): Promise<void>;
  say(text: string): Promise<void>;
  /** Idempotent; kills the whole process tree. */
  stop(): Promise<void>;
  onEvent(l: (e: BrainEvent) => void): () => void;
  /** Provider session id (Claude: from the `system/init` message); usable as `resumeId`. */
  sessionId(): string | undefined;
}
