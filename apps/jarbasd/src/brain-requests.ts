import { randomBytes } from 'node:crypto';
import type { AuditActor } from '@jarbas/core';
import { BrainRequest, type ConfirmRisk, type ServerMessage } from '@jarbas/protocol';

/** How long the user has to answer a brain confirmation; below the brain's MCP_TOOL_TIMEOUT (BRAIN_MCP_TOOL_TIMEOUT_MS). */
export const BRAIN_REQUEST_TTL_MS = 4 * 60_000;

/** The notice for a spoken answer to a request with risk (the voice reads it). */
export const voiceNeedsClick = (n: number): string => `o pedido #${n} precisa do clique no botão Confirmar do cartão`;
/**
 * The fixed answer to a typed `confirmo N` on a destructive request, whether it is a brain request or a permission card.
 * It goes back at once as the `brain_say` notice: the dock writes it in the chat, and a spoken line reads it.
 */
export const DESTRUCTIVE_CLICK_ONLY = 'pedido destrutivo: só pelo clique no cartão';
/** The fixed answer to a typed `confirmo N` on a request whose long text only the card shows whole (`reviewOnly`). */
export const REVIEW_CLICK_ONLY = 'texto longo: só o clique no cartão libera este pedido';
/** The notice for a typed `confirmo N` (short or the old `destrutivo` long form) on a request with risk. */
export const typedNeedsClick = (_n: number): string => DESTRUCTIVE_CLICK_ONLY;

/** The notice for the removed typed long form `confirmo N destrutivo`, whatever N names. */
export const longFormGone = (n: number): string =>
  `"confirmo ${n} destrutivo" não existe mais: um pedido destrutivo só é liberado pelo clique no botão Confirmar do cartão (os demais, digite só "confirmo ${n}")`;

export class ConfirmationPendingError extends Error {
  constructor() {
    super('another brain confirmation is pending');
  }
}

export interface BrainRequestsOptions {
  broadcast(msg: ServerMessage): void;
  audit(actor: AuditActor, action: string, detail: Record<string, unknown>): void;
  /** Default 4 minutes. */
  timeoutMs?: number;
  now?: () => number;
  /**
   * The visible number of the next request (#N, spec 3M §5.4): the daemon passes MemoryRepo.reserveNumber, so the numbers
   * are shared with memory proposals and never reused. Absent: an in-memory counter from 1. A throw fails the ask.
   */
  nextNumber?: () => number;
}

interface Pending {
  request: BrainRequest;
  /** The whole text, when the card shows only a part of it. */
  full?: string;
  timer: NodeJS.Timeout;
  settle(approved: boolean): void;
}

/**
 * Confirmations the brain needs from the user. At most one is pending at a time; it resolves when a control
 * client answers (`brain_confirm`), or as a refusal when it expires or is cancelled (the brain went away).
 */
export class BrainRequests {
  private readonly pendingById = new Map<string, Pending>();
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private counter = 0;

  constructor(private readonly opts: BrainRequestsOptions) {
    this.timeoutMs = opts.timeoutMs ?? BRAIN_REQUEST_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  list(): BrainRequest[] {
    return [...this.pendingById.values()].map((p) => p.request);
  }

  /** The whole text of a pending request whose card shows only a part of it. */
  fullText(requestId: string): string | undefined {
    return this.pendingById.get(requestId)?.full;
  }

  hasPending(): boolean {
    return this.pendingById.size > 0;
  }

  /** The pending request showing visible number #N, if any. */
  pendingByNumber(number: number): BrainRequest | undefined {
    return [...this.pendingById.values()].find((p) => p.request.number === number)?.request;
  }

  /**
   * Shows `summary` (verbatim) to the user and resolves true only on an explicit approval. Throws
   * ConfirmationPendingError while another request is pending; an invalid request (e.g. summary too long) throws.
   * `risk`: destructive or unreadable text (only a click confirms it: typed text and voice are refused).
   * `objetivo`: the brain's declared goal, already cleaned (one line, bounded); shown apart from the risk.
   */
  ask(
    fields: { action: BrainRequest['action']; sessionId?: string; summary: string; risk?: ConfirmRisk; careful?: true; objetivo?: string; body?: string; reviewOnly?: true },
    signal?: AbortSignal,
    full?: string,
  ): Promise<boolean> {
    if (this.hasPending()) return Promise.reject(new ConfirmationPendingError());
    if (signal?.aborted) return Promise.resolve(false);
    const createdAt = this.now();
    let request: BrainRequest;
    try {
      request = BrainRequest.parse({
        id: randomBytes(16).toString('hex'),
        number: this.opts.nextNumber ? this.opts.nextNumber() : ++this.counter,
        action: fields.action,
        ...(fields.sessionId !== undefined ? { sessionId: fields.sessionId } : {}),
        ...(fields.risk !== undefined ? { risk: fields.risk } : {}),
        ...(fields.careful === true ? { careful: true as const } : {}),
        ...(fields.objetivo !== undefined ? { objetivo: fields.objetivo } : {}),
        ...(fields.body !== undefined ? { body: fields.body } : {}),
        ...(fields.reviewOnly === true ? { reviewOnly: true as const } : {}),
        summary: fields.summary,
        createdAt,
        expiresAt: createdAt + this.timeoutMs,
      });
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise<boolean>((resolve) => {
      const onAbort = () => this.finish(request.id, false, 'cancelled', 'click');
      const timer = setTimeout(() => this.finish(request.id, false, 'timeout', 'click'), this.timeoutMs);
      timer.unref();
      this.pendingById.set(request.id, {
        request,
        ...(full !== undefined ? { full } : {}),
        timer,
        settle: (approved) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(approved);
        },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      this.opts.audit('brain', 'brain_confirm_requested', {
        requestId: request.id,
        number: request.number,
        action: request.action,
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
        ...(request.risk !== undefined ? { risk: request.risk.kind } : {}),
      });
      this.opts.broadcast({ type: 'brain_request', request });
    });
  }

  /** A control client's answer (a click in the island or the console). Unknown or already resolved/expired ids are an error. */
  answer(requestId: string, approve: boolean, via: 'click' | 'remote' = 'click'): void {
    if (!this.pendingById.has(requestId)) throw new Error('unknown or expired brain request');
    this.finish(requestId, approve, 'user', via);
  }

  /**
   * `confirmo N` / `recuso N` typed in a control client (spec 3M §5.4): a PT-BR notice, or undefined when no pending
   * request has that number (the caller then tries the memory proposals: one #N space). A request with risk
   * (destructive or unreadable) is never confirmed by text, short or long form (decided 2026-11-02): only the click on
   * the card (`answer`). Refusing is safe and always works.
   */
  answerTyped(number: number, approve: boolean): string | undefined {
    return this.answerTypedResult(number, approve)?.notice;
  }

  /**
   * answerTyped, plus whether the answer took effect (`applied` false: an approval was refused because the request has
   * risk or is `reviewOnly`). `via` 'voice' (Plan 3B): a spoken answer never applies to such a request (the caller already refused it;
   * this method refuses it again) and `via` is recorded in brain_confirm_resolved.
   */
  answerTypedResult(
    number: number,
    approve: boolean,
    via: 'typed' | 'voice' = 'typed',
  ): { notice: string; applied: boolean } | undefined {
    const p = [...this.pendingById.values()].find((x) => x.request.number === number);
    if (!p) return undefined;
    const clickOnly = p.request.risk !== undefined || p.request.reviewOnly === true;
    if (via === 'voice' && clickOnly) return { notice: voiceNeedsClick(number), applied: false };
    if (approve && clickOnly) return { notice: p.request.risk !== undefined ? typedNeedsClick(number) : REVIEW_CLICK_ONLY, applied: false };
    this.finish(p.request.id, approve, 'user', via);
    return { notice: approve ? `pedido #${number} confirmado` : `pedido #${number} recusado`, applied: true };
  }

  /** Refuses every pending request (shutdown). */
  cancelAll(): void {
    for (const id of [...this.pendingById.keys()]) this.finish(id, false, 'cancelled', 'click');
  }

  private finish(requestId: string, approved: boolean, by: 'user' | 'timeout' | 'cancelled', via: 'click' | 'typed' | 'voice' | 'remote'): void {
    const p = this.pendingById.get(requestId);
    if (!p) return;
    this.pendingById.delete(requestId);
    clearTimeout(p.timer);
    this.opts.audit(by === 'user' ? 'user' : 'system', 'brain_confirm_resolved', {
      requestId,
      number: p.request.number,
      approved,
      by,
      ...(by === 'user' ? { via } : {}),
    });
    // The wire protocol only knows user/timeout: a cancellation is an expiry the user did not answer.
    this.opts.broadcast({ type: 'brain_request_resolved', requestId, approved, by: by === 'user' ? 'user' : 'timeout' });
    p.settle(approved);
  }
}
