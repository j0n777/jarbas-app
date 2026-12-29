import fs from 'node:fs';
import { type BrainErrorReason, type BrainEvent, type BrainProvider, CLOSING_TURN_MARKER } from '@jarbas/brain';

/** The daemon's channel marker line (always the first line of a user message; spec wiki-e-prompt §4). */
export const CHANNEL_MARKER = /\[sistema Jarbas: canal [^\]\n]+\]\n/;

export const FAKE_SUMMARY = 'Objetivo: teste · Decisões: nenhuma · Progresso: ok · Próximos passos: nenhum · Contexto crítico: nenhum';

/** A controllable stand-in for ClaudeBrainProvider (never spawns anything). */
export class FakeBrain implements BrainProvider {
  readonly listeners = new Set<(e: BrainEvent) => void>();
  /** Texts as the user wrote them (what the provider got, minus the channel marker line). */
  readonly said: string[] = [];
  /** Texts exactly as the provider got them (marker included). */
  readonly saidRaw: string[] = [];
  startedWith: { resumeId?: string } | undefined;
  mcpAtStart: string | undefined;
  stopped = 0;
  sid: string | undefined;
  /** Makes say() reject after emitting this status error (simulates the process dying before init). */
  dieOnSay: { reason: BrainErrorReason; detail: string } | undefined;
  /** Makes start() throw this. */
  failStart: Error | undefined;
  /** Answer to the closing turn (emitted on the next tick); undefined: the closing turn is never answered. */
  closingAnswer: string | undefined = FAKE_SUMMARY;

  constructor(readonly cfg: { workDir: string; mcpConfigPath: string; systemPrompt: string; model?: string; external?: { keys: string[]; allowedTools: string[]; permissionPromptTool: string } }) {}

  async start(opts: { resumeId?: string }): Promise<void> {
    this.startedWith = opts;
    if (this.failStart) throw this.failStart;
    this.mcpAtStart = fs.readFileSync(this.cfg.mcpConfigPath, 'utf8');
  }

  async say(text: string): Promise<void> {
    if (this.dieOnSay !== undefined) {
      this.emit({ type: 'status', status: 'error', ...this.dieOnSay });
      throw new Error('o cérebro não está rodando');
    }
    this.saidRaw.push(text);
    this.said.push(text.replace(CHANNEL_MARKER, ''));
    this.emit({ type: 'status', status: 'thinking' });
    const answer = this.closingAnswer;
    if (text.startsWith(CLOSING_TURN_MARKER) && answer !== undefined) {
      setImmediate(() => {
        this.emit({ type: 'text', text: answer, final: true });
        this.emit({ type: 'status', status: 'idle' });
      });
    }
  }

  async stop(): Promise<void> {
    this.stopped++;
    this.emit({ type: 'status', status: 'stopped' });
  }

  onEvent(l: (e: BrainEvent) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  sessionId(): string | undefined {
    return this.sid;
  }

  emit(e: BrainEvent): void {
    for (const l of [...this.listeners]) l(e);
  }
}
