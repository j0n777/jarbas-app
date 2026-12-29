import type { ServerMessage } from '@jarbas/protocol';
import { describe, expect, it } from 'vitest';
import { BrainRequests, REVIEW_CLICK_ONLY, typedNeedsClick, voiceNeedsClick } from '../src/brain-requests';

function setup(nextNumber?: () => number) {
  const pushes: ServerMessage[] = [];
  const audits: { actor: string; action: string; detail: Record<string, unknown> }[] = [];
  const requests = new BrainRequests({
    broadcast: (m) => pushes.push(m),
    audit: (actor, action, detail) => audits.push({ actor, action, detail }),
    ...(nextNumber ? { nextNumber } : {}),
  });
  const pushed = () => pushes.filter((m): m is Extract<ServerMessage, { type: 'brain_request' }> => m.type === 'brain_request').map((m) => m.request);
  return { requests, pushes, audits, pushed };
}
const risk = { kind: 'destructive' as const, reasons: ['apaga arquivos ou pastas (rm)'] };

describe('BrainRequests — visible numbers', () => {
  it('numbers come from nextNumber (the shared #N space) and are in the push and the audit', async () => {
    let n = 41;
    const { requests, pushed, audits } = setup(() => ++n);
    const a = requests.ask({ action: 'stop_session', sessionId: 's1', summary: 'parar' });
    expect(pushed()[0]).toMatchObject({ number: 42 });
    expect(audits.find((x) => x.action === 'brain_confirm_requested')?.detail).toMatchObject({ number: 42 });
    requests.answer(pushed()[0]!.id, false);
    await a;
    void requests.ask({ action: 'stop_session', sessionId: 's1', summary: 'parar' });
    expect(pushed()[1]).toMatchObject({ number: 43 });
    requests.cancelAll();
  });

  it('without nextNumber, an in-memory counter from 1', () => {
    const { requests, pushed } = setup();
    void requests.ask({ action: 'stop_session', sessionId: 's1', summary: 'parar' });
    expect(pushed()[0]!.number).toBe(1);
    requests.cancelAll();
  });

  it('a failing number source fails the ask (never an unnumbered request)', async () => {
    const { requests, pushed } = setup(() => {
      throw new Error('banco indisponível');
    });
    await expect(requests.ask({ action: 'stop_session', sessionId: 's1', summary: 'x' })).rejects.toThrow('banco indisponível');
    expect(pushed()).toEqual([]);
  });
});

describe('BrainRequests — typed answers', () => {
  it('"confirmo N" approves a normal request by its number (audited as typed)', async () => {
    const { requests, audits } = setup();
    const p = requests.ask({ action: 'send_to_session', sessionId: 's1', summary: 'enviar ls' });
    expect(requests.answerTyped(1, true)).toBe('pedido #1 confirmado');
    await expect(p).resolves.toBe(true);
    expect(audits.find((x) => x.action === 'brain_confirm_resolved')).toMatchObject({ actor: 'user', detail: { approved: true, by: 'user', via: 'typed', number: 1 } });
  });

  it('a destructive request is never confirmed by typed text: it stays pending, with a notice pointing to the button', async () => {
    const { requests, pushes, audits } = setup();
    const p = requests.ask({ action: 'send_to_session', sessionId: 's1', summary: 'enviar rm', risk });
    expect(requests.answerTyped(1, true)).toBe(typedNeedsClick(1));
    expect(typedNeedsClick(1)).toBe('pedido destrutivo: só pelo clique no cartão');
    expect(requests.list()).toHaveLength(1);
    expect(pushes.some((m) => m.type === 'brain_request_resolved')).toBe(false);
    expect(audits.some((x) => x.action === 'brain_confirm_resolved')).toBe(false);
    // the click is what confirms it
    requests.answer(requests.list()[0]!.id, true);
    await expect(p).resolves.toBe(true);
    expect(audits.find((x) => x.action === 'brain_confirm_resolved')?.detail).toMatchObject({ approved: true, via: 'click' });
  });

  it('an unreadable (unparseable) request needs the click too', () => {
    const { requests } = setup();
    void requests.ask({ action: 'send_to_session', sessionId: 's1', summary: 'x', risk: { kind: 'unparseable', reasons: ['aspas sem fechar'] } });
    expect(requests.answerTypedResult(1, true)).toEqual({ notice: typedNeedsClick(1), applied: false });
    requests.cancelAll();
  });

  it('"recuso N" refuses, destructive or not (refusing is safe)', async () => {
    const { requests } = setup();
    const a = requests.ask({ action: 'send_to_session', sessionId: 's1', summary: 'enviar rm', risk });
    expect(requests.answerTyped(1, false)).toBe('pedido #1 recusado');
    await expect(a).resolves.toBe(false);
  });

  it('a spoken answer never applies to a request with risk (voice)', () => {
    const { requests } = setup();
    void requests.ask({ action: 'send_to_session', sessionId: 's1', summary: 'enviar rm', risk });
    expect(requests.answerTypedResult(1, true, 'voice')).toEqual({ notice: voiceNeedsClick(1), applied: false });
    expect(requests.answerTypedResult(1, false, 'voice')).toEqual({ notice: voiceNeedsClick(1), applied: false });
    expect(requests.list()).toHaveLength(1);
    requests.cancelAll();
  });

  it('an unknown or already resolved number is not a brain request (undefined: the caller tries the proposals)', async () => {
    const { requests } = setup();
    expect(requests.answerTyped(5, true)).toBeUndefined();
    const a = requests.ask({ action: 'stop_session', sessionId: 's1', summary: 'x' });
    requests.answerTyped(1, false);
    await a;
    expect(requests.answerTyped(1, true)).toBeUndefined();
  });

  it('carries the brain objective and the risk sentences in the request (and nothing else changes)', () => {
    const { requests, pushed } = setup();
    void requests.ask({
      action: 'send_to_session',
      sessionId: 's1',
      summary: 'enviar rm',
      risk: { ...risk, does: 'Apaga a pasta `dist` e tudo dentro, sem lixeira.', may: 'Tudo se perde.' },
      objetivo: 'limpar a build antes de publicar',
    });
    expect(pushed()[0]).toMatchObject({ objetivo: 'limpar a build antes de publicar', risk: { does: 'Apaga a pasta `dist` e tudo dentro, sem lixeira.' } });
    requests.cancelAll();
  });

  it('an objective past the protocol bound fails the ask (the caller cleans it first)', async () => {
    const { requests } = setup();
    await expect(requests.ask({ action: 'send_to_session', sessionId: 's1', summary: 'x', objetivo: 'a'.repeat(161) })).rejects.toThrow();
  });

  it('a click (answer) is audited as via click', async () => {
    const { requests, audits, pushed } = setup();
    const a = requests.ask({ action: 'stop_session', sessionId: 's1', summary: 'x' });
    requests.answer(pushed()[0]!.id, true);
    await a;
    expect(audits.find((x) => x.action === 'brain_confirm_resolved')?.detail).toMatchObject({ via: 'click', number: 1 });
  });
});

describe('BrainRequests — a long message is answered only by the click', () => {
  it('typed and spoken answers are refused; the click works', async () => {
    const { requests, pushed } = setup();
    const p = requests.ask({ action: 'send_to_session', sessionId: 's1', summary: 'Mandar', body: 'a\nb', reviewOnly: true });
    expect(pushed()[0]).toMatchObject({ body: 'a\nb', reviewOnly: true });
    expect(requests.answerTypedResult(1, true)).toEqual({ notice: REVIEW_CLICK_ONLY, applied: false });
    expect(requests.answerTypedResult(1, true, 'voice')).toEqual({ notice: voiceNeedsClick(1), applied: false });
    expect(requests.list()).toHaveLength(1);
    requests.answer(pushed()[0]!.id, true);
    await expect(p).resolves.toBe(true);
  });
});
