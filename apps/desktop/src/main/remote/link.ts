import { type ClientRequest, sanitize } from '@jarbas/client';
import { REMOTE_PC_ONLY, type ServerMessage } from '@jarbas/protocol';
import type { ClientLike } from '../bridge';
import { type List, type ModelEvent, RemoteModel } from './model';
import { type GatewayDeps, RemoteError } from './types';

const RETRY_MS = [500, 2000, 5000, 15_000, 30_000];
const SLOW_MS = 120_000;
const RELIST_MS = 150;

/**
 * The gateway's own connection to the daemon, with the `remote` credential only. A new connection asks for a new
 * credential (the old one dies) and lists everything again: a remote client gets no replay.
 */
export class DaemonLink {
  readonly model = new RemoteModel();
  #client: ClientLike | undefined;
  #up = false;
  #want = false;
  #generation = 0;
  #attempt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #relisting: ReturnType<typeof setTimeout> | undefined;
  readonly #due = new Set<List>();

  constructor(
    private readonly deps: Pick<GatewayDeps, 'access' | 'createClient' | 'log'>,
    private readonly changed: (event?: ModelEvent) => void,
  ) {}

  get up(): boolean {
    return this.#up;
  }

  start(): Promise<void> {
    this.#want = true;
    return this.reconnect();
  }

  stop(): void {
    this.#want = false;
    this.#drop();
  }

  #drop(): void {
    this.#generation++;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#relisting) clearTimeout(this.#relisting);
    this.#relisting = undefined;
    this.#due.clear();
    const client = this.#client;
    this.#client = undefined;
    this.#up = false;
    this.model.clear();
    client?.close();
    this.changed();
  }

  async reconnect(): Promise<void> {
    if (!this.#want) return;
    this.#drop();
    const gen = this.#generation;
    try {
      const { port, token } = await this.deps.access.open();
      if (gen !== this.#generation) return;
      const client = this.deps.createClient({
        port,
        token,
        // a drop asks for a new credential instead of reusing this one
        reconnect: false,
        onPush: (m) => {
          if (gen === this.#generation) this.#onPush(m);
        },
        onState: (s) => {
          if (gen === this.#generation && s === 'closed' && this.#up) this.#retry();
        },
      });
      this.#client = client;
      await client.connect();
      if (gen !== this.#generation) return client.close();
      this.#up = true;
      this.#attempt = 0;
      await this.refresh();
      this.changed();
    } catch (err) {
      if (gen !== this.#generation) return;
      this.deps.log('remote: could not connect to the daemon', { error: err instanceof Error ? err.name : 'unknown' });
      this.#retry();
    }
  }

  #retry(): void {
    this.#up = false;
    this.changed();
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.reconnect(), RETRY_MS[Math.min(this.#attempt++, RETRY_MS.length - 1)]);
    this.#timer.unref?.();
  }

  #onPush(m: ServerMessage): void {
    const { event, relist } = this.model.onPush(m);
    if (relist) this.relist(relist);
    this.changed(event);
  }

  note(text: string, at: number): void {
    this.model.note(text, at);
    this.changed();
  }

  /** Lists again, soon and once however many pushes asked (the daemon gives a remote connection a small budget). */
  relist(list: List): void {
    this.#due.add(list);
    this.#relisting ??= setTimeout(() => {
      this.#relisting = undefined;
      const due = [...this.#due];
      this.#due.clear();
      for (const l of due) void this.#list(...this.#query(l));
    }, RELIST_MS);
    this.#relisting.unref?.();
  }

  #query(list: List): [ClientRequest, (r: unknown) => void] {
    switch (list) {
      case 'tasks':
        return [{ type: 'list_tasks' }, (r) => this.model.setTasks(r)];
      case 'messages':
        return [{ type: 'list_messages', limit: 100 }, (r) => this.model.setMessages(r)];
      case 'permissions':
        return [{ type: 'list_permission_cards' }, (r) => this.model.setPermissions(r)];
      case 'requests':
        return [{ type: 'list_brain_requests' }, (r) => this.model.setBrainRequests(r)];
    }
  }

  async #list(req: ClientRequest, apply: (r: unknown) => void): Promise<void> {
    const client = this.#client;
    if (!client) return;
    try {
      const result = await client.request(req);
      if (client !== this.#client) return;
      apply(result);
      this.changed();
    } catch {
      /* a list this daemon cannot give stays empty */
    }
  }

  async refresh(): Promise<void> {
    await Promise.all([
      this.#list({ type: 'list_sessions' }, (r) => this.model.setSessions(r)),
      ...(['tasks', 'permissions', 'requests', 'messages'] as const).map((l) => this.#list(...this.#query(l))),
      this.deps.access.risk().then(
        (on) => void (this.model.risk = on),
        () => void (this.model.risk = false),
      ),
    ]);
  }

  /** One request for the phone. The daemon's own wording never travels back: only a code. */
  async request(req: ClientRequest): Promise<unknown> {
    const client = this.#client;
    if (!client || !this.#up) throw new RemoteError('offline');
    try {
      return await client.request(req, req.type === 'brain_say' ? SLOW_MS : undefined);
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (message.includes(REMOTE_PC_ONLY)) throw new RemoteError('pc_only');
      if (/conexão|timed out/.test(message)) throw new RemoteError('offline');
      if (message.includes('texto longo demais')) throw new RemoteError('too_long');
      if (message.includes('linha de texto simples')) throw new RemoteError('bad_request', 400, sanitize(message, 200));
      // typing refused (busy, waiting for an answer, not an agent): the daemon's sentence says why, in plain PT-BR
      if (req.type === 'send_input') throw new RemoteError('pc_only', 403, sanitize(message, 200));
      throw new RemoteError('gone');
    }
  }
}
