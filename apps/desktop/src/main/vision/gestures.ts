import type { ServerMessage } from '@jarbas/protocol';
import type { VisionGesture } from '../../shared/vision-ipc';
import { GESTURE_HOLD_MS } from '../../vision/logic';

/** What a refused thumbs-up says (PT-BR): the card needs the real click. */
export const THUMB_REFUSED_NOTICE = 'Gesto não confirma isso; use o clique';

/** The pending cards main has seen (brain requests, permission cards, memory proposals) and whether each can be answered by voice at all. */
interface Pending {
  /** When main first saw the card (ms): a card that appeared during the gesture's own hold, or that has sat for long, is not confirmed by a thumb. */
  seenAt: number;
  /** The visible #N: absent for a card with no number. */
  number?: number;
  /** Destructive, `careful`, or a memory proposal: only the click on the card confirms it. */
  clickOnly: boolean;
}

/** A thumbs-up confirms a card only after the gesture's hold plus this margin since main saw it (the user must have SEEN the card first)... */
export const THUMB_MIN_AGE_MS = GESTURE_HOLD_MS + 500;
/** ...and only while it is fresh: the same window the daemon gives the bare voice "sim" (BARE_FRESH_MS in jarbasd/src/server.ts). */
export const THUMB_MAX_AGE_MS = 120_000;

export type ThumbDecision = { kind: 'confirm'; number: number } | { kind: 'refuse'; reason: 'none' | 'many' | 'click_only' | 'too_new' | 'stale' };

/**
 * Follows the card pushes of the control connection so a thumbs-up can be judged: it confirms ONLY when exactly one card is
 * open and that card is neither destructive/`careful` nor a memory proposal. It is a second lock: the answer travels as the
 * spoken `confirmo N` (the same path as the bare voice "sim"), which the daemon again refuses for a card with risk.
 */
export class PendingCards {
  readonly #cards = new Map<string, Pending>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /**
   * Feed every server push; unrelated messages are ignored. `seeded`: the card comes from the list read at connect (it may have
   * been waiting for hours), so its age is the card's own `createdAt`; a live push is stamped with main's clock.
   */
  onPush(msg: ServerMessage, seeded = false): void {
    const seen = (createdAt: number): number => (seeded ? Math.min(createdAt, this.#now()) : this.#now());
    switch (msg.type) {
      case 'brain_request':
        this.#put(`b:${msg.request.id}`, { seenAt: seen(msg.request.createdAt), clickOnly: msg.request.risk !== undefined || msg.request.careful === true || msg.request.reviewOnly === true, ...(msg.request.number !== undefined ? { number: msg.request.number } : {}) });
        return;
      case 'brain_request_resolved':
        this.#cards.delete(`b:${msg.requestId}`);
        return;
      case 'permission_card':
        this.#put(`p:${msg.card.id}`, { seenAt: seen(msg.card.createdAt), clickOnly: msg.card.risk !== undefined || msg.card.careful === true, number: msg.card.number });
        return;
      case 'permission_card_resolved':
        this.#cards.delete(`p:${msg.requestId}`);
        return;
      case 'memory_proposal':
        // a spoken confirmation never applies to a memory proposal
        this.#put(`m:${msg.proposal.id}`, { seenAt: this.#now(), clickOnly: true });
        return;
      case 'memory_proposal_resolved':
        this.#cards.delete(`m:${msg.id}`);
        return;
      default:
        return;
    }
  }

  /** The connection dropped: what was pending is unknown, so nothing is. */
  clear(): void {
    this.#cards.clear();
  }

  get count(): number {
    return this.#cards.size;
  }

  /** Is a card with this visible number still waiting? */
  hasNumber(n: number): boolean {
    for (const c of this.#cards.values()) if (c.number === n) return true;
    return false;
  }

  decideThumbUp(): ThumbDecision {
    if (this.#cards.size === 0) return { kind: 'refuse', reason: 'none' };
    if (this.#cards.size > 1) return { kind: 'refuse', reason: 'many' };
    const only = [...this.#cards.values()][0]!;
    if (only.clickOnly || only.number === undefined) return { kind: 'refuse', reason: 'click_only' };
    const age = this.#now() - only.seenAt;
    if (age < THUMB_MIN_AGE_MS) return { kind: 'refuse', reason: 'too_new' };
    if (age > THUMB_MAX_AGE_MS) return { kind: 'refuse', reason: 'stale' };
    return { kind: 'confirm', number: only.number };
  }

  #put(key: string, p: Pending): void {
    // bounded: a flood of cards never grows this without limit (anything past 32 already makes "exactly one" false)
    if (this.#cards.size >= 32 && !this.#cards.has(key)) this.#cards.delete(this.#cards.keys().next().value as string);
    this.#cards.set(key, p);
  }
}

/** The ports a gesture may use (everything else of the app is out of reach on purpose). */
export interface GesturePorts {
  /** Open palm: stop the speech and drop an open listening turn. */
  hush(): boolean;
  /** Pointing up: open a listening turn like the wake did. */
  listen(): boolean;
  /** Thumbs up on exactly one simple card: send the spoken `confirmo N` through the voice path; resolves with the daemon's answer (its notice, if any). */
  confirm(number: number): Promise<{ notice?: string } | null | undefined | void>;
  /** Waits (the card's resolved push is what proves the confirmation took effect). */
  sleep?(ms: number): Promise<void>;
  /** What happened, in PT-BR, for the toast. */
  notice(text: string): void;
  /** The audit (codes only). */
  audit(gesture: VisionGesture, effect: 'calar' | 'ouvir' | 'confirmar' | 'recusado' | 'ignorado'): void;
}

/** Maps one accepted gesture to its effect. Never touches a card but through `confirm`, and only after PendingCards agreed. */
export async function handleGesture(gesture: VisionGesture, cards: PendingCards, p: GesturePorts): Promise<void> {
  switch (gesture) {
    case 'Open_Palm':
      if (p.hush()) {
        p.audit(gesture, 'calar');
        p.notice('Gesto: palma aberta — calei');
      } else p.audit(gesture, 'ignorado');
      return;
    case 'Pointing_Up':
      if (p.listen()) {
        p.audit(gesture, 'ouvir');
        p.notice('Gesto: indicador para cima — estou ouvindo');
      } else p.audit(gesture, 'ignorado');
      return;
    case 'Thumb_Up': {
      const d = cards.decideThumbUp();
      if (d.kind === 'confirm') {
        // the "confirmed" audit and toast are earned, not assumed: the card must really be gone, else the daemon's own notice is shown
        let answer: { notice?: string } | null | undefined | void;
        try {
          answer = await p.confirm(d.number);
        } catch {
          answer = undefined;
        }
        const sleep = p.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
        for (let i = 0; i < 15 && cards.hasNumber(d.number); i++) await sleep(100);
        if (!cards.hasNumber(d.number)) {
          p.audit(gesture, 'confirmar');
          p.notice(`Gesto: joinha — pedido #${d.number} confirmado`);
        } else {
          p.audit(gesture, 'recusado');
          p.notice(answer && typeof answer === 'object' && answer.notice ? answer.notice.slice(0, 200) : THUMB_REFUSED_NOTICE);
        }
      } else if (d.reason === 'none') p.audit(gesture, 'ignorado');
      else {
        p.audit(gesture, 'recusado');
        p.notice(THUMB_REFUSED_NOTICE);
      }
      return;
    }
  }
}
