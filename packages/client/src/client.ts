import { type ClientMessageInput, PROTOCOL_VERSION, ReplayPage, ServerMessage } from '@jarbas/protocol';
import WebSocket from 'ws';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type ClientRequest = DistributiveOmit<ClientMessageInput, 'reqId'>;
export type Push = Exclude<ServerMessage, { type: 'response' | 'error_response' }>;
export type ClientState = 'connecting' | 'open' | 'closed';

export interface JarbasClientOptions {
  port: number;
  /** Used only for the handshake header; never logged, serialised or exposed. */
  token: string;
  /** Every non-response server message. `event` pushes arrive in seq order, without duplicates. */
  onPush(msg: ServerMessage): void;
  onState(s: ClientState): void;
  /** Default 15 s. */
  requestTimeoutMs?: number;
  /** Reconnect with backoff after a drop and replay what was missed. Default false. */
  reconnect?: boolean;
  /** Backoff bounds (default 500 ms to 10 s). Mostly for tests. */
  reconnectDelayMs?: { initial: number; max: number };
  /** Called after a reconnect finished replaying (state is already 'open'). */
  onReconnected?(): void;
  /** Safety bounds for one replay attempt (defaults: 10 000 buffered live events, 8 MiB, 200 pages). */
  replayLimits?: { bufferEvents?: number; bufferBytes?: number; pages?: number };
  /**
   * Continue where a previous client stopped (daemon restart, a new credential): the first connection replays every
   * event after this seq before `connect()` resolves, instead of starting at the daemon's current seq. When the
   * daemon's `lastSeq` is below it (its event database was reset), nothing is replayed, the stream starts at the
   * daemon's seq and `onSeqReset` is called. A failed catch-up rejects `connect()`.
   */
  sinceSeq?: number;
  onSeqReset?(): void;
  /**
   * A catch-up reached its page cap: the events with `afterSeq < seq <= untilSeq` were skipped (never delivered) and the
   * client stays connected, streaming from there.
   */
  onReplayGap?(gap: { afterSeq: number; untilSeq: number }): void;
}

const REPLAY_PAGE = 1000;
const DEFAULT_BUFFER_EVENTS = 10_000;
const DEFAULT_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_REPLAY_PAGES = 200;
const LOST = 'conexão perdida';

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

type EventPush = Extract<Push, { type: 'event' }>;

/**
 * WebSocket client for the Jarbas daemon. With `reconnect`, after a drop it reconnects with backoff and replays the events
 * it missed (paged, from the last seq seen) before reporting `open`, so consumers see each event exactly once, in order.
 * In-flight requests are never re-sent: they reject with "conexão perdida".
 *
 * Only `event` pushes are replayed. `session_update` and `brain_*` pushes missed while disconnected are lost, so consumers
 * must re-list sessions / brain requests when `onReconnected` fires.
 */
export class JarbasClient {
  readonly #port: number;
  readonly #token: string;
  readonly #onPush: (m: ServerMessage) => void;
  readonly #onState: (s: ClientState) => void;
  readonly #timeoutMs: number;
  readonly #reconnect: boolean;
  readonly #delay: { initial: number; max: number };
  readonly #onReconnected: (() => void) | undefined;
  readonly #sinceSeq: number | undefined;
  readonly #onSeqReset: (() => void) | undefined;
  readonly #onReplayGap: JarbasClientOptions['onReplayGap'];
  readonly #maxBufEvents: number;
  readonly #maxBufBytes: number;
  readonly #maxPages: number;
  #bufBytes = 0;
  #overflow = false;
  #stale = 0;
  #connectReject: ((e: Error) => void) | undefined;

  #ws: WebSocket | undefined;
  #state: ClientState | undefined;
  #counter = 0;
  readonly #pending = new Map<string, Pending>();
  #lastSeq = 0;
  #invalid = 0;
  #userClosed = false;
  #everOpened = false;
  #attempt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #replaying = false;
  readonly #buffer = new Map<number, EventPush>();

  constructor(opts: JarbasClientOptions) {
    this.#port = opts.port;
    this.#token = opts.token;
    this.#onPush = opts.onPush;
    this.#onState = opts.onState;
    this.#timeoutMs = opts.requestTimeoutMs ?? 15_000;
    this.#reconnect = opts.reconnect ?? false;
    this.#delay = opts.reconnectDelayMs ?? { initial: 500, max: 10_000 };
    this.#onReconnected = opts.onReconnected;
    this.#sinceSeq = opts.sinceSeq !== undefined && Number.isInteger(opts.sinceSeq) && opts.sinceSeq > 0 ? opts.sinceSeq : undefined;
    this.#onSeqReset = opts.onSeqReset;
    this.#onReplayGap = opts.onReplayGap;
    this.#maxBufEvents = opts.replayLimits?.bufferEvents ?? DEFAULT_BUFFER_EVENTS;
    this.#maxBufBytes = opts.replayLimits?.bufferBytes ?? DEFAULT_BUFFER_BYTES;
    this.#maxPages = opts.replayLimits?.pages ?? DEFAULT_REPLAY_PAGES;
  }

  /** Highest event seq delivered so far (0 if none). */
  lastSeq(): number {
    return this.#lastSeq;
  }

  /** How many incoming messages were dropped for failing validation. */
  invalidCount(): number {
    return this.#invalid;
  }

  /** Event pushes dropped because their seq had already been delivered. */
  staleCount(): number {
    return this.#stale;
  }

  /** Opens the first connection; rejects if it cannot be established or a socket already exists. */
  connect(): Promise<void> {
    if (this.#ws || this.#timer) return Promise.reject(new Error('já conectado'));
    this.#userClosed = false;
    return new Promise((resolve, reject) => {
      this.#connectReject = reject;
      this.#open(resolve, reject);
    });
  }

  request<T = unknown>(req: ClientRequest, timeoutMs?: number): Promise<T> {
    return this.#send(req, timeoutMs ?? this.#timeoutMs) as Promise<T>;
  }

  close(): void {
    this.#userClosed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    const ws = this.#ws;
    this.#ws = undefined;
    this.#replaying = false;
    this.#buffer.clear();
    this.#bufBytes = 0;
    this.#rejectAll('conexão fechada');
    this.#connectReject?.(new Error('connect failed: conexão fechada'));
    this.#connectReject = undefined;
    if (ws) {
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
    }
    this.#setState('closed');
  }

  #setState(s: ClientState): void {
    if (this.#state === s) return;
    this.#state = s;
    try {
      this.#onState(s);
    } catch {
      /* consumer errors must not break the client */
    }
  }

  #deliver(msg: ServerMessage): void {
    try {
      this.#onPush(msg);
    } catch {
      /* consumer errors must not break the client */
    }
  }

  #rejectAll(message: string): void {
    for (const p of this.#pending.values()) p.reject(new Error(message));
    this.#pending.clear();
  }

  #open(resolve?: () => void, reject?: (e: Error) => void): void {
    if (this.#userClosed) return;
    this.#setState('connecting');
    const ws = new WebSocket(`ws://127.0.0.1:${this.#port}`, {
      headers: { authorization: `Bearer ${this.#token}`, 'x-jarbas-protocol': String(PROTOCOL_VERSION) },
    });
    this.#ws = ws;
    const isReconnect = this.#everOpened;
    let opened = false;

    ws.on('message', (data) => {
      if (this.#ws === ws) this.#onMessage(data.toString());
    });
    ws.on('error', (e) => {
      if (!opened) reject?.(new Error(`connect failed: ${e.message}`));
    });
    ws.on('close', () => {
      if (this.#ws !== ws) return;
      this.#ws = undefined;
      this.#replaying = false;
      this.#buffer.clear();
      this.#bufBytes = 0;
      this.#rejectAll(LOST);
      this.#setState('closed');
      if (!opened) reject?.(new Error('connect failed: connection closed'));
      // A first connection that never opened is reported to connect()'s caller, not retried.
      if (this.#reconnect && !this.#userClosed && (opened || isReconnect)) this.#scheduleReconnect();
    });
    ws.on('open', () => {
      opened = true;
      this.#everOpened = true;
      if (isReconnect) {
        this.#replaying = true;
        this.#overflow = false;
        void this.#replayThenOpen(ws, false);
      } else if (this.#sinceSeq !== undefined) {
        // Buffer live events from now on: they must not move lastSeq past the gap being replayed.
        this.#replaying = true;
        this.#overflow = false;
        void this.#resumeThenOpen(ws, this.#sinceSeq).then((ok) => {
          this.#connectReject = undefined;
          if (ok && this.#ws === ws && ws.readyState === WebSocket.OPEN) return resolve?.();
          reject?.(new Error('connect failed: could not catch up'));
          this.close(); // reported to connect()'s caller, not retried in the background
        });
      } else {
        void this.#baselineThenOpen(ws).then(() => {
          this.#connectReject = undefined;
          if (this.#ws === ws && ws.readyState === WebSocket.OPEN) resolve?.();
          else reject?.(new Error('connect failed: connection closed'));
        });
      }
    });
  }

  #scheduleReconnect(): void {
    const wait = Math.min(this.#delay.initial * 2 ** this.#attempt, this.#delay.max);
    this.#attempt++;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#open();
    }, wait);
  }

  /** First connection: remember where the stream is, so a later reconnect replays only what was missed. */
  async #baselineThenOpen(ws: WebSocket): Promise<void> {
    if (this.#reconnect) {
      try {
        const h = (await this.#send({ type: 'health' }, this.#timeoutMs)) as { lastSeq?: unknown };
        if (typeof h.lastSeq === 'number' && Number.isInteger(h.lastSeq) && h.lastSeq > this.#lastSeq && this.#ws === ws) this.#lastSeq = h.lastSeq;
      } catch {
        /* a reconnect then replays from 0 or from the live events seen */
      }
    }
    if (this.#ws === ws) this.#setState('open');
  }

  /** First connection with `sinceSeq`: replay from it, unless the daemon's sequence restarted below it. */
  async #resumeThenOpen(ws: WebSocket, sinceSeq: number): Promise<boolean> {
    let daemonSeq: number;
    try {
      const h = (await this.#send({ type: 'health' }, this.#timeoutMs)) as { lastSeq?: unknown };
      if (typeof h?.lastSeq !== 'number' || !Number.isInteger(h.lastSeq) || h.lastSeq < 0) throw new Error('invalid health');
      daemonSeq = h.lastSeq;
    } catch {
      if (this.#ws === ws) ws.terminate();
      return false;
    }
    if (this.#ws !== ws) return false;
    if (daemonSeq >= sinceSeq) {
      if (sinceSeq > this.#lastSeq) this.#lastSeq = sinceSeq;
      return this.#replayThenOpen(ws, true);
    }
    // The event database was reset: the old numbering is meaningless; start at the daemon's.
    this.#lastSeq = daemonSeq;
    this.#replaying = false;
    const rest = [...this.#buffer.values()].sort((a, b) => a.stored.seq - b.stored.seq);
    this.#buffer.clear();
    this.#bufBytes = 0;
    try {
      this.#onSeqReset?.();
    } catch {
      /* consumer errors must not break the client */
    }
    for (const m of rest) this.#deliverEvent(m);
    this.#setState('open');
    return true;
  }

  async #replayThenOpen(ws: WebSocket, first: boolean): Promise<boolean> {
    try {
      for (let pages = 0; ; pages++) {
        if (pages >= this.#maxPages) {
          if (!(await this.#skipGap(ws))) return false;
          break;
        }
        const raw = await this.#send({ type: 'replay', sinceSeq: this.#lastSeq, limit: REPLAY_PAGE }, this.#timeoutMs);
        if (this.#ws !== ws) return false;
        const page = ReplayPage.safeParse(raw);
        if (!page.success) {
          this.#invalid++;
          throw new Error('invalid replay page');
        }
        const before = this.#lastSeq;
        for (const stored of [...page.data.events].sort((a, b) => a.seq - b.seq)) this.#deliverEvent({ type: 'event', stored });
        if (!page.data.hasMore) break;
        if (this.#lastSeq === before) throw new Error('replay made no progress');
      }
    } catch {
      // Lost connection: the close handler reconnects. Any other failure: force a fresh attempt rather than leave a gap.
      if (this.#ws === ws) ws.terminate();
      return false;
    }
    if (this.#ws !== ws) return false;
    if (this.#overflow) {
      ws.terminate();
      return false;
    }
    this.#replaying = false;
    const rest = [...this.#buffer.values()].sort((a, b) => a.stored.seq - b.stored.seq);
    this.#buffer.clear();
    this.#bufBytes = 0;
    for (const m of rest) this.#deliverEvent(m);
    this.#attempt = 0;
    this.#setState('open');
    if (first) return true;
    try {
      this.#onReconnected?.();
    } catch {
      /* consumer errors must not break the client */
    }
    return true;
  }

  /** Gives up on the rest of a replay: moves to where the live events are and reports what was left out. */
  async #skipGap(ws: WebSocket): Promise<boolean> {
    const h = (await this.#send({ type: 'health' }, this.#timeoutMs)) as { lastSeq?: unknown };
    if (this.#ws !== ws) return false;
    if (typeof h?.lastSeq !== 'number' || !Number.isInteger(h.lastSeq)) throw new Error('invalid health');
    // live events already buffered are delivered, not skipped
    const untilSeq = this.#buffer.size > 0 ? Math.min(...this.#buffer.keys()) - 1 : h.lastSeq;
    const afterSeq = this.#lastSeq;
    if (untilSeq <= afterSeq) return true;
    this.#lastSeq = untilSeq;
    try {
      this.#onReplayGap?.({ afterSeq, untilSeq });
    } catch {
      /* consumer errors must not break the client */
    }
    return true;
  }

  /** Delivers an event push unless its seq was already delivered. */
  #deliverEvent(msg: EventPush): void {
    if (msg.stored.seq <= this.#lastSeq) {
      this.#stale++;
      return;
    }
    this.#lastSeq = msg.stored.seq;
    this.#deliver(msg);
  }

  #onMessage(text: string): void {
    let msg: ServerMessage;
    try {
      const parsed = ServerMessage.safeParse(JSON.parse(text));
      if (!parsed.success) {
        this.#invalid++;
        return;
      }
      msg = parsed.data;
    } catch {
      this.#invalid++;
      return;
    }
    if (msg.type === 'response' || msg.type === 'error_response') {
      const p = this.#pending.get(msg.reqId);
      if (!p) return;
      this.#pending.delete(msg.reqId);
      if (msg.type === 'response') p.resolve(msg.result);
      else p.reject(new Error(msg.error));
      return;
    }
    if (msg.type === 'event') {
      if (this.#replaying) {
        if (msg.stored.seq <= this.#lastSeq || this.#buffer.has(msg.stored.seq)) this.#stale++;
        else {
          this.#buffer.set(msg.stored.seq, msg);
          this.#bufBytes += text.length;
          if (this.#buffer.size > this.#maxBufEvents || this.#bufBytes > this.#maxBufBytes) {
            // Too much live traffic while replaying: abandon this attempt; the next one resumes from lastSeq.
            this.#buffer.clear();
            this.#bufBytes = 0;
            this.#overflow = true;
            this.#ws?.terminate();
          }
        }
      } else this.#deliverEvent(msg);
      return;
    }
    this.#deliver(msg);
  }

  #send(req: ClientRequest, timeoutMs: number): Promise<unknown> {
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(LOST));
    const reqId = `c${++this.#counter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(reqId);
        reject(new Error(`request ${req.type} timed out`));
      }, timeoutMs);
      this.#pending.set(reqId, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      try {
        ws.send(JSON.stringify({ ...req, reqId }));
      } catch (e) {
        clearTimeout(timer);
        this.#pending.delete(reqId);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }
}

