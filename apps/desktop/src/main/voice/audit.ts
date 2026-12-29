import { VOICE_EVENT_DETAIL, type VoiceEventDetail, VoiceEventName } from '@jarbas/protocol';
import type { Log } from '../layout-store';

/** The names the voice code audits with (the controller's, the service's own, and Plan 3R's routines). */
export type VoiceAuditName = 'voice_wake' | 'voice_wake_reject' | 'voice_turn' | 'voice_spoken' | 'voice_engine' | 'voice_local_command' | 'voice_setup' | 'voice_routine';

export type VoiceEventOut = { [E in VoiceEventName]: { event: E; detail: VoiceEventDetail[E] } }[VoiceEventName];

/**
 * A controller/service audit call as the protocol's `voice_event` (ledger R1): `voice_<event>` → `<event>`, the detail
 * checked against the strict per-event schema (enums and non-negative integers only — never text, paths or audio).
 * Anything else: undefined (dropped).
 */
export function voiceEventOf(name: string, detail: unknown): VoiceEventOut | undefined {
  if (typeof name !== 'string' || !name.startsWith('voice_')) return undefined;
  const ev = VoiceEventName.safeParse(name.slice('voice_'.length));
  if (!ev.success) return undefined;
  const d = VOICE_EVENT_DETAIL[ev.data].safeParse(detail);
  return d.success ? ({ event: ev.data, detail: d.data } as VoiceEventOut) : undefined;
}

/** Events kept while the daemon is unreachable or its budget is spent (the oldest dropped beyond it). */
export const VOICE_AUDIT_QUEUE_MAX = 100;
/**
 * The daemon takes 60 voice_event per minute and connection and discards the rest (one `voice_event_dropped`, without a
 * count), so main never sends more than that in any window: the excess waits here. The extra second absorbs delivery jitter.
 */
export const VOICE_AUDIT_SEND_MAX = 60;
export const VOICE_AUDIT_SEND_WINDOW_MS = 61_000;
/** When each recent event was sent, per connection (`channel`): the voice and the routines share one, so one budget. */
const SENT = new WeakMap<object, number[]>();

export interface VoiceAuditSinkOptions {
  /** Bridge.voiceEvent: control connection only; rejects when not connected. */
  send<E extends VoiceEventName>(event: E, detail: VoiceEventDetail[E]): Promise<void>;
  /** Whether a rejection means "not connected" (queue it) rather than "refused" (drop it). Default: every rejection drops. */
  retryable?(e: unknown): boolean;
  log?: Log;
  /** The connection the events go through (the bridge): sinks with the same one share its budget. */
  channel?: object;
  /** Tests: the clock and the timer of the paced flush. */
  now?(): number;
  schedule?(fn: () => void, ms: number): void;
}

/**
 * The voice audit (spec §5, ledger R1): NO local file. Every event goes to the daemon as `voice_event` through main's own
 * control client, and the daemon audits it as `voice_<event>` — one audit trail. While disconnected the events wait in
 * a bounded queue (VOICE_AUDIT_QUEUE_MAX, oldest dropped), flushed in order when the control connection opens, never
 * faster than the daemon accepts them (VOICE_AUDIT_SEND_MAX per window).
 */
export class VoiceAuditSink {
  readonly #o: VoiceAuditSinkOptions;
  readonly #queue: VoiceEventOut[] = [];
  readonly #sent: number[];
  #flushing = false;
  #waiting = false;
  #dropped = 0;

  constructor(o: VoiceAuditSinkOptions) {
    this.#o = o;
    const channel = o.channel ?? this;
    this.#sent = SENT.get(channel) ?? [];
    SENT.set(channel, this.#sent);
  }

  get queued(): number {
    return this.#queue.length;
  }

  /** False when the entry is not a valid voice event (it is dropped, never sent). */
  record(name: string, detail: unknown): boolean {
    const ev = voiceEventOf(name, detail);
    if (!ev) {
      this.#o.log?.('voice: audit entry refused', { name: typeof name === 'string' ? name.slice(0, 40) : typeof name });
      return false;
    }
    this.#enqueue(ev);
    void this.flush();
    return true;
  }

  /** Sends what is queued, in order; stops (keeping the rest) at the first "not connected" or when the budget is spent. */
  async flush(): Promise<void> {
    if (this.#flushing) return;
    this.#flushing = true;
    try {
      while (this.#queue.length > 0) {
        const now = (this.#o.now ?? Date.now)();
        while (this.#sent.length > 0 && now - this.#sent[0]! >= VOICE_AUDIT_SEND_WINDOW_MS) this.#sent.shift();
        if (this.#sent.length >= VOICE_AUDIT_SEND_MAX) {
          this.#later(this.#sent[0]! + VOICE_AUDIT_SEND_WINDOW_MS - now);
          return;
        }
        this.#sent.push(now);
        // taken off first: records arriving while it is in flight may push the queue to its bound
        const ev = this.#queue.shift()!;
        try {
          await this.#o.send(ev.event, ev.detail as never);
        } catch (e) {
          if (this.#o.retryable?.(e) === true) {
            // it never reached the daemon: the budget is not spent
            const i = this.#sent.lastIndexOf(now);
            if (i >= 0) this.#sent.splice(i, 1);
            // back at the head, unless newer events already filled the queue (then it is the oldest: dropped)
            if (this.#queue.length < VOICE_AUDIT_QUEUE_MAX) this.#queue.unshift(ev);
            else this.#countDrop();
            return;
          }
          this.#o.log?.('voice: audit event refused by the daemon', { event: ev.event, error: e instanceof Error ? e.message.slice(0, 200) : 'erro' });
        }
      }
    } finally {
      this.#flushing = false;
    }
  }

  /** One pending timer, never one per record; it does not keep the process alive. */
  #later(ms: number): void {
    if (this.#waiting) return;
    this.#waiting = true;
    const schedule = this.#o.schedule ?? ((fn: () => void, wait: number) => void setTimeout(fn, wait).unref?.());
    schedule(() => {
      this.#waiting = false;
      void this.flush();
    }, ms);
  }

  #enqueue(ev: VoiceEventOut): void {
    if (this.#queue.length >= VOICE_AUDIT_QUEUE_MAX) {
      this.#queue.shift();
      this.#countDrop();
    }
    this.#queue.push(ev);
  }

  #countDrop(): void {
    this.#dropped++;
    if (this.#dropped === 1 || this.#dropped % VOICE_AUDIT_QUEUE_MAX === 0) this.#o.log?.('voice: audit queue full; oldest events dropped', { dropped: this.#dropped });
  }
}
