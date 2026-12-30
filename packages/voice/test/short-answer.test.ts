import { describe, expect, it } from 'vitest';
import { RETRY_PAD_SAMPLES, padForRetry, readsAsAnswer, secondHearingCounts } from '../src/short-answer';

describe('readsAsAnswer', () => {
  it('knows the answers of the closed lists, with or without the wake word', () => {
    for (const t of ['Sim.', 'Não autorizo.', 'Recuso dois.', 'Confirmo 3.', 'Permito.', 'Jarbas, autorizo.', 'Pode']) expect(readsAsAnswer(t), t).toBe(true);
  });

  it('is false for anything else', () => {
    for (const t of ['', 'Senga', 'Não alto ali.', 'Pausa a música.', 'Confirmou o quadro.', 'Sim, mas depois.']) expect(readsAsAnswer(t), t).toBe(false);
  });
});

describe('secondHearingCounts', () => {
  it('a first hearing that held back is never turned into a yes', () => {
    for (const first of ['Não alto ali.', 'nao auto riso', 'Recusou.', 'Sim, mas depois.', 'Espera aí', 'Negou']) {
      for (const yes of ['Autorizo.', 'Sim.', 'Confirmo dois.', 'Permito.', 'Jarbas, autorizo.']) expect(secondHearingCounts(first, yes), `${first} -> ${yes}`).toBe(false);
      expect(secondHearingCounts(first, 'Não autorizo.'), first).toBe(true);
    }
  });

  it('an empty or unrelated first hearing takes any answer, and nothing but an answer', () => {
    for (const first of ['', 'Senga', 'Alto riso']) {
      expect(secondHearingCounts(first, 'Autorizo.')).toBe(true);
      expect(secondHearingCounts(first, 'Recuso.')).toBe(true);
      expect(secondHearingCounts(first, 'Abre a pasta.')).toBe(false);
    }
  });
});

describe('padForRetry', () => {
  it('adds 300 ms of the same low noise on both sides and keeps the clip', () => {
    const pcm = Int16Array.from({ length: 160 }, (_, i) => i * 100);
    const out = padForRetry(pcm);
    expect(out.length).toBe(pcm.length + 2 * RETRY_PAD_SAMPLES);
    expect(out.slice(RETRY_PAD_SAMPLES, RETRY_PAD_SAMPLES + pcm.length)).toEqual(pcm);
    const edges = [...out.slice(0, RETRY_PAD_SAMPLES), ...out.slice(-RETRY_PAD_SAMPLES)];
    expect(Math.max(...edges.map(Math.abs))).toBeLessThanOrEqual(99);
    expect(edges.some((v) => v !== 0)).toBe(true);
    expect(padForRetry(pcm)).toEqual(out);
  });
});
