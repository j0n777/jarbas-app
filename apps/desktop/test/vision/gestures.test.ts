import type { BrainRequest, MemoryProposal, PermissionCard, ServerMessage } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { type GesturePorts, PendingCards, THUMB_MAX_AGE_MS, THUMB_MIN_AGE_MS, THUMB_REFUSED_NOTICE, handleGesture } from '../../src/main/vision/gestures';

const request = (id: string, number: number, extra: Partial<BrainRequest> = {}): ServerMessage => ({
  type: 'brain_request',
  request: { id, action: 'spawn_session', summary: 's', createdAt: 1, expiresAt: 2, number, ...extra } as BrainRequest,
});
const card = (id: string, number: number, extra: Partial<PermissionCard> = {}): ServerMessage => ({
  type: 'permission_card',
  card: { id, number, sessionId: 's', tool: 'Bash', summary: 'ls', style: 'decide', createdAt: 1, expiresAt: 2, ...extra } as PermissionCard,
});
const proposal = (id: number): ServerMessage => ({ type: 'memory_proposal', proposal: { id, status: 'pendente', operations: [], reason: '', createdAt: 1, expiresAt: 2, resolvedAt: null, sourceConversationId: null, untrustedContext: false } as unknown as MemoryProposal });

const T0 = 1_700_000_000_000;
/** A tracker on a fake clock; the live pushes below are stamped T0, so `clock.t` is moved past the hold margin before a thumb. */
const clock = { t: T0 };
const mk = () => {
  clock.t = T0;
  return new PendingCards(() => clock.t);
};
const ripe = () => void (clock.t += THUMB_MIN_AGE_MS + 100);

function ports(over: Partial<GesturePorts> = {}) {
  const calls: string[] = [];
  const p: GesturePorts = {
    hush: () => (calls.push('hush'), true),
    listen: () => (calls.push('listen'), true),
    confirm: async (n) => void calls.push(`confirm ${n}`),
    sleep: async () => {},
    ...over,
    notice: (t) => void calls.push(`notice: ${t}`),
    audit: (g, e) => void calls.push(`audit ${g} ${e}`),
  };
  return { p, calls };
}

describe('Thumb_Up confirms only exactly one simple card', () => {
  it('one simple brain request: confirmo N (the spoken path), audited and shown', async () => {
    const cards = mk();
    cards.onPush(request('a', 7));
    ripe();
    const { p, calls } = ports({
      confirm: async (n) => {
        calls.push(`confirm ${n}`);
        cards.onPush({ type: 'brain_request_resolved', requestId: 'a', approved: true, by: 'user' });
      },
    });
    await handleGesture('Thumb_Up', cards, p);
    expect(calls).toEqual(['confirm 7', 'audit Thumb_Up confirmar', 'notice: Gesto: joinha — pedido #7 confirmado']);
  });

  it('the "confirmed" audit and toast are earned: the card still pending after the say shows the daemon own notice and audits recusado', async () => {
    const cards = mk();
    cards.onPush(request('a', 7));
    ripe();
    const { p, calls } = ports({ confirm: async (n) => (calls.push(`confirm ${n}`), { notice: 'precisa do clique no pedido #7' }) });
    await handleGesture('Thumb_Up', cards, p);
    expect(calls).toEqual(['confirm 7', 'audit Thumb_Up recusado', 'notice: precisa do clique no pedido #7']);
  });

  it('a say that throws is a refusal with the standard notice, never "confirmado"', async () => {
    const cards = mk();
    cards.onPush(request('a', 7));
    ripe();
    const { p, calls } = ports({ confirm: async () => Promise.reject(new Error('daemon down')) });
    await handleGesture('Thumb_Up', cards, p);
    expect(calls).toEqual(['audit Thumb_Up recusado', `notice: ${THUMB_REFUSED_NOTICE}`]);
  });

  it('freshness: a card that appeared during the hold (younger than hold + 500 ms) is refused; one waiting for hours is refused; in between works', () => {
    const cards = mk();
    cards.onPush(request('a', 7));
    clock.t = T0 + THUMB_MIN_AGE_MS - 1;
    expect(cards.decideThumbUp()).toEqual({ kind: 'refuse', reason: 'too_new' });
    clock.t = T0 + THUMB_MIN_AGE_MS;
    expect(cards.decideThumbUp()).toEqual({ kind: 'confirm', number: 7 });
    clock.t = T0 + THUMB_MAX_AGE_MS;
    expect(cards.decideThumbUp()).toEqual({ kind: 'confirm', number: 7 });
    clock.t = T0 + THUMB_MAX_AGE_MS + 1;
    expect(cards.decideThumbUp()).toEqual({ kind: 'refuse', reason: 'stale' });
  });

  it('a too-new or stale card gets the click notice through handleGesture, with nothing sent', async () => {
    for (const dt of [100, THUMB_MAX_AGE_MS + 5_000]) {
      const cards = mk();
      cards.onPush(request('a', 7));
      clock.t = T0 + dt;
      const { p, calls } = ports();
      await handleGesture('Thumb_Up', cards, p);
      expect(calls).toEqual(['audit Thumb_Up recusado', `notice: ${THUMB_REFUSED_NOTICE}`]);
    }
  });

  it('a card seeded from the connect-time list ages by its own createdAt (it may have waited for hours)', () => {
    const cards = mk();
    cards.onPush({ type: 'brain_request', request: { id: 'a', action: 'spawn_session', summary: 's', createdAt: T0 - 3 * 3_600_000, expiresAt: T0 + 1, number: 7 } as BrainRequest }, true);
    expect(cards.decideThumbUp()).toEqual({ kind: 'refuse', reason: 'stale' });
    const fresh = mk();
    fresh.onPush({ type: 'brain_request', request: { id: 'b', action: 'spawn_session', summary: 's', createdAt: T0 - 20_000, expiresAt: T0 + 1, number: 8 } as BrainRequest }, true);
    expect(fresh.decideThumbUp()).toEqual({ kind: 'confirm', number: 8 });
  });

  it('one simple permission card works too', async () => {
    const cards = mk();
    cards.onPush(card('c', 3));
    ripe();
    const { p, calls } = ports();
    await handleGesture('Thumb_Up', cards, p);
    expect(calls[0]).toBe('confirm 3');
  });

  it('refused for a destructive request (risk), with the notice and nothing sent', async () => {
    const cards = mk();
    cards.onPush(request('a', 7, { risk: { kind: 'destructive' } as never }));
    const { p, calls } = ports();
    await handleGesture('Thumb_Up', cards, p);
    expect(calls).toEqual(['audit Thumb_Up recusado', `notice: ${THUMB_REFUSED_NOTICE}`]);
    expect(THUMB_REFUSED_NOTICE).toBe('Gesto não confirma isso; use o clique');
  });

  it('refused for a click-only card: careful, destructive permission card, memory proposal', async () => {
    for (const msg of [request('a', 7, { careful: true }), request('a', 7, { reviewOnly: true }), card('c', 3, { risk: { kind: 'destructive' } as never }), card('c', 3, { careful: true }), proposal(9)]) {
      const cards = mk();
      cards.onPush(msg);
      const { p, calls } = ports();
      await handleGesture('Thumb_Up', cards, p);
      expect(calls.some((c) => c.startsWith('confirm'))).toBe(false);
      expect(calls).toContain('audit Thumb_Up recusado');
    }
  });

  it('refused for two or more pending cards (even if both are simple)', async () => {
    const cards = mk();
    cards.onPush(request('a', 7));
    cards.onPush(card('c', 8));
    const { p, calls } = ports();
    await handleGesture('Thumb_Up', cards, p);
    expect(calls).toEqual(['audit Thumb_Up recusado', `notice: ${THUMB_REFUSED_NOTICE}`]);
  });

  it('a pending memory proposal next to one simple request makes it two: refused', async () => {
    const cards = mk();
    cards.onPush(request('a', 7));
    cards.onPush(proposal(1));
    expect(cards.decideThumbUp()).toEqual({ kind: 'refuse', reason: 'many' });
  });

  it('no pending card: ignored (audited as ignored, no confirm, no notice)', async () => {
    const { p, calls } = ports();
    await handleGesture('Thumb_Up', mk(), p);
    expect(calls).toEqual(['audit Thumb_Up ignorado']);
  });

  it('a resolved card leaves the count; resolved ids of other kinds do not collide', async () => {
    const cards = mk();
    cards.onPush(request('a', 7));
    cards.onPush(card('a', 8)); // same id string, another kind
    expect(cards.count).toBe(2);
    ripe();
    cards.onPush({ type: 'brain_request_resolved', requestId: 'a', approved: true, by: 'user' });
    expect(cards.decideThumbUp()).toEqual({ kind: 'confirm', number: 8 });
    cards.onPush({ type: 'permission_card_resolved', requestId: 'a', outcome: 'allow' });
    expect(cards.count).toBe(0);
  });

  it('a card with no number cannot be named: refused', async () => {
    const cards = mk();
    cards.onPush({ type: 'brain_request', request: { id: 'a', action: 'spawn_session', summary: 's', createdAt: 1, expiresAt: 2 } as BrainRequest });
    expect(cards.decideThumbUp()).toEqual({ kind: 'refuse', reason: 'click_only' });
  });
});

describe('the other gestures', () => {
  it('Open_Palm hushes (and never touches a card); Pointing_Up listens', async () => {
    const cards = mk();
    cards.onPush(request('a', 7));
    const a = ports();
    await handleGesture('Open_Palm', cards, a.p);
    expect(a.calls).toEqual(['hush', 'audit Open_Palm calar', 'notice: Gesto: palma aberta — calei']);
    const b = ports();
    await handleGesture('Pointing_Up', cards, b.p);
    expect(b.calls).toEqual(['listen', 'audit Pointing_Up ouvir', 'notice: Gesto: indicador para cima — estou ouvindo']);
    expect(cards.count).toBe(1);
  });

  it('a gesture the voice could not act on (voice off) is audited as ignored, with no notice', async () => {
    const calls: string[] = [];
    const p: GesturePorts = { hush: () => false, listen: () => false, confirm: async () => {}, notice: (t) => void calls.push(t), audit: (g, e) => void calls.push(`${g} ${e}`) };
    await handleGesture('Open_Palm', mk(), p);
    await handleGesture('Pointing_Up', mk(), p);
    expect(calls).toEqual(['Open_Palm ignorado', 'Pointing_Up ignorado']);
  });
});
