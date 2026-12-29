import { describe, expect, it } from 'vitest';
import { IDLE_MINIMIZE_MS, type SessionWin, applyPolicy, auraClass, auraVisible, voiceTargets } from '../../src/main/windows/policy';

const win = (sessionId: string, over: Partial<SessionWin> = {}): SessionWin => ({ sessionId, minimized: false, lastActivityAt: 1000, dismissed: false, ...over });

describe('applyPolicy (spec §2: confirmation → front + flash; voice → front; idle 10 min → minimize; close ≠ stop)', () => {
  it('a confirmation brings the window to the front with a flash, restoring it when minimized or dismissed', () => {
    const r = applyPolicy([win('a', { minimized: true }), win('b', { dismissed: true })], { type: 'confirmation', sessionId: 'a', at: 2000 });
    expect(r.actions).toEqual([{ kind: 'front', sessionId: 'a', flash: true }]);
    expect(r.wins[0]).toMatchObject({ sessionId: 'a', minimized: false, lastActivityAt: 2000 });
    const r2 = applyPolicy(r.wins, { type: 'confirmation', sessionId: 'b', at: 3000 });
    expect(r2.actions).toEqual([{ kind: 'front', sessionId: 'b', flash: true }]);
    expect(r2.wins[1]).toMatchObject({ sessionId: 'b', dismissed: false, minimized: false });
  });

  it('a voice target brings the window to the front without a flash; an unknown session does nothing', () => {
    expect(applyPolicy([win('a')], { type: 'voice_target', sessionId: 'a', at: 2000 }).actions).toEqual([{ kind: 'front', sessionId: 'a', flash: false }]);
    expect(applyPolicy([win('a')], { type: 'voice_target', sessionId: 'zz', at: 2000 }).actions).toEqual([]);
  });

  it('fronting resets the idle clock: a window idle 9.5 min that gets a confirmation is not minimized a minute later', () => {
    const t = 9.5 * 60_000;
    const r = applyPolicy([win('a', { lastActivityAt: 0 })], { type: 'confirmation', sessionId: 'a', at: t });
    expect(r.wins[0]!.lastActivityAt).toBe(t);
    expect(applyPolicy(r.wins, { type: 'tick', now: t + 60_000 }).actions).toEqual([]);
    const v = applyPolicy([win('b', { lastActivityAt: 0 })], { type: 'voice_target', sessionId: 'b', at: t });
    expect(applyPolicy(v.wins, { type: 'tick', now: t + 60_000 }).actions).toEqual([]);
  });

  it('activity stamps the window; a tick minimizes only windows idle for 10 min that are shown', () => {
    let wins = [win('a', { lastActivityAt: 0 }), win('b', { lastActivityAt: 0 }), win('c', { lastActivityAt: 0, minimized: true })];
    wins = applyPolicy(wins, { type: 'activity', sessionId: 'a', at: 5_000 }).wins;
    const r = applyPolicy(wins, { type: 'tick', now: IDLE_MINIMIZE_MS + 4_000 });
    expect(r.actions).toEqual([{ kind: 'minimize', sessionId: 'b' }]);
    expect(r.wins.find((w) => w.sessionId === 'b')!.minimized).toBe(true);
    expect(r.wins.find((w) => w.sessionId === 'a')!.minimized).toBe(false);
    // the next tick does not minimize b again, and a is now idle too
    const r2 = applyPolicy(r.wins, { type: 'tick', now: IDLE_MINIMIZE_MS + 6_000 });
    expect(r2.actions).toEqual([{ kind: 'minimize', sessionId: 'a' }]);
  });

  it('restored/minimized by the user are recorded; restoring resets the idle clock to that moment', () => {
    const r = applyPolicy([win('a', { minimized: true, lastActivityAt: 0 })], { type: 'restored', sessionId: 'a', at: 50 });
    expect(r.wins[0]!.minimized).toBe(false);
    expect(r.wins[0]!.lastActivityAt).toBe(50);
    expect(r.actions).toEqual([]);
    const r2 = applyPolicy(r.wins, { type: 'minimized', sessionId: 'a' });
    expect(r2.wins[0]!.minimized).toBe(true);
  });

  it('dismissed (closed with "só fechar a janela") stays dismissed through ticks and activity; only confirmation/voice bring it back', () => {
    let wins = applyPolicy([win('a')], { type: 'dismissed', sessionId: 'a' }).wins;
    expect(wins[0]!.dismissed).toBe(true);
    wins = applyPolicy(wins, { type: 'activity', sessionId: 'a', at: 2 }).wins;
    expect(wins[0]!.dismissed).toBe(true);
    expect(applyPolicy(wins, { type: 'tick', now: 10 * IDLE_MINIMIZE_MS }).actions).toEqual([]);
    const r = applyPolicy(wins, { type: 'voice_target', sessionId: 'a', at: 3 });
    expect(r.wins[0]!.dismissed).toBe(false);
    expect(r.actions).toEqual([{ kind: 'front', sessionId: 'a', flash: false }]);
  });

  it('opened adds a window (or resets an existing one); the input list is never mutated', () => {
    const input = [win('a')];
    const r = applyPolicy(input, { type: 'opened', sessionId: 'b', at: 7 });
    expect(r.wins.map((w) => w.sessionId)).toEqual(['a', 'b']);
    expect(r.wins[1]).toEqual({ sessionId: 'b', minimized: false, lastActivityAt: 7, dismissed: false });
    expect(input).toHaveLength(1);
    const r2 = applyPolicy(r.wins, { type: 'opened', sessionId: 'a', at: 9 });
    expect(r2.wins).toHaveLength(2);
    expect(r2.wins[0]!.lastActivityAt).toBe(9);
  });
});

describe('voiceTargets (spec §2: "sessão chamada X" by title)', () => {
  const sessions = [
    { id: '1', title: 'front build' },
    { id: '2', title: 'API' },
    { id: '3', title: 'logs tail' },
    { id: '4', title: 'ab' },
  ];
  it('matches titles (case and accents ignored), longest first; titles under 3 characters never match', () => {
    expect(voiceTargets('manda pra sessão Front Build um pnpm test', sessions)).toEqual(['1']);
    expect(voiceTargets('na api roda os logs tail', sessions)).toEqual(['3', '2']);
    expect(voiceTargets('abre ab', sessions)).toEqual([]);
    expect(voiceTargets('nada aqui', sessions)).toEqual([]);
    expect(voiceTargets('sessão FRONT BUILD', [{ id: '9', title: 'Front Búild' }])).toEqual(['9']);
    expect(voiceTargets('abre o relatorio', [{ id: 'r', title: 'Relatório' }])).toEqual(['r']);
    expect(voiceTargets('vai na Ação', [{ id: 'a', title: 'Ação' }])).toEqual(['a']);
    // letters and digits of any script, not only a-z
    expect(voiceTargets('abre a Проверка ٤٢ agora', [{ id: 'n', title: 'проверка ٤٢' }])).toEqual(['n']);
    expect(voiceTargets('abre 設計書レビュー', [{ id: 'j', title: '設計書レビュー' }])).toEqual(['j']);
    expect(voiceTargets('manda pro API um pnpm test', sessions)).toEqual(['2']);
  });

  it('matches whole words only: a title inside another word never matches', () => {
    expect(voiceTargets('faz uma terapia rapidamente', sessions)).toEqual([]);
    expect(voiceTargets('o catalogo esta lento', [{ id: 'l', title: 'log' }])).toEqual([]);
    expect(voiceTargets('liga a webcam', [{ id: 'w', title: 'web' }])).toEqual([]);
  });

  it('punctuation and repeated spaces are word separators, in the text and in the title', () => {
    expect(voiceTargets('roda no front-build agora', sessions)).toEqual(['1']);
    expect(voiceTargets('roda no front  build agora', sessions)).toEqual(['1']);
    expect(voiceTargets('roda no front build, agora', [{ id: 'p', title: 'Front-Build!' }])).toEqual(['p']);
    expect(voiceTargets('qualquer coisa', [{ id: 'x', title: ' -a- ' }])).toEqual([]);
  });
});

describe('aura (spec §2: hidden when off/muted; faint watching; pulse listening; thinking/speaking; error)', () => {
  it.each([
    [{ phase: 'off', mic: 'off' }, false, 'off'],
    [{ phase: 'sleeping', mic: 'off' }, false, 'off'],
    [{ phase: 'sleeping', mic: 'watching' }, true, 'watching'],
    [{ phase: 'listening', mic: 'listening' }, true, 'listening'],
    [{ phase: 'thinking', mic: 'watching' }, true, 'thinking'],
    [{ phase: 'speaking', mic: 'watching' }, true, 'speaking'],
    [{ phase: 'error', mic: 'watching' }, true, 'error'],
    [{ phase: 'sleeping', mic: 'recording' }, true, 'watching'],
  ] as const)('%o → visible %s, class %s', (s, visible, cls) => {
    expect(auraVisible(s)).toBe(visible);
    expect(auraClass(s)).toBe(cls);
  });
});
