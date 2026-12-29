import type { PermissionDecision, SessionEvent, SessionInfo } from '@jarbas/protocol';
import type { AdapterFactory, SessionAdapter } from '../adapter';

export interface FakeAdapterOptions {
  failStart?: boolean;
  resumable?: boolean;
  echo?: boolean;
  failRespond?: boolean;
  failSend?: boolean;
  failResume?: boolean;
  /** resume() exists but resumeState() reports nothing (the claude adapter before any hook). */
  silentState?: boolean;
  /** resumeState() is the agent's own id once a hook reported it (the claude adapter); nothing before. */
  hookState?: boolean;
  /** Like a preset that passes the initial prompt as a CLI argument (claude): the manager does not type it. */
  deliversInitialPrompt?: boolean;
}

export class FakeAdapter implements SessionAdapter {
  readonly sent: string[] = [];
  readonly rawSent: string[] = [];
  readonly resizes: Array<{ cols: number; rows: number }> = [];
  readonly permissionResponses: Array<{ requestId: string; decision: PermissionDecision }> = [];
  started = false;
  stoppedWith: string | null = null;
  resumedWith: string | null = null;
  externalSessionId: string | null = null;
  resume?: (state: string, opts?: { initialPrompt?: string }) => Promise<void>;
  /** The one-shot request handed over at the last resume (the brain resuming by name). */
  resumedPrompt: string | null = null;
  deliversInitialPrompt?: boolean;
  private readonly listeners = new Set<(e: SessionEvent) => void>();

  constructor(
    readonly info: SessionInfo,
    private readonly opts: FakeAdapterOptions = {},
  ) {
    if (opts.deliversInitialPrompt) this.deliversInitialPrompt = true;
    if (opts.resumable !== false) {
      this.resume = async (state, o) => {
        if (opts.failResume) throw new Error('fake resume failure');
        this.resumedWith = state;
        this.resumedPrompt = o?.initialPrompt ?? null;
      };
    }
  }

  async start(): Promise<void> {
    if (this.opts.failStart) throw new Error('fake start failure');
    this.started = true;
  }

  async send(text: string): Promise<void> {
    if (this.opts.failSend) throw new Error('fake send failure');
    this.sent.push(text);
    if (this.opts.echo) this.emit({ type: 'output', stream: 'assistant', text: `echo: ${text}` });
  }

  async sendRaw(data: string): Promise<void> {
    if (this.opts.failSend) throw new Error('fake send failure');
    this.rawSent.push(data);
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
  }

  async respondPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    if (this.opts.failRespond) throw new Error('fake respond failure');
    this.permissionResponses.push({ requestId, decision });
  }

  async stop(reason: string): Promise<void> {
    this.stoppedWith = reason;
  }

  onEvent(listener: (e: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  noteExternalSessionId(id: string): void {
    this.externalSessionId = id;
  }

  resumeState(): string | undefined {
    if (this.opts.hookState) return this.externalSessionId ?? undefined;
    return this.opts.resumable === false || this.opts.silentState ? undefined : `fake-state-${this.info.id}`;
  }

  emit(e: SessionEvent): void {
    for (const l of this.listeners) l(e);
  }
}

export class FakeAdapterFactory implements AdapterFactory {
  readonly created: FakeAdapter[] = [];
  /** Options applied to the next created adapter only. */
  nextOptions: FakeAdapterOptions | undefined;

  /** Presets whose program "is not installed": `preflight` says so (a PT-BR sentence). */
  readonly missing = new Set<string>();

  constructor(private readonly opts: FakeAdapterOptions = {}) {}

  async preflight(info: Pick<SessionInfo, 'kind' | 'preset'>): Promise<string | undefined> {
    return this.missing.has(info.preset) ? `o programa "${info.preset}" não está instalado neste computador` : undefined;
  }

  create(info: SessionInfo): FakeAdapter {
    const adapter = new FakeAdapter(info, this.nextOptions ?? this.opts);
    this.nextOptions = undefined;
    this.created.push(adapter);
    return adapter;
  }

  last(): FakeAdapter {
    const a = this.created.at(-1);
    if (!a) throw new Error('no adapter created');
    return a;
  }
}
