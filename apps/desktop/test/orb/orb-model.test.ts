import { describe, expect, it } from 'vitest';
import {
  ORB_BARS,
  followEnergy,
  levelFromDb,
  livePartial,
  orbActive,
  orbConfirm,
  orbMiniState,
  orbText,
  orbVisual,
  replyEnergy,
  spectrumBars,
  transcriptImpulse,
} from '../../src/renderer/orb/model';
import { DOCK_BAR_H, dockContentSize } from '../../src/renderer/pages/dock/resize';
import { liveVoice } from '../../src/renderer/voice/model';
import type { VoiceState } from '@jarbas/protocol';

describe('orbVisual (voice/reactor state → what the orb shows)', () => {
  it('every state has its glyph; idle has none', () => {
    expect(orbVisual('idle', { active: false }).glyph).toBe('none');
    expect(orbVisual('listening', { active: true }).glyph).toBe('mic');
    expect(orbVisual('thinking', { active: true }).glyph).toBe('dots');
    expect(orbVisual('speaking', { active: true }).glyph).toBe('wave');
    expect(orbVisual('error', { active: true }).glyph).toBe('alert');
  });
  it('the spectrum is live with a mic level, voice-driven without one, a reply envelope while speaking, off otherwise', () => {
    expect(orbVisual('listening', { active: true, hasLevel: true }).spectrum).toBe('live');
    expect(orbVisual('listening', { active: true }).spectrum).toBe('voice');
    expect(orbVisual('speaking', { active: true }).spectrum).toBe('reply');
    for (const s of ['idle', 'thinking', 'error'] as const) expect(orbVisual(s, { active: true }).spectrum).toBe('off');
  });
  it('expanded follows `active`', () => {
    expect(orbVisual('idle', { active: false }).expanded).toBe(false);
    expect(orbVisual('thinking', { active: true }).expanded).toBe(true);
  });
});

describe('orbActive', () => {
  it('listening, thinking and speaking are active; an error only while it is fresh; idle never', () => {
    expect(orbActive('listening', false)).toBe(true);
    expect(orbActive('thinking', false)).toBe(true);
    expect(orbActive('speaking', false)).toBe(true);
    expect(orbActive('error', true)).toBe(true);
    expect(orbActive('error', false)).toBe(false);
    expect(orbActive('idle', true)).toBe(false);
  });
});

describe('orbText (the one text area)', () => {
  it('listening: corrected text plus the provisional tail; thinking: the heard text without a tail', () => {
    expect(orbText({ who: 'user', text: 'abre o', partial: 'projeto' }, 'listening')).toEqual({ kind: 'user', text: 'abre o', partial: 'projeto' });
    expect(orbText({ who: 'user', text: 'abre o projeto', partial: 'x' }, 'thinking')).toEqual({ kind: 'user', text: 'abre o projeto' });
  });
  it('speaking: the reply; nothing: empty; notice and error keep their kind', () => {
    expect(orbText({ who: 'jarbas', text: 'feito' }, 'speaking')).toEqual({ kind: 'jarbas', text: 'feito' });
    expect(orbText({ who: 'none' }, 'listening')).toEqual({ kind: 'none', text: '' });
    expect(orbText({ who: 'notice', text: 'organizando' }, 'thinking').kind).toBe('notice');
    expect(orbText({ who: 'error', text: 'não enviado' }, 'error').kind).toBe('error');
  });
});

describe('livePartial (the voice team\'s partialText contract)', () => {
  it('partialText wins over partial; blanks count as absent; neither → undefined', () => {
    expect(livePartial({ partial: 'velho', partialText: 'novo' })).toBe('novo');
    expect(livePartial({ partial: 'velho' })).toBe('velho');
    expect(livePartial({ partial: 'velho', partialText: '  ' })).toBe('velho');
    expect(livePartial({ partial: ' ', partialText: '' })).toBeUndefined();
    expect(livePartial({})).toBeUndefined();
  });
});

describe('liveVoice (renderer voice state → orb inputs)', () => {
  const base = { phase: 'listening', mic: 'listening', enabled: true, muted: false, engines: { whisper: 'ready', piper: 'ready' } } as unknown as VoiceState;
  it('reads partialText when present, else today\'s partial', () => {
    expect(liveVoice({ ...base, partial: 'velho' } as VoiceState).partial).toBe('velho');
    expect(liveVoice({ ...base, partial: 'velho', partialText: 'novo' } as unknown as VoiceState).partial).toBe('novo');
  });
  it('the mic level is clamped to 0…1 and only exists while listening', () => {
    expect(liveVoice({ ...base, level: 0.4 } as unknown as VoiceState).level).toBe(0.4);
    expect(liveVoice({ ...base, level: 7 } as unknown as VoiceState).level).toBe(1);
    expect(liveVoice({ ...base, level: -3 } as unknown as VoiceState).level).toBe(0);
    expect(liveVoice({ ...base, level: Number.NaN } as unknown as VoiceState).level).toBeUndefined();
    expect(liveVoice({ ...base, mic: 'watching', phase: 'sleeping', level: 0.4 } as unknown as VoiceState).level).toBeUndefined();
    expect(liveVoice(base).level).toBeUndefined();
  });
});

describe('spectrum scaling', () => {
  it('levelFromDb: room noise is 0, loud speech 1, monotonic, NaN-safe', () => {
    expect(levelFromDb(-80)).toBe(0);
    expect(levelFromDb(-60)).toBe(0);
    expect(levelFromDb(-10)).toBe(1);
    expect(levelFromDb(0)).toBe(1);
    expect(levelFromDb(-35)).toBeGreaterThan(levelFromDb(-45));
    expect(levelFromDb(Number.NaN)).toBe(0);
  });
  it('spectrumBars: right count, 0…1, mirrored, louder energy → taller bars, silence stays near the floor', () => {
    const quiet = spectrumBars(ORB_BARS, 0, 1.23);
    const loud = spectrumBars(ORB_BARS, 1, 1.23);
    expect(quiet).toHaveLength(ORB_BARS);
    for (const v of [...quiet, ...loud]) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(Math.max(...quiet)).toBeLessThan(0.1);
    expect(loud.reduce((a, b) => a + b, 0)).toBeGreaterThan(quiet.reduce((a, b) => a + b, 0) * 3);
    for (let i = 0; i < ORB_BARS; i++) expect(loud[i]).toBeCloseTo(loud[ORB_BARS - 1 - i]!, 9);
  });
  it('the bars move over time (alive) and are deterministic for the same time', () => {
    expect(spectrumBars(ORB_BARS, 0.8, 0.1)).not.toEqual(spectrumBars(ORB_BARS, 0.8, 0.2));
    expect(spectrumBars(ORB_BARS, 0.8, 0.1)).toEqual(spectrumBars(ORB_BARS, 0.8, 0.1));
  });
  it('energy and level out of range are clamped', () => {
    for (const v of spectrumBars(ORB_BARS, 9, 0.5)) expect(v).toBeLessThanOrEqual(1);
    for (const v of spectrumBars(ORB_BARS, -4, 0.5)) expect(v).toBeGreaterThanOrEqual(0);
  });
  it('followEnergy: fast attack, slow release', () => {
    const up = followEnergy(0, 1, 0.05);
    const down = 1 - followEnergy(1, 0, 0.05);
    expect(up).toBeGreaterThan(down * 2);
    expect(followEnergy(0.5, 0.5, 0.1)).toBeCloseTo(0.5);
  });
  it('transcriptImpulse: a longer transcript kicks the energy, the same or shorter does not', () => {
    expect(transcriptImpulse(5, 5)).toBe(0);
    expect(transcriptImpulse(5, 3)).toBe(0);
    expect(transcriptImpulse(0, 4)).toBeGreaterThan(0.55);
    expect(transcriptImpulse(0, 400)).toBeLessThanOrEqual(1);
  });
  it('replyEnergy stays inside a speaking-like band', () => {
    for (let t = 0; t < 10; t += 0.13) {
      const e = replyEnergy(t);
      expect(e).toBeGreaterThan(0);
      expect(e).toBeLessThan(1);
    }
  });
});

describe('dockContentSize with the orb (the dock window follows the expanded orb)', () => {
  it('the orb counts under the bar, before the menu and the cards; collapsed it adds nothing', () => {
    const bar = { offsetWidth: 600, scrollWidth: 600 };
    expect(dockContentSize({ bar, menu: null, cards: null, orb: null })).toEqual({ width: 600, height: DOCK_BAR_H });
    expect(dockContentSize({ bar, menu: null, cards: null, orb: { offsetHeight: 230 } })).toEqual({ width: 600, height: DOCK_BAR_H + 230 });
    expect(dockContentSize({ bar, menu: { offsetHeight: 100 }, cards: null, orb: { offsetHeight: 230 } }).height).toBe(DOCK_BAR_H + 330);
  });
});

describe('the island orb\'s amber state (the same condition as the HUD core: a pending card)', () => {
  const card = { id: 'p1', tool: 'Bash', summary: 'ls' };
  const req = { id: 'b1', summary: 'abrir', createdAt: 1, expiresAt: 100 };
  it('orbConfirm: a live brain request or a Claude permission card; an expired request does not count', () => {
    const st = (approvals: unknown[], permissionCards: unknown[]) => ({ approvals, permissionCards }) as unknown as Parameters<typeof orbConfirm>[0];
    expect(orbConfirm(st([], []), 50)).toBe(false);
    expect(orbConfirm(st([req], []), 50)).toBe(true);
    expect(orbConfirm(st([req], []), 150)).toBe(false);
    expect(orbConfirm(st([], [card]), 50)).toBe(true);
  });
  it('orbMiniState: amber over the resting and active states, red still wins', () => {
    expect(orbMiniState('idle', true)).toBe('confirm');
    expect(orbMiniState('thinking', true)).toBe('confirm');
    expect(orbMiniState('error', true)).toBe('error');
    expect(orbMiniState('idle', false)).toBe('idle');
    expect(orbMiniState('speaking', false)).toBe('speaking');
  });
});
